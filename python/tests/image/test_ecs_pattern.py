# SPDX-License-Identifier: Apache-2.0

"""The ECS change (scripts/render_ecs.py) under the container engine: the task's volume, the init container, the pinned
collector with its configuration in its environment, and the application sharing the collector's network namespace
(what the containers of an awsvpc task share). The mock is the ingest. Not run by CI's default parts: `make test-image`
with the Python image and the Python fixtures built."""

from __future__ import annotations

import importlib.util
import sys
import uuid
from pathlib import Path

import pytest

from conftest import IMAGE, MOUNT, app_image, require_images
from containers import http, protobuf_spans, run, wait_until

pytestmark = pytest.mark.image

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location("render_ecs", ROOT / "scripts" / "render_ecs.py")
render = importlib.util.module_from_spec(spec)
sys.modules["render_ecs"] = render
spec.loader.exec_module(render)

KEY_ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"
KEY = "ecs-test-key"


def test_a_task_in_the_pattern_traces_the_application_and_only_the_collector_holds_the_key(network, mock):
    python = "3.12"
    require_images(IMAGE, app_image(python))
    args = render.parser().parse_args(
        ["fragment", "--language", "python", "--app-container", "app", "--service", "ranker", "--family", "ranker",
         "--secret-arn", KEY_ARN, "--ingest-endpoint", "https://ingest.example.com", "--version", "dev",
         "--region", "eu-west-1", "--account-id", "123456789012",
         "--cluster-arn", "arn:aws:ecs:eu-west-1:123456789012:cluster/prod"]
    )  # fmt: skip
    spec_ = render.change(args)
    init, collector = spec_["containers"]
    app = spec_["application"]
    volume = f"kit-test-ecs-{uuid.uuid4().hex[:6]}"
    names = []
    mock.control(require_key=KEY)
    try:
        run("volume", "create", volume)
        # ECS makes the volume owned by root: the init container of the pattern runs as root.
        run("run", "--rm", "--user", init["user"], "-v", f"{volume}:{init['mountPoints'][0]['containerPath']}", IMAGE,
            *init["command"])  # fmt: skip
        assert init["command"][-1] == MOUNT.replace("/otel-auto-instrumentation-python", "/impact-ai")
        name = f"kit-test-ecs-{uuid.uuid4().hex[:6]}"
        names.append(name)
        env = {e["name"]: e["value"] for e in collector["environment"]}
        env["IMPACT_INGEST_ENDPOINT"] = mock.internal_url  # the mock speaks plain HTTP
        env["IMPACT_INGEST_KEY"] = KEY  # what ECS puts there from the secret
        flags = [x for k, v in env.items() for x in ("-e", f"{k}={v}")]
        run("run", "-d", "--name", name, "--network", network.name, "-p", "127.0.0.1::8000", *flags, collector["image"],
            *collector["command"])  # fmt: skip
        application = f"{name}-app"
        names.append(application)
        app_env = {e["name"]: e["value"] for e in app["environment"]}
        flags = [x for k, v in app_env.items() for x in ("-e", f"{k}={v}")]
        run("run", "-d", "--name", application, "--network", f"container:{name}", "--user", "10001:10001",
            "-e", f"STUB_URL={mock.internal_url}", *flags, "-v", f"{volume}:/impact-ai:ro", app_image(python),
            "uvicorn", "app_asgi:app", "--host", "0.0.0.0", "--port", "8000")  # fmt: skip # noqa: S104
        port = run("port", name, "8000/tcp").stdout.strip().splitlines()[0].rsplit(":", 1)[1]
        url = f"http://127.0.0.1:{port}"
        wait_until(
            lambda: http("GET", f"{url}/healthz")[0] == 200,
            timeout=90,
            message=lambda: run("logs", application, check=False).stdout,
        )
        assert http("POST", f"{url}/chat/openai", {"prompt": "hi there"})[0] == 200
        # The collector sends OTLP protobuf, as the chart's gateway does; mock.spans() reads only a package's JSON.
        wait_until(
            lambda: [s for s in protobuf_spans(mock) if s["attrs"].get("gen_ai.request.model")],
            timeout=30,
            message=lambda: run("logs", name, check=False).stderr,
        )
        span = next(s for s in protobuf_spans(mock) if s["attrs"].get("gen_ai.request.model"))
        assert span["resource"]["aws.ecs.task.family"] == "ranker"
        assert span["resource"]["cloud.account.id"] == "123456789012"
        environment = run("inspect", "-f", "{{json .Config.Env}}", application).stdout
        assert KEY not in environment  # the application's environment holds no key
    finally:
        for container in names:
            run("rm", "-f", container, check=False)
        run("volume", "rm", "-f", volume, check=False)

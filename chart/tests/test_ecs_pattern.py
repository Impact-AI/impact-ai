# SPDX-License-Identifier: Apache-2.0

"""The change that covers an Amazon ECS service (scripts/render_ecs.py, ecs/pattern.json, collector/config.yaml).

Every form of the change (JSON, Terraform, CloudFormation, a patched task definition) says the same, the key is held
by the collector container only, the application gets nothing but the volume, its start settings and the export
address, and the collector's configuration is valid and does what it says when it runs (against a real collector
binary, found through IMPACT_OTELCOL or on the PATH; the same container runs in python/tests/image/test_ecs_pattern.py).
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
import time
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("render_ecs", ROOT / "scripts" / "render_ecs.py")
render = importlib.util.module_from_spec(spec)
sys.modules["render_ecs"] = render
spec.loader.exec_module(render)

KEY_ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"
CLUSTER = "arn:aws:ecs:eu-west-1:123456789012:cluster/prod"
BASE = [
    "--app-container", "ranker", "--service", "ranker", "--family", "ranker", "--secret-arn", KEY_ARN,
    "--ingest-endpoint", "https://ingest.example.com", "--version", "0.4.0", "--region", "eu-west-1",
    "--account-id", "123456789012", "--cluster-arn", CLUSTER,
]  # fmt: skip


def spec_for(language="python", *extra):
    args = render.parser().parse_args(["fragment", "--language", language, *BASE, *extra])
    return render.change(args)


def env(container) -> dict[str, str]:
    return {item["name"]: item["value"] for item in container.get("environment", [])}


@pytest.mark.parametrize("language", ["python", "nodejs"])
def test_the_application_gets_the_volume_its_start_settings_and_the_export_address_and_nothing_else(language):
    spec = spec_for(language)
    app = spec["application"]
    assert app["mountPoints"] == [{"sourceVolume": "impact-ai", "containerPath": "/impact-ai", "readOnly": True}]
    assert {"containerName": "impact-ai-init", "condition": "SUCCESS"} in app["dependsOn"]
    assert {"containerName": "impact-ai-collector", "condition": "START"} in app["dependsOn"]
    names = {item["name"] for item in app["environment"]}
    assert names == {
        "IMPACT_OTLP_ENDPOINT",
        "OTEL_RESOURCE_ATTRIBUTES",
        "PYTHONPATH" if language == "python" else "NODE_OPTIONS",
    }
    assert env(app)["IMPACT_OTLP_ENDPOINT"] == "http://localhost:4318"
    assert "secrets" not in app
    assert "ingest-key" not in json.dumps(app) and "Bearer" not in json.dumps(app) and "AbCdEf" not in json.dumps(app)


def test_the_start_settings_keep_what_the_application_already_sets():
    python = env(spec_for("python", "--existing", "PYTHONPATH=/app/vendor")["application"])
    assert python["PYTHONPATH"] == (
        "/impact-ai/opentelemetry/instrumentation/auto_instrumentation:/impact-ai:/app/vendor"
    )
    node = env(spec_for("nodejs", "--existing", "NODE_OPTIONS=--max-old-space-size=256")["application"])
    assert node["NODE_OPTIONS"] == "--max-old-space-size=256 --require /impact-ai/autoinstrumentation.js"
    attrs = env(spec_for("python", "--existing", "OTEL_RESOURCE_ATTRIBUTES=team=ai")["application"])
    assert attrs["OTEL_RESOURCE_ATTRIBUTES"] == "team=ai,service.name=ranker"


def test_the_init_container_copies_the_package_once_and_is_not_essential():
    init = spec_for("python")["containers"][0]
    assert init["essential"] is False
    assert init["command"] == ["cp", "-r", "/autoinstrumentation/.", "/impact-ai"]
    assert init["readonlyRootFilesystem"] is True and init["linuxParameters"] == {"capabilities": {"drop": ["ALL"]}}
    assert init["image"] == "ghcr.io/impact-ai/autoinstrumentation-python:0.4.0"
    musl = render.change(render.parser().parse_args(["fragment", "--language", "python", "--libc", "musl", *BASE]))
    assert musl["containers"][0]["command"][2] == "/autoinstrumentation-musl/."
    assert spec_for("nodejs")["containers"][0]["image"] == "ghcr.io/impact-ai/autoinstrumentation-nodejs:0.4.0"
    pinned = render.change(
        render.parser().parse_args(["fragment", "--language", "python", "--digest", "sha256:" + "ab" * 32, *BASE])
    )
    assert pinned["containers"][0]["image"].endswith("@sha256:" + "ab" * 32)


def test_only_the_collector_holds_the_key_and_the_task_execution_role_may_read_that_one_secret():
    spec = spec_for("python")
    collector = spec["containers"][1]
    assert collector["secrets"] == [{"name": "IMPACT_INGEST_KEY", "valueFrom": KEY_ARN + ":ingest-key::"}]
    assert collector["essential"] is False  # a collector that stops never stops the application
    assert collector["cpu"] == 102 and collector["memoryReservation"] == 64  # 0.1 vCPU and 64 MiB
    assert [c for c in spec["containers"] if "secrets" in c] == [collector]
    assert spec["executionRolePolicy"] == {
        "Effect": "Allow",
        "Action": "secretsmanager:GetSecretValue",
        "Resource": KEY_ARN,
    }
    placed = env(collector)
    assert placed["IMPACT_CLOUD_PLATFORM"] == "aws_ecs" and placed["IMPACT_AWS_ECS_LAUNCH_TYPE"] == "fargate"
    assert placed["IMPACT_AWS_ECS_CLUSTER_ARN"] == CLUSTER and placed["IMPACT_AWS_ECS_TASK_FAMILY"] == "ranker"
    ec2 = env(spec_for("python", "--launch-type", "EC2")["containers"][1])
    assert ec2["IMPACT_AWS_ECS_LAUNCH_TYPE"] == "ec2"


def test_the_collector_image_is_the_one_the_chart_pins():
    values = yaml.safe_load((ROOT / "chart" / "impact-ai" / "values.yaml").read_text())["images"]["collector"]
    pinned = f"{values['repository']}:{values['tag']}@{values['digest']}"
    assert render.PATTERN["collector"]["image"] == pinned


@pytest.mark.parametrize(
    "arguments",
    [
        ["--secret-arn", "arn:aws:secretsmanager:eu-west-1:123456789012:secret:nosuffix"],
        ["--secret-arn", "not an arn"],
        ["--cluster-arn", "cluster/prod"],
        ["--account-id", "1234"],
        ["--ingest-endpoint", "http://ingest.example.com"],
        ["--app-container", "bad name"],
    ],
)
def test_a_value_that_is_not_what_it_should_be_is_refused(arguments):
    with pytest.raises(SystemExit):
        render.change(render.parser().parse_args(["fragment", "--language", "python", *BASE, *arguments]))


def test_the_forms_say_the_same():
    spec = spec_for("python")
    assert json.loads(render.as_json(spec)) == spec
    cloudformation = yaml.safe_load(render.as_cloudformation(spec))
    assert cloudformation["ContainerDefinitions (add these)"] == render.pascal(spec["containers"])
    assert cloudformation["ContainerDefinitions (add to the application's)"] == render.pascal(spec["application"])
    assert cloudformation["Volumes"] == [{"Name": "impact-ai"}]
    terraform = render.as_terraform(spec)
    decoder = json.JSONDecoder()
    blocks = [
        decoder.raw_decode(terraform[at + len("= jsonencode(") :].replace("$${", "${"))[0]
        for at in (m.start() for m in re.finditer(r"= jsonencode\(", terraform))
    ]
    assert blocks == [spec["containers"], spec["application"]]
    assert KEY_ARN in terraform and "secretsmanager:GetSecretValue" in terraform


def test_a_task_definition_document_is_patched_and_kept():
    document = {
        "family": "ranker",
        "containerDefinitions": [
            {
                "name": "ranker",
                "image": "example/ranker:1",
                "environment": [{"name": "PYTHONPATH", "value": "x"}, {"name": "KEEP", "value": "1"}],
                "mountPoints": [{"sourceVolume": "own", "containerPath": "/own"}],
            }
        ],
        "volumes": [{"name": "own"}],
    }
    spec = spec_for("python", "--existing", "PYTHONPATH=x")
    patched = render.patch(document, spec)
    app, init, collector = patched["containerDefinitions"]
    assert [c["name"] for c in patched["containerDefinitions"]] == ["ranker", "impact-ai-init", "impact-ai-collector"]
    assert env(app)["KEEP"] == "1" and env(app)["PYTHONPATH"].endswith(":x")
    assert len(app["mountPoints"]) == 2 and patched["volumes"] == [{"name": "own"}, {"name": "impact-ai"}]
    assert document["containerDefinitions"][0]["environment"][0]["value"] == "x"  # the input is not changed
    with pytest.raises(SystemExit):
        render.patch(patched, spec)
    with pytest.raises(SystemExit):
        render.patch({"containerDefinitions": []}, spec)


def test_the_change_adds_nothing_that_changes_the_workload_from_impact_ai():
    text = render.as_json(spec_for("python"))
    for action in ("ecs:RegisterTaskDefinition", "ecs:UpdateService", "lambda:Update", "ssm:SendCommand"):
        assert action not in text


# --- the collector's configuration, against a real collector ----------------------------------------------------

from collector_support import OTELCOL, SPAN, Ingest, free_port_pair_is_free, needs_collector, post_span, run_collector  # noqa: E402,F401


@needs_collector
@pytest.mark.skipif(not free_port_pair_is_free(), reason="ports 4318 and 13133 are in use")
def test_the_configuration_the_task_carries_runs_adds_placement_and_the_key_and_keeps_what_the_application_set():
    ingest = Ingest()
    spec = spec_for("python")
    collector = spec["containers"][1]
    environment = {**{k: v for k, v in os.environ.items() if not k.startswith("IMPACT_")}, **env(collector)}
    environment["IMPACT_INGEST_ENDPOINT"] = ingest.url  # the test's ingest speaks plain HTTP
    environment["IMPACT_INGEST_KEY"] = "key-held-by-the-collector"
    process = run_collector([collector["command"][0]], environment)
    try:
        post_span()
        deadline = time.time() + 10
        while time.time() < deadline and not ingest.resources():
            time.sleep(0.2)
    finally:
        process.terminate()
        process.wait(10)
        ingest.close()
    (resource,) = ingest.resources()
    assert resource["cloud.account.id"] == "123456789012"
    assert resource["cloud.platform"] == "aws_ecs" and resource["aws.ecs.launchtype"] == "fargate"
    assert resource["aws.ecs.cluster.arn"] == CLUSTER and resource["aws.ecs.task.family"] == "ranker"
    assert resource["cloud.region"] == "the-applications-own"  # a value the application reported stays
    assert "host.id" not in resource  # an empty value is left off
    path, headers, _ = ingest.requests[0]
    assert {k.lower(): v for k, v in headers.items()}["authorization"] == "Bearer " + "key-held-by-the-collector"

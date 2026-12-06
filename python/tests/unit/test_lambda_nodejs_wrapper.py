# SPDX-License-Identifier: Apache-2.0

"""The Node.js layer's wrapper and start, end to end in a real Node.js: lambda/impact-ai-instrument runs a stand-in for
Lambda's Node.js runtime (fake_lambda_runtime.mjs) the way Lambda runs it, and an OTLP sink stands in for ingest.

The layer is laid out as in the archive (see lambda/build_nodejs_layer.py) from the image's own payload: the packages
are installed from the lock file, as the image installs them, so the tests need npm and the network (they are skipped
without npm). The function's code is a handler that makes a span with the OpenTelemetry API of the layer's tree; the
function bundles a package named like Anthropic's SDK, which is what makes the package register its provider globally,
so that the span is the package's. The runtime ends the process right after the last invocation, without `beforeExit`
handlers, so a span or report that arrived was sent within an invocation. The same checks run in AWS's own Lambda
images under the Runtime Interface Emulator in python/tests/image/test_lambda_nodejs_rie.py (make test-lambda)."""

from __future__ import annotations

import gzip
import http.server
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

from helpers import Sink

ROOT = Path(__file__).resolve().parents[3]
RUNTIME = Path(__file__).with_name("fake_lambda_runtime.mjs")
ARN = "arn:aws:lambda:eu-west-1:123456789012:function:refund-bot"

pytestmark = pytest.mark.skipif(
    shutil.which("npm") is None or shutil.which("node") is None, reason="needs node and npm to install the payload"
)


def load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


sys.path.insert(0, str(ROOT / "lambda"))
build = load("build_nodejs_layer", ROOT / "lambda" / "build_nodejs_layer.py")

APP_CJS = """
const { createRequire } = require('node:module');
const api = require(process.env.FAKE_API);

exports.handler = async (event, context) => {
  if (event.order === 'A-boom') throw new RangeError('order not found');
  const span = api.trace.getTracer('fakeai').startSpan('chat fake-model');
  span.setAttribute('gen_ai.request.model', 'fake-model');
  span.end();
  return { statusCode: 200, body: 'ok: refund ' + event.order, nodeOptions: process.env.NODE_OPTIONS || null,
    handler: process.env._HANDLER };
};
exports.boom = (event, context) => exports.handler({ order: 'A-boom' }, context);
exports.callback = (event, context, callback) => {
  const span = api.trace.getTracer('fakeai').startSpan('chat fake-model');
  span.end();
  setTimeout(() => callback(null, { statusCode: 200, body: 'ok: refund ' + event.order }), 1);
};
exports.nested = {
  run: async function run(event) {
    return { body: 'ok: refund ' + event.order, self: this === exports.nested };
  },
};
"""

APP_ESM = """
import { createRequire } from 'node:module';
const api = createRequire(import.meta.url)(process.env.FAKE_API);

export const handler = async (event) => {
  const span = api.trace.getTracer('fakeai').startSpan('chat fake-model');
  span.end();
  return { statusCode: 200, body: 'ok: refund ' + event.order };
};
"""


# What AWS's Node.js runtime (/var/runtime/bootstrap) starts node with unless the function's NODE_OPTIONS ask otherwise:
# a `require` of an ES module throws ERR_REQUIRE_ESM there on every Node.js release, whatever Node's own default is.
AWS_NODE_FLAGS = ["--no-experimental-require-module", "--no-experimental-detect-module"]

APP_ESM_MODEL_CALL = """
import { OpenAI } from 'openai';

const client = new OpenAI({ apiKey: 'sk-test', baseURL: process.env.STUB_URL + '/v1', maxRetries: 0 });

export const handler = async (event) => {
  const response = await client.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'Refund order ' + event.order }],
  });
  return { statusCode: 200, body: 'ok: refund ' + event.order, answer: response.choices[0].message.content };
};
"""

MODEL_REPLY = json.dumps(
    {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1,
        "model": "gpt-4o-mini",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "refunded"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
    }
).encode()


@pytest.fixture(scope="session")
def model_stub():
    """A provider that answers every chat completion, on a port of its own."""

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - the name http.server calls
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(MODEL_REPLY)))
            self.end_headers()
            self.wfile.write(MODEL_REPLY)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture(scope="session")
def openai_sdk(tmp_path_factory):
    """The function's bundled OpenAI SDK, installed from the fixture's lock file (as the container test installs it)."""
    directory = tmp_path_factory.mktemp("openai-sdk")
    source = ROOT / "testing" / "apps" / "nodejs" / "versions" / "openai-5"
    for name in ("package.json", "package-lock.json"):
        shutil.copy2(source / name, directory / name)
    command = ["npm", "ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"]
    subprocess.run(command, cwd=directory, check=True)  # noqa: S603 - fixed tool and arguments
    return directory / "node_modules"


@pytest.fixture(scope="session")
def layer_root(tmp_path_factory):
    """/opt as the layer leaves it, from the image's own payload."""
    scratch = tmp_path_factory.mktemp("nodejs-layer")
    payload = build.assemble(scratch / "payload", version="0.0.0-test", scratch=scratch)
    return build.lay_out(payload, scratch / "opt", arch="amd64", version="0.0.0-test")


class Layer:
    def __init__(self, opt: Path, tmp: Path):
        self.opt = opt
        self.wrapper = opt / "impact-ai-instrument"
        self.tmp = tmp
        self.task = tmp / "task"
        self.state = tmp / "state"
        for directory in (self.task, self.state):
            directory.mkdir(parents=True)
        (self.task / "node_modules" / "@anthropic-ai" / "sdk").mkdir(parents=True)
        (self.task / "node_modules" / "@anthropic-ai" / "sdk" / "package.json").write_text(
            json.dumps({"name": "@anthropic-ai/sdk", "version": "0.134.0"})
        )
        (self.task / "app.js").write_text(APP_CJS)

    def env(self, endpoint: str | None, **extra: str | None) -> dict[str, str]:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "AWS_LAMBDA_FUNCTION_NAME": "refund-bot",
            "AWS_LAMBDA_FUNCTION_VERSION": "$LATEST",
            "AWS_REGION": "eu-west-1",
            "LAMBDA_TASK_ROOT": str(self.task),
            "LAMBDA_RUNTIME_DIR": "/var/runtime",
            "_HANDLER": "app.handler",
            "AWS_LAMBDA_EXEC_WRAPPER": str(self.wrapper),
            "IMPACT_STATE_DIR": str(self.state),
            "FAKE_API": str(self.opt / "impact-ai" / "nodejs" / "node22" / "node_modules" / "@opentelemetry" / "api"),
            # Only the end of an invocation sends: the batch processor's own schedule would come too late to count.
            "OTEL_BSP_SCHEDULE_DELAY": "60000",
        }
        if endpoint:
            env["OTEL_EXPORTER_OTLP_ENDPOINT"] = endpoint
            env["OTEL_EXPORTER_OTLP_HEADERS"] = "authorization=Bearer%20test-ingest-key"
        env.update(extra)
        return {k: v for k, v in env.items() if v is not None}

    def invoke(self, env: dict[str, str], invocations: int = 3, command: list[str] | None = None) -> dict:
        args = [str(self.wrapper), *(command or [shutil.which("node"), str(RUNTIME), str(invocations)])]
        result = subprocess.run(  # noqa: S603 - test-owned script and interpreter
            args, env=env, capture_output=True, text=True, timeout=60, check=False
        )
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout.strip().splitlines()[-1])


@pytest.fixture
def layer(layer_root):
    with tempfile.TemporaryDirectory() as tmp:
        yield Layer(layer_root, Path(tmp))


@pytest.fixture
def sink():
    s = Sink()
    yield s
    s.close()


def resources(sink: Sink) -> list[dict]:
    out = []
    for request in sink.requests:
        body = request["body"]
        if request["headers"].get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        for resource_spans in json.loads(body)["resourceSpans"]:
            attributes = {a["key"]: next(iter(a["value"].values())) for a in resource_spans["resource"]["attributes"]}
            for scope_spans in resource_spans["scopeSpans"]:
                for span in scope_spans["spans"]:
                    out.append({"span": span["name"], "resource": attributes, "headers": request["headers"]})
    return out


def setup_state(sink: Sink) -> str | None:
    for request in sink.requests:
        body = request["body"]
        if request["headers"].get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        for resource_spans in json.loads(body)["resourceSpans"]:
            for scope_spans in resource_spans["scopeSpans"]:
                for span in scope_spans["spans"]:
                    if span["name"] == "impact.setup":
                        return next(
                            a["value"]["stringValue"] for a in span["attributes"] if a["key"] == "impact.setup.state"
                        )
    return None


def bodies(seen: dict) -> list:
    return [(i.get("result") or {}).get("body", i.get("error")) for i in seen["invocations"]]


EXPECTED = [f"ok: refund A-{n}" for n in range(3)]


# --- The function's spans, with the function's resource ---------------------------------------------------------------


def test_the_layer_traces_the_function_and_sends_within_each_invocation(layer, sink):
    seen = layer.invoke(layer.env(sink.url))
    assert bodies(seen) == EXPECTED
    assert seen["wrapped"] is True
    spans = resources(sink)
    calls = [s for s in spans if s["span"] == "chat fake-model"]
    assert len(calls) == 3, spans
    assert setup_state(sink) == "active"
    for span in spans:
        resource = span["resource"]
        assert resource["faas.name"] == "refund-bot"
        assert resource["service.name"] == "refund-bot"
        assert resource["cloud.provider"] == "aws"
        assert resource["cloud.platform"] == "aws_lambda"
        assert resource["cloud.region"] == "eu-west-1"
        assert resource["cloud.account.id"] == "123456789012"
        assert resource["cloud.resource_id"] == ARN
        assert span["headers"]["authorization"] == "Bearer test-ingest-key"


def test_the_function_sees_the_environment_it_was_given(layer, sink):
    seen = layer.invoke(layer.env(sink.url))
    first = seen["invocations"][0]["result"]
    assert first["nodeOptions"] is None  # the layer's --require is out of NODE_OPTIONS again
    assert first["handler"] == "app.handler"
    assert seen["handlerEnvironment"] == "app.handler"
    kept = layer.invoke(layer.env(sink.url, NODE_OPTIONS="--max-old-space-size=128"), invocations=1)
    assert kept["invocations"][0]["result"]["nodeOptions"] == "--max-old-space-size=128"
    assert bodies(kept) == EXPECTED[:1]


def test_an_es_module_handler_is_traced_too(layer, sink):
    (layer.task / "app.mjs").write_text(APP_ESM)
    (layer.task / "app.js").unlink()
    seen = layer.invoke(layer.env(sink.url, _HANDLER="app.handler"), invocations=2)
    assert bodies(seen) == EXPECTED[:2]
    assert len([s for s in resources(sink) if s["span"] == "chat fake-model"]) == 2


def test_an_es_module_handler_that_imports_a_provider_has_its_model_calls_traced(layer, sink, model_stub, openai_sdk):
    # What test_the_layer_traces_a_functions_model_calls[es-module-*] (python/tests/image/test_lambda_nodejs_rie.py)
    # runs in AWS's images: the function imports the provider's SDK as an ES module, and the runtime starts node as
    # AWS's does, so that `require` cannot load an ES module. The handler above only makes a span with the API and so
    # never proved this.
    shutil.copytree(openai_sdk, layer.task / "node_modules", dirs_exist_ok=True)
    (layer.task / "esm").mkdir()
    (layer.task / "esm" / "package.json").write_text(json.dumps({"type": "module"}))
    (layer.task / "esm" / "app.js").write_text(APP_ESM_MODEL_CALL)
    node = [shutil.which("node"), *AWS_NODE_FLAGS, str(RUNTIME), "3"]
    seen = layer.invoke(layer.env(sink.url, STUB_URL=model_stub, _HANDLER="esm/app.handler"), command=node)
    assert bodies(seen) == EXPECTED
    calls = [s for s in resources(sink) if s["span"] != "impact.setup"]
    assert len(calls) == 3, [s["span"] for s in resources(sink)]
    assert setup_state(sink) == "active"


def test_a_package_that_is_an_es_module_by_its_type_is_traced(layer, sink):
    (layer.task / "package.json").write_text(json.dumps({"type": "module"}))
    (layer.task / "app.js").write_text(APP_ESM)
    seen = layer.invoke(layer.env(sink.url), invocations=2)
    assert bodies(seen) == EXPECTED[:2]
    assert len([s for s in resources(sink) if s["span"] == "chat fake-model"]) == 2


def test_a_handler_in_a_directory_or_an_object_keeps_its_meaning(layer, sink):
    (layer.task / "src").mkdir()
    shutil.move(layer.task / "app.js", layer.task / "src" / "app.js")
    seen = layer.invoke(layer.env(sink.url, _HANDLER="src/app.nested.run"), invocations=2)
    assert [i["result"]["body"] for i in seen["invocations"]] == EXPECTED[:2]
    assert all(i["result"]["self"] is True for i in seen["invocations"])


def test_a_callback_handler_keeps_its_arity_and_is_flushed_before_it_returns(layer, sink):
    seen = layer.invoke(layer.env(sink.url, _HANDLER="app.callback"))
    assert seen["length"] == 3
    assert bodies(seen) == EXPECTED
    assert len([s for s in resources(sink) if s["span"] == "chat fake-model"]) == 3


def test_the_handlers_own_error_reaches_the_runtime_unchanged(layer, sink):
    seen = layer.invoke(layer.env(sink.url, _HANDLER="app.boom"), invocations=2)
    assert [i["error"] for i in seen["invocations"]] == [["RangeError", "order not found"]] * 2
    assert seen["wrapped"] is True


def test_a_handler_that_cannot_be_loaded_fails_as_it_would_without_the_layer(layer, sink):
    plain = layer.invoke(layer.env(sink.url, AWS_LAMBDA_EXEC_WRAPPER=None, _HANDLER="missing.handler"))
    seen = layer.invoke(layer.env(sink.url, _HANDLER="missing.handler"))
    assert seen["initError"][0] == plain["initError"][0] == "Error"
    assert "Cannot find module" in seen["initError"][1]
    assert "missing" in seen["initError"][1]
    (layer.task / "broken.js").write_text("throw new TypeError('top-level failure');\n")
    seen = layer.invoke(layer.env(sink.url, _HANDLER="broken.handler"))
    assert seen["initError"] == ["TypeError", "top-level failure"]


# --- The function always runs ----------------------------------------------------------------------------------------


class Silent:
    """An ingest that accepts connections and never answers."""

    def __init__(self):
        self.server = socket.socket()
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(16)
        self.url = f"http://127.0.0.1:{self.server.getsockname()[1]}"
        self.connections = []
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                connection, _ = self.server.accept()
            except OSError:
                return
            self.connections.append(connection)

    def close(self):
        self.server.close()
        for connection in self.connections:
            connection.close()


def test_an_ingest_that_never_answers_costs_each_invocation_at_most_the_flush_bound(layer, sink):
    plain = layer.invoke(layer.env(sink.url, AWS_LAMBDA_EXEC_WRAPPER=None), invocations=3)
    silent = Silent()
    try:
        seen = layer.invoke(layer.env(silent.url, IMPACT_LAMBDA_FLUSH_MS="100"), invocations=3)
    finally:
        silent.close()
    assert bodies(seen) == EXPECTED
    for invocation in seen["invocations"]:
        assert invocation["ms"] < 100 + 150
    assert all("result" in i for i in plain["invocations"])


def test_after_one_wait_runs_out_an_ingest_that_never_answers_costs_the_invocations_little(layer):
    silent = Silent()
    try:
        seen = layer.invoke(layer.env(silent.url), invocations=12)  # the default bound
    finally:
        silent.close()
    first, *rest = seen["invocations"]
    assert all("result" in invocation for invocation in seen["invocations"])
    assert first["ms"] < 200 + 150  # the one wait that runs out
    assert max(invocation["ms"] for invocation in rest) < 25, rest


@pytest.mark.parametrize("endpoint", [None, "http://127.0.0.1:9"])
def test_without_an_ingest_or_a_key_the_function_runs(layer, endpoint):
    env = layer.env(endpoint)
    env.pop("OTEL_EXPORTER_OTLP_HEADERS", None)
    seen = layer.invoke(env)
    assert bodies(seen) == EXPECTED


def test_a_broken_package_leaves_the_function_as_it_was(layer, sink):
    (layer.opt / "impact-ai" / "nodejs" / "impact" / "aws-lambda.js").chmod(0o644)
    (layer.opt / "impact-ai" / "nodejs" / "impact" / "aws-lambda.js").write_text("throw new Error('broken layer');\n")
    seen = layer.invoke(layer.env(sink.url))
    assert bodies(seen) == EXPECTED
    assert seen["wrapped"] is False
    assert seen["handlerEnvironment"] == "app.handler"


def test_a_layer_that_is_not_all_there_changes_nothing(layer, sink):
    shutil.rmtree(layer.opt / "impact-ai" / "nodejs" / "impact")
    seen = layer.invoke(layer.env(sink.url))
    assert bodies(seen) == EXPECTED
    assert seen["nodeOptions"] is None


def test_another_runtime_runs_exactly_as_it_would_without_the_layer(layer):
    env = layer.env(None)
    seen = subprocess.run(  # noqa: S603
        [str(layer.wrapper), "/usr/bin/env"], env=env, capture_output=True, text=True, timeout=30, check=True
    ).stdout.splitlines()
    assert not any(line.startswith(("NODE_OPTIONS=", "PYTHONPATH=")) for line in seen)


# --- One wrapper -----------------------------------------------------------------------------------------------------


def test_beside_another_tracers_lambda_wrapper_the_layer_stands_down(layer, sink):
    vendor = layer.task / "datadog-vendor"
    vendor.mkdir()
    (vendor / "handler.js").write_text(
        "const original = require('node:path').resolve(process.env.LAMBDA_TASK_ROOT, process.env.DD_LAMBDA_HANDLER);\n"
        "exports.handler = (event, context) => require(original).handler(event, context);\n"
    )
    seen = layer.invoke(layer.env(sink.url, _HANDLER="datadog-vendor/handler.handler", DD_LAMBDA_HANDLER="app"))
    assert bodies(seen) == EXPECTED
    assert seen["wrapped"] is False
    time.sleep(0.2)
    assert sink.requests == []  # a stood-down function reports to the kit's gateway only, which a function has none of

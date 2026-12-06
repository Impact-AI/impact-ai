# SPDX-License-Identifier: Apache-2.0

"""The Node.js routes of the Model Context Protocol SDK and of Mastra, as the preload arms them: CommonJS and ES modules
on Node 22, 24 and 26, the trace context across a transport, content off, and a hook that throws.

MCP's package cannot be resolved by its own name under CommonJS, so the preload hooks its files by name (routes.js);
Mastra has no OpenTelemetry switch, so the preload registers an exporter with the observability the application
configured (hooks/mastra.js). Both against the mock; the fixtures are testing/apps/nodejs/src/mcp.* and mastra.*."""

from __future__ import annotations

import json

import pytest

from containers import wait_until
from nodejs_support import (
    ANSWER,
    NODES,
    PROMPT,
    app_image,
    ask,
    readable,
    require_images,
    setup_reports,
    wait_ready,
)

MODULES = ["cjs", "esm"]
NO_CONTENT = {"OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT": "no_content"}


def start(start_app, node, library, variant, module, env=None):
    """The fixture of `library` in the module system asked for; ES modules are traced here whatever the matrix says (the
    matrix is what proves them)."""
    require_images(app_image(node))
    extension = "mjs" if module == "esm" else "cjs"
    app = start_app(
        node,
        ["node", f"{library}.{extension}"],
        directory=f"/apps/{variant}",
        env={"IMPACT_NODEJS_ESM": "on", **(env or {})},
    )
    wait_ready(app, timeout=40)
    return app


def named(mock, name: str) -> list[dict]:
    return [s for s in mock.spans() if s["name"] == name]


def request_span(mock, path: str, app) -> dict:
    """The server span of the HTTP request the fixture served at `path`."""

    def found():
        return [s for s in named(mock, "POST") if s["attrs"].get("url.path") == path]

    wait_until(found, timeout=30, message=lambda: f"the request span of {path}\n{app.logs()}")
    (request,) = found()
    return request


def wait_for(mock, *names: str, app=None) -> None:
    wait_until(
        lambda: all(named(mock, n) for n in names),
        timeout=30,
        message=lambda: f"{names} in {[s['name'] for s in mock.spans()]}\n{app.logs() if app else ''}",
    )


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
@pytest.mark.parametrize("node", NODES)
def test_an_mcp_tool_call_is_a_client_span_and_a_server_span_under_it(start_app, mock, node, module):
    app = start(start_app, node, "mcp", "mcp-1", module)
    assert ask(app, "mcp") == (200, {"answer": f"Hello from the stub. ({PROMPT})"}), app.logs()
    wait_for(mock, "tools/call lookup", "lookup.tool", app=app)
    (server,) = named(mock, "tools/call lookup")
    (client,) = named(mock, "lookup.tool")
    assert server["parentSpanId"] == client["spanId"] and server["traceId"] == client["traceId"]
    attrs = server["attrs"]
    assert attrs["mcp.method.name"] == "tools/call"
    assert attrs["gen_ai.operation.name"] == "execute_tool"
    assert attrs["gen_ai.tool.name"] == "lookup"
    assert PROMPT in attrs["gen_ai.tool.call.arguments"]
    assert PROMPT in attrs["gen_ai.tool.call.result"]
    assert client["attrs"]["traceloop.entity.name"] == "lookup"
    assert PROMPT in client["attrs"]["traceloop.entity.input"]
    # the call is the request's: both spans are in the trace of the HTTP request that made it
    request = request_span(mock, "/chat/mcp", app)
    assert server["traceId"] == request["traceId"]


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
@pytest.mark.parametrize("node", NODES)
def test_the_trace_context_crosses_an_mcp_transport(start_app, mock, node, module):
    """Streamable HTTP: the server handles each request in a context of its own, and the request's `_meta` is the only
    thing that says whose call it is (OpenInference's transport patch carries it)."""
    app = start(start_app, node, "mcp", "mcp-1", module)
    assert ask(app, "mcp-http")[0] == 200, app.logs()
    wait_for(mock, "tools/call lookup", "lookup.tool", app=app)
    (server,) = named(mock, "tools/call lookup")
    (client,) = named(mock, "lookup.tool")
    assert server["parentSpanId"] == client["spanId"], app.logs()
    assert server["traceId"] == client["traceId"]


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
def test_mcp_content_stays_off_the_spans_when_the_workload_says_so(start_app, mock, module):
    app = start(start_app, "24", "mcp", "mcp-1", module, env=NO_CONTENT)
    assert ask(app, "mcp")[0] == 200
    wait_for(mock, "tools/call lookup", "lookup.tool", app=app)
    spans = named(mock, "tools/call lookup") + named(mock, "lookup.tool")
    assert PROMPT not in json.dumps([s["attrs"] for s in spans])


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
@pytest.mark.parametrize("node", NODES)
def test_a_mastra_agent_run_is_an_agent_span_with_one_model_call_under_it(start_app, mock, node, module):
    app = start(start_app, node, "mastra", "mastra-1", module)
    assert ask(app, "mastra") == (200, {"answer": ANSWER}), app.logs()
    wait_for(mock, "invoke_agent plain", "chat gpt-4o-mini", app=app)
    (agent,) = named(mock, "invoke_agent plain")
    (chat,) = named(mock, "chat gpt-4o-mini")
    assert chat["parentSpanId"] == agent["spanId"] and chat["traceId"] == agent["traceId"]
    attrs = chat["attrs"]
    assert attrs["gen_ai.operation.name"] == "chat" and attrs["gen_ai.provider.name"] == "openai"
    assert attrs["gen_ai.request.model"] == "gpt-4o-mini"
    assert attrs["gen_ai.usage.input_tokens"] == 7 and attrs["gen_ai.usage.output_tokens"] == 5
    assert PROMPT in attrs["gen_ai.input.messages"] and ANSWER in attrs["gen_ai.output.messages"]
    request = request_span(mock, "/chat/mastra", app)
    assert agent["traceId"] == request["traceId"] and agent["parentSpanId"] == request["spanId"]
    # the generation, its steps and the chunks are Mastra's own detail: not a model call of their own
    assert sorted(
        s["name"] for s in mock.spans() if s["name"].startswith(("chat", "invoke_agent", "execute_tool"))
    ) == [
        "chat gpt-4o-mini",
        "invoke_agent plain",
    ]


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
def test_a_mastra_tool_call_is_a_tool_span_beside_the_two_model_calls_of_its_run(start_app, mock, module):
    app = start(start_app, "24", "mastra", "mastra-1", module)
    assert ask(app, "mastra-tool")[0] == 200, app.logs()
    wait_for(mock, "invoke_agent with-tool", "execute_tool lookup", app=app)
    (agent,) = named(mock, "invoke_agent with-tool")
    (tool,) = named(mock, "execute_tool lookup")
    wait_until(lambda: len(named(mock, "chat gpt-4o-mini")) == 2, timeout=15, message="two model calls")
    calls = named(mock, "chat gpt-4o-mini")
    assert tool["attrs"]["gen_ai.tool.name"] == "lookup" and "Paris" in tool["attrs"]["gen_ai.tool.call.arguments"]
    assert {s["parentSpanId"] for s in [tool, *calls]} == {agent["spanId"]}


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
def test_mastra_content_stays_off_the_spans_when_the_workload_says_so(start_app, mock, module):
    app = start(start_app, "24", "mastra", "mastra-1", module, env=NO_CONTENT)
    assert ask(app, "mastra")[0] == 200
    wait_for(mock, "chat gpt-4o-mini", app=app)
    assert PROMPT not in json.dumps([s["attrs"] for s in mock.spans() if s["name"].startswith("chat")])
    assert ANSWER not in json.dumps([s["attrs"] for s in mock.spans() if s["name"].startswith("chat")])


@pytest.mark.nodejs
def test_a_hook_that_throws_is_reported_with_the_library_and_the_exception_type(start_app, mock, tmp_path):
    """A package named like the MCP SDK whose Client cannot be patched (a frozen prototype): the hook throws inside the
    application's own `require`. The application starts and answers as it would, and a second setup report names the
    library and the type of the exception, and lists the library as untraced; nothing of the exception's message."""
    package = tmp_path / "node_modules" / "@modelcontextprotocol" / "sdk"
    (package / "dist" / "cjs" / "client").mkdir(parents=True)
    (package / "package.json").write_text(
        json.dumps(
            {
                "name": "@modelcontextprotocol/sdk",
                "version": "1.20.0",
                "exports": {"./client/index.js": {"require": "./dist/cjs/client/index.js"}},
            }
        )
    )
    (package / "dist" / "cjs" / "client" / "index.js").write_text(
        "class Client { connect() {} request() {} close() {} }\n"
        "Object.freeze(Client.prototype);\n"
        "exports.Client = Client;\n"
    )
    (tmp_path / "broken.cjs").write_text(
        "const { Client } = require('@modelcontextprotocol/sdk/client/index.js');\n"
        "require('node:http').createServer((q, r) => {\n"
        "  r.setHeader('content-type', 'application/json');\n"
        "  r.end(JSON.stringify({ answer: typeof Client }));\n"
        "}).listen(8000, '0.0.0.0');\n"
    )
    readable(tmp_path)
    require_images(app_image("24"))
    app = start_app("24", ["node", "broken.cjs"], directory="/broken", mounts={str(tmp_path): "/broken:ro"})
    wait_ready(app, timeout=40)
    assert ask(app, "x") == (200, {"answer": "function"}), app.logs()
    wait_until(lambda: len(setup_reports(mock)) >= 2, timeout=30, message=lambda: f"two setup reports\n{app.logs()}")
    # The two reports are the one at start and the one the throw makes; which of them the mock receives first is not the
    # point (the first is built when it is sent, and a slow runner sends it after the throw), so the one that names the
    # skip is picked by what it says.
    named = [r["attrs"] for r in setup_reports(mock) if "impact.setup.skipped" in r["attrs"]]
    assert named, f"no setup report names the skipped library\n{app.logs()}"
    second = named[0]
    assert second["impact.setup.state"] == "active"
    assert second["impact.setup.skipped"] == "modelcontextprotocol-sdk: its hook threw TypeError"
    assert second["impact.setup.untraced"] == ["modelcontextprotocol-sdk 1.20.0"]
    assert "Cannot" not in json.dumps(second)  # the message of the exception ("Cannot add property ...") is not in it

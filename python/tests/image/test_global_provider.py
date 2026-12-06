# SPDX-License-Identifier: Apache-2.0

"""The application's own OpenTelemetry state stays its own, for the libraries that make their spans with the global
tracer (Google ADK here; the rules are in python/tests/unit/test_global_provider.py).

A workload with such a library and no tracer of its own gets the package's provider as the global one, and the library's
spans reach Impact AI (the cells of the qualification). A workload that sets a provider of its own, in code, after the
process started, or by hand before the library is imported, keeps it: the library's spans go to it as they would without
the kit, the package's spans for that library stop, its other libraries stay traced (Google's SDK under ADK), and the
setup report names the library as owned by another tracer.
"""

from __future__ import annotations

import pytest

from conftest import app_image, require_images
from containers import http, wait_until

PROMPT, ANSWER = "What is the weather in Paris?", "Hello from the stub."
UVICORN = ["uvicorn", "app_google_adk:app", "--host", "0.0.0.0", "--port", "8000"]  # noqa: S104
ADK_SCOPE = "gcp.vertex.agent"  # the tracer name of ADK's own spans


def adk_spans(mock) -> list[dict]:
    return [s for s in mock.spans() if s["scope"] == ADK_SCOPE]


def report(mock) -> dict:
    """The attributes of the last setup report."""
    reports = [s for s in mock.spans() if s["name"] == "impact.setup"]
    return reports[-1]["attrs"] if reports else {}


def run(start_app, route: str, env: dict[str, str]):
    image = app_image("3.12", "google-adk")
    require_images(image)
    app = start_app(image, UVICORN, env={"IMPACT_QUALIFICATION_MATRIX": "1", **env})
    wait_until(lambda: http("GET", f"{app.url}/healthz")[0] == 200, timeout=90, message="the workload to start")
    assert http("POST", f"{app.url}{route}", {"prompt": PROMPT}, timeout=90) == (200, {"answer": ANSWER})
    return app


def model_calls(mock) -> list[dict]:
    return [s for s in mock.spans() if s["attrs"].get("gen_ai.operation.name") == "generate_content"]


@pytest.mark.image
def test_a_workload_with_no_tracer_of_its_own_gets_the_adk_spans_through_the_global_provider(start_app, mock):
    app = run(start_app, "/agent/google-adk", {})
    wait_until(lambda: adk_spans(mock), timeout=30, message="the ADK spans")
    assert http("GET", f"{app.url}/otel/global-tracer-provider")[1]["provider"] == "GlobalProvider"
    assert not report(mock).get("impact.setup.skipped")


@pytest.mark.image
def test_a_provider_the_application_sets_in_code_after_the_start_receives_adk_s_spans(start_app, mock):
    app = run(start_app, "/agent/google-adk-own", {})
    names = http("GET", f"{app.url}/own-spans")[1]["names"]
    assert any(name.startswith("invoke_agent") for name in names), names
    assert any(name.startswith("execute_tool") for name in names), names
    wait_until(lambda: model_calls(mock), timeout=30, message="the model calls")  # Google's SDK stays traced
    assert adk_spans(mock) == []  # the package's spans for ADK stopped: the application's provider has them
    skipped = wait_until(lambda: report(mock).get("impact.setup.skipped"), timeout=30, message="the report")
    assert "google_adk: owned by another tracer" in skipped
    assert any(entry.startswith("google-adk ") for entry in report(mock)["impact.setup.untraced"])


@pytest.mark.image
def test_a_provider_the_application_configured_by_hand_before_importing_adk_is_left_alone(start_app, mock):
    app = run(start_app, "/agent/google-adk", {"OWN_TRACER": "at-import"})
    names = http("GET", f"{app.url}/own-spans")[1]["names"]
    assert any(name.startswith("invoke_agent") for name in names), names
    wait_until(lambda: model_calls(mock), timeout=30, message="the model calls")
    assert adk_spans(mock) == []
    skipped = wait_until(lambda: report(mock).get("impact.setup.skipped"), timeout=30, message="the report")
    assert "google_adk: owned by another tracer" in skipped
    # The package never registered anything: the global provider is the application's SDK provider.
    assert http("GET", f"{app.url}/otel/global-tracer-provider")[1]["provider"] == "TracerProvider"


@pytest.mark.image
def test_an_mcp_server_s_span_is_a_child_of_the_client_s_span_across_a_socket(start_app, mock):
    # MCP's SDK 2 carries the trace context in the request's `_meta`: the server's span, made by the SDK's server side
    # when the request arrives over Streamable HTTP, is the child of the span the client made when it sent the request.
    image = app_image("3.12", "mcp")
    require_images(image)
    app = start_app(image, ["uvicorn", "app_mcp:app", "--host", "0.0.0.0", "--port", "8000"])  # noqa: S104
    wait_until(lambda: http("GET", f"{app.url}/healthz")[0] == 200, timeout=90, message="the workload to start")
    assert http("POST", f"{app.url}/agent/mcp-http", {"prompt": PROMPT}, timeout=90) == (200, {"answer": ANSWER})

    def pair():
        spans = [s for s in mock.spans() if s["scope"] == "mcp-python-sdk" and "tools/call" in s["name"]]
        client = [s for s in spans if s["name"].startswith("MCP send")]
        server = [s for s in spans if not s["name"].startswith("MCP send")]
        return (client[0], server[0]) if client and server else None

    client, server = wait_until(pair, timeout=30, message="the client's and the server's tool-call spans")
    assert server["parentSpanId"] == client["spanId"]
    assert server["traceId"] == client["traceId"]
    assert server["attrs"]["gen_ai.tool.name"] == "get_weather"

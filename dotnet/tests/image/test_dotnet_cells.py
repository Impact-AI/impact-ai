# SPDX-License-Identifier: Apache-2.0

"""The cells: the libraries a workload calls a model through that put their own spans on the agent's activity sources,
and the checks every cell shares.

The upstream agent (1.18.0) has no instrumentation of the AI libraries, but it records any activity source it is told of
(OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES) and the libraries record theirs once their own switch is on. The chart's
Instrumentation env names the source of each library a cell below proves, and sets its switch:

  - Semantic Kernel (1.82), over its OpenAI connector: `Microsoft.SemanticKernel.Diagnostics`, the prompt and the answer
  as
    span events (the two SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS settings);
  - the OpenAI .NET library (2.15) and Azure OpenAI (Azure.AI.OpenAI 2.1.0, with the OpenAI library 2.1.0 it is built
  on):
    `OpenAI.*` (OPENAI_EXPERIMENTAL_ENABLE_OPEN_TELEMETRY), model, tokens and finish reasons, no content: the library
    records none. Azure OpenAI's spans read provider `openai` and the deployment's name as the model.

On every .NET the build names, with the fixtures of testing/apps/dotnet. Microsoft.Extensions.AI and Microsoft Agent
Framework are in test_dotnet_chat_clients.py. Health probes make no spans (the last test).
"""

from __future__ import annotations

import time

import pytest
from dotnet_support import (
    AZURE,
    DOTNETS,
    OPENAI,
    SK,
    agent_spans,
    chat_spans,
    http,
    server_span,
    wait_ready,
    wait_until,
)

pytestmark = pytest.mark.dotnet

ANSWER = "Hello from the stub."

# command, path, activity source, the model the span names, content on the span's events
CELLS = {
    "semantic-kernel": (SK, "/sk", "Microsoft.SemanticKernel.Diagnostics", "gpt-4o-mini", True),
    "openai": (OPENAI, "/openai", "OpenAI.ChatClient", "gpt-4o-mini", False),
    "azure-openai": (AZURE, "/azure", "OpenAI.ChatClient", "support-gpt4o", False),
}


@pytest.mark.parametrize("dotnet", DOTNETS)
@pytest.mark.parametrize("cell", CELLS)
def test_a_library_that_records_its_own_spans_is_traced_without_code(start_app, mock, dotnet, cell):
    command, path, scope, model, content = CELLS[cell]
    app = start_app(dotnet=dotnet, command=command)
    wait_ready(app)
    status, answer = http("POST", f"{app.url}{path}", {})
    assert status == 200 and ANSWER in str(answer), (status, answer, app.logs()[-3000:])
    spans = wait_until(lambda: chat_spans(mock), timeout=60, message=lambda: f"the chat span\n{app.logs()[-5000:]}")
    server = wait_until(lambda: server_span(mock, path), timeout=30, message="the request's span")
    time.sleep(1.5)
    spans = chat_spans(mock)
    assert [s["scope"] for s in spans] == [scope], [s["scope"] for s in spans]  # one model call, one span
    span = spans[0]
    attrs = span["attrs"]
    assert attrs["gen_ai.request.model"] == model
    assert int(attrs["gen_ai.usage.input_tokens"]) == 7 and int(attrs["gen_ai.usage.output_tokens"]) == 5
    assert attrs["gen_ai.system"] == "openai"
    assert span["trace_id"] == server["trace_id"] and span["parent_span_id"] == server["span_id"]
    assert span["resource"]["service.name"] == "support-assistant"
    if content:
        assert {"gen_ai.user.message", "gen_ai.choice"} <= set(span["events"]), span["events"]
    else:
        # the library records no content: the row reads No content
        assert "gen_ai.input.messages" not in attrs and not span["events"]
    # no span has a parent that was never sent
    ids = {s["span_id"] for s in agent_spans(mock)}
    assert all(s["parent_span_id"] in ids or not s["parent_span_id"] for s in agent_spans(mock))
    calls = [s for s in agent_spans(mock) if "/chat/completions" in str(s["attrs"].get("url.full", ""))]
    if scope == "OpenAI.ChatClient":
        # the OpenAI library's own span is the model call, and the HTTP call to the provider is under it
        assert calls and all(c["parent_span_id"] == span["span_id"] for c in calls), calls
    else:
        # a library over the OpenAI library (Semantic Kernel): the OpenAI library's span under its own is not recorded
        # (the hook clears it as it starts), and the HTTP call under that follows its parent and is not recorded either
        assert calls == [], calls
    logs = app.logs()
    assert "impact.ai: started" in logs, logs[-3000:]


def test_semantic_kernel_content_follows_its_setting(start_app, mock):
    """Without the sensitive setting Semantic Kernel records the call and no prompt or answer."""
    app = start_app(command=SK, spec={"SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS_SENSITIVE": "false"})
    wait_ready(app)
    assert http("POST", f"{app.url}/sk", {})[0] == 200
    span = wait_until(lambda: chat_spans(mock), timeout=60, message=lambda: f"the chat span\n{app.logs()[-5000:]}")[0]
    assert int(span["attrs"]["gen_ai.usage.input_tokens"]) == 7
    assert not {"gen_ai.user.message", "gen_ai.choice"} & set(span["events"]), span["events"]


@pytest.mark.parametrize("dotnet", DOTNETS)
def test_health_probes_make_no_spans(start_app, mock, dotnet):
    """The fixture answers /healthz only; the others are 404s, which are server activities all the same. Requests to the
    usual probe and metrics paths make no spans, a path that only looks like one does, and the request that follows
    does."""
    app = start_app(dotnet=dotnet)
    wait_ready(app)  # polls /healthz
    probes = ["/healthz", "/health", "/livez", "/readyz", "/ping", "/metrics", "/actuator/health", "/-/ready"]
    for path in probes:
        http("GET", f"{app.url}{path}")
    http("GET", f"{app.url}/api/healthy-food")
    assert http("POST", f"{app.url}/chat", {})[0] == 200
    wait_until(
        lambda: server_span(mock, "/chat"), timeout=60, message=lambda: f"the request's span\n{app.logs()[-5000:]}"
    )
    wait_until(
        lambda: server_span(mock, "/api/healthy-food"), timeout=30, message="the span of a path that is no probe"
    )
    time.sleep(1.5)
    seen = {s["attrs"].get("url.path") for s in agent_spans(mock) if s["kind"] == 2}
    assert seen == {"/chat", "/api/healthy-food"}, seen

# SPDX-License-Identifier: Apache-2.0

"""The libraries of the Node.js matrix that make a model call of their own or wrap another's: Amazon Bedrock Runtime
and its agent runtime, LangChain.js and LangGraph.js, the Vercel AI SDK 7, the OpenAI Agents SDK, Google's Gen AI SDK
and
Agent Development Kit and Mistral's SDK. The matrix (test_nodejs_matrix.py) says which versions and module systems are
traced; these tests say what a traced call looks like: counted once, as its innermost span, and without the prompt and
the answer when the workload turns content off, and no span at all where the AI SDK is told not to trace a call.

The fixtures are testing/apps/nodejs/src/<library>.*, against the mock providers. ES modules run with
IMPACT_NODEJS_ESM=on:
the matrix is what proves them."""

from __future__ import annotations

import json
import time

import pytest
from matrix_cells import VARIANTS

from nodejs_support import (
    ANSWER,
    NODES,
    PROMPT,
    app_image,
    ask,
    llm_spans,
    require_images,
    settle,
    wait_ready,
)

try:  # the tests can also run on the machine's own Node.js (scripts/qualify_nodejs_local.py)
    from local_native import LOCAL

    if LOCAL:
        from local_native import mock, start_app  # noqa: F401
except ImportError:  # pragma: no cover
    LOCAL = False

MODULES = ["cjs", "esm"]
NO_CONTENT = {"OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT": "no_content"}
# the newest fixture of each library, and the calls it makes (matrix_cells.py: the names of the model calls)
LIBRARIES = [
    "bedrock-3",
    "bedrock-agent-3",
    "langchain-1",
    "langgraph-1",
    "ai-7",
    "openai-agents-0",
    "genai-3",
    "adk-2",
    "mistral-3",
]
CALLS = [(variant, call) for variant in LIBRARIES for call in VARIANTS[variant].calls]
# a framework's own span for a model call, and the library whose span it is the parent of (the provider's)
FRAMEWORK_SPANS = {"langchain-1": "ChatOpenAI", "langgraph-1": "ChatOpenAI", "openai-agents-0": "response"}


def start(start_app, node, variant, module, env=None):
    if not LOCAL:
        require_images(app_image(node))
    spec = VARIANTS[variant]
    app = start_app(
        node,
        ["node", f"{spec.script}.{'mjs' if module == 'esm' else 'cjs'}"],
        directory=f"/apps/{variant}",
        env={"IMPACT_NODEJS_ESM": "on", **(env or {})},
    )
    wait_ready(app, timeout=40)
    return app


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
@pytest.mark.parametrize(("variant", "call"), CALLS, ids=[f"{v}-{c.handler}" for v, c in CALLS])
def test_a_model_call_is_counted_once_as_its_innermost_span(start_app, mock, module, variant, call):
    app = start(start_app, "24", variant, module)
    status, _ = ask(app, call.handler)
    assert status == 200, app.logs()
    spans = settle(mock, len(call.spans), timeout=30)
    assert sorted(s["name"] for s in spans) == sorted(call.spans), app.logs()
    assert any(PROMPT in json.dumps(s["attrs"]) and ANSWER in json.dumps(s["attrs"]) for s in spans)
    framework = FRAMEWORK_SPANS.get(variant)
    if framework:
        # the provider's span is below the framework's span for the call, so the framework's is not counted too
        everything = {s["spanId"]: s for s in mock.spans()}
        for span in spans:
            parent = everything.get(span.get("parentSpanId"))
            if span["name"] != "lookup":
                assert parent is not None and parent["name"] == framework, (span["name"], app.logs())


@pytest.mark.nodejs
@pytest.mark.parametrize("node", NODES)
@pytest.mark.parametrize("variant", ["langchain-1", "openai-agents-0"])
def test_the_framework_span_nests_the_provider_span_on_every_node(start_app, mock, node, variant):
    app = start(start_app, node, variant, "cjs")
    call = VARIANTS[variant].calls[0]
    assert ask(app, call.handler)[0] == 200, app.logs()
    spans = settle(mock, len(call.spans), timeout=30)
    assert sorted(s["name"] for s in spans) == sorted(call.spans), app.logs()


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
@pytest.mark.parametrize(("variant", "call"), CALLS, ids=[f"{v}-{c.handler}" for v, c in CALLS])
def test_content_stays_off_the_spans_when_the_workload_says_so(start_app, mock, module, variant, call):
    app = start(start_app, "24", variant, module, env=NO_CONTENT)
    assert ask(app, call.handler)[0] == 200, app.logs()
    spans = settle(mock, len(call.spans), timeout=30)
    assert sorted(s["name"] for s in spans) == sorted(call.spans), app.logs()
    everything = json.dumps([s["attrs"] for s in mock.spans()])
    assert PROMPT not in everything and ANSWER not in everything


@pytest.mark.nodejs
@pytest.mark.parametrize("module", MODULES)
def test_the_ai_sdk_traces_nothing_of_a_call_that_turns_its_telemetry_off(start_app, mock, module):
    app = start(start_app, "24", "ai-7", module)
    assert ask(app, "ai-off")[0] == 200, app.logs()
    time.sleep(8)  # the batch of spans leaves within five seconds
    assert llm_spans(mock) == [], [s["name"] for s in mock.spans()]
    # the next call of the same process, which does not turn it off, is traced
    assert ask(app, "ai")[0] == 200, app.logs()
    assert [s["name"] for s in settle(mock, 1, timeout=30)] == ["chat gpt-4o-mini"]

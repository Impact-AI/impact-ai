# SPDX-License-Identifier: Apache-2.0

"""The AI cells of the Java image: a workload on each Java the image is built for, calling a model through the OpenAI
Java SDK (the oldest series the agent traces, and the newest) and through Amazon Bedrock Runtime (the AWS SDK for Java
2.x), against the mock providers. Each call arrives as one model-call span with provider, model and tokens, inside the
request's trace; its prompt and answer arrive as GenAI log events at the gateway's /v1/logs, joined to the span by trace
and span ID, and nothing else leaves as a log. A cell proves what it says here, nothing more."""

from __future__ import annotations

import time

import pytest
from java_support import (
    GENAI_CELLS,
    agent_logs,
    agent_spans,
    genai_image,
    http,
    paths,
    require_images,
    wait_ready,
    wait_until,
)

pytestmark = pytest.mark.java

QUESTION = "Where is my order?"
ANSWER = "Hello from the stub."


def chat_spans(mock) -> list[dict]:
    return [s for s in agent_spans(mock) if s["attrs"].get("gen_ai.operation.name") == "chat"]


@pytest.mark.parametrize(("java", "series"), GENAI_CELLS, ids=[f"java{j}-openai{s}" for j, s in GENAI_CELLS])
def test_model_calls_arrive_as_spans_with_their_content_as_log_events(start_app, mock, java, series):
    image = genai_image(java, series)
    require_images(image)
    app = start_app(java, image=image)
    wait_ready(app)
    assert http("POST", f"{app.url}/chat/openai", {})[0] == 200
    assert http("POST", f"{app.url}/chat/bedrock", {})[0] == 200
    assert http("POST", f"{app.url}/log", {})[0] == 200

    wait_until(
        lambda: len(chat_spans(mock)) >= 2,
        timeout=60,
        message=lambda: f"two model-call spans\n{app.logs()}",
    )
    time.sleep(1.5)  # anything else the agent would send arrives in the next batch
    calls = chat_spans(mock)
    assert len(calls) == 2, f"one span for each model call: {[c['name'] for c in calls]}"
    by_provider = {c["attrs"]["gen_ai.provider.name"]: c for c in calls}
    assert set(by_provider) == {"openai", "aws.bedrock"}, by_provider.keys()

    openai, bedrock = by_provider["openai"], by_provider["aws.bedrock"]
    assert openai["attrs"]["gen_ai.request.model"] == "gpt-4o-mini"
    assert bedrock["attrs"]["gen_ai.request.model"] == "amazon.nova-lite-v1:0"
    assert openai["scope"].startswith("io.opentelemetry.openai-java"), openai["scope"]
    assert bedrock["scope"].startswith("io.opentelemetry.aws-sdk"), bedrock["scope"]
    for call in calls:
        assert call["attrs"]["gen_ai.usage.input_tokens"] > 0 and call["attrs"]["gen_ai.usage.output_tokens"] > 0
        assert call["resource"]["service.name"] == "support-assistant"
        assert call["resource"]["telemetry.distro.name"] == "impact-instrumentation"

    # Each call is inside the trace of the request that made it: the server span of its route is in that trace.
    servers = {s["attrs"].get("url.path"): s for s in agent_spans(mock) if s["kind"] == 2}
    assert openai["trace_id"] == servers["/chat/openai"]["trace_id"]
    assert bedrock["trace_id"] == servers["/chat/bedrock"]["trace_id"]

    # The content arrives as GenAI log events, each joined to its model call by trace and span ID, and only those:
    # the application's own log line stays in the pod.
    wait_until(
        lambda: len(agent_logs(mock)) >= 4,
        timeout=60,
        message=lambda: f"the GenAI log events\n{app.logs()}",
    )
    time.sleep(1.0)
    logs = agent_logs(mock)
    assert logs and all(log["event"].startswith("gen_ai.") for log in logs), [log["event"] for log in logs]
    for call in calls:
        mine = [log for log in logs if (log["trace_id"], log["span_id"]) == (call["trace_id"], call["span_id"])]
        assert {log["event"] for log in mine} >= {"gen_ai.user.message", "gen_ai.choice"}, mine
        assert QUESTION in str([log["body"] for log in mine if log["event"] == "gen_ai.user.message"])
        assert ANSWER in str([log["body"] for log in mine if log["event"] == "gen_ai.choice"])
    assert not [log for log in logs if "application log line" in str(log["body"])]
    assert [p for p in paths(mock) if "metrics" in p] == []

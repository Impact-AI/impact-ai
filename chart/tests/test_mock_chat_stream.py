# SPDX-License-Identifier: Apache-2.0

"""The mock provider (testing/mock/server.py) answers a streamed OpenAI chat request as server-sent events.

A library that streams its model calls (a LlamaIndex agent, an application that asks for `stream=True`) is traced from
what the SDK makes of the stream, so the mock's stream has to be one the SDK accepts: the tool call or the
text in pieces, the finish reason, the usage in a last chunk when the request asks for it, and [DONE].
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

SERVER = Path(__file__).resolve().parents[2] / "testing" / "mock" / "server.py"
spec = importlib.util.spec_from_file_location("mock_server", SERVER)
mock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mock)

TOOL = {
    "type": "function",
    "function": {"name": "get_weather", "parameters": {"properties": {"city": {"type": "string"}}}},
}


def events(body: bytes) -> list:
    lines = [line for line in body.decode().split("\n\n") if line]
    assert all(line.startswith("data: ") for line in lines)
    return [line.removeprefix("data: ") for line in lines]


def test_a_streamed_answer_is_the_text_in_two_parts_then_done():
    sent = events(mock.chat_stream({"model": "m", "messages": []}))
    assert sent[-1] == "[DONE]"
    chunks = [json.loads(item) for item in sent[:-1]]
    text = "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks if c["choices"])
    assert text == mock.ANSWER
    assert sum(1 for c in chunks if c["choices"] and c["choices"][0]["delta"].get("content")) == 2
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"
    assert all("usage" not in c for c in chunks)


def test_the_usage_comes_last_when_the_request_asks_for_it():
    sent = events(mock.chat_stream({"model": "m", "messages": [], "stream_options": {"include_usage": True}}))
    last = json.loads(sent[-2])
    assert last["choices"] == []
    assert last["usage"] == {"prompt_tokens": 7, "completion_tokens": 5, "total_tokens": 12}


def test_a_request_that_offers_a_tool_streams_the_call_of_the_tool_then_the_answer():
    first = [
        json.loads(item) for item in events(mock.chat_stream({"model": "m", "messages": [], "tools": [TOOL]}))[:-1]
    ]
    calls = [
        c["choices"][0]["delta"]["tool_calls"][0]
        for c in first
        if c["choices"] and "tool_calls" in c["choices"][0]["delta"]
    ]
    assert calls[0]["function"]["name"] == "get_weather" and calls[0]["id"]
    assert json.loads("".join(call["function"].get("arguments", "") for call in calls)) == {"city": "Paris"}
    assert first[-1]["choices"][0]["finish_reason"] == "tool_calls"
    answered = {"model": "m", "tools": [TOOL], "messages": [{"role": "tool", "content": "Sunny"}]}
    last = [json.loads(item) for item in events(mock.chat_stream(answered))[:-1]]
    assert last[-1]["choices"][0]["finish_reason"] == "stop"

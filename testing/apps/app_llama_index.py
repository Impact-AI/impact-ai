# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with LlamaIndex, with one tool, and no tracing of its own.

POST /agent/llama-index: a FunctionAgent calls its model through LlamaIndex's OpenAI integration (the OpenAI SDK under
it), streaming, as the agent does by default; the mock provider (testing/mock/server.py) answers the first call with a
call of the tool `get_weather` and the second with the usual answer, as server-sent events: one round of an agent loop.
The app imports LlamaIndex when it starts, as an application does, so that the overhead measurement counts the
instrumentation's start in the start time.
"""

import os

from fastapi import FastAPI
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.llms.openai import OpenAI
from pydantic import BaseModel

app = FastAPI()
STUB = os.environ["STUB_URL"]


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/otel/global-tracer-provider")
def global_tracer_provider():
    """The process's global tracer provider (the package never sets it for a library that is given its provider),
    and the
    GenAI log-event switch the package leaves as the application had it."""
    emit_event = os.environ.get("OTEL_INSTRUMENTATION_GENAI_EMIT_EVENT")
    try:
        from opentelemetry import trace
    except ImportError:
        return {"provider": None, "genaiEmitEvent": emit_event}
    return {"provider": type(trace.get_tracer_provider()).__name__, "genaiEmitEvent": emit_event}


def get_weather(city: str) -> str:
    """Weather of a city."""
    return f"Sunny in {city}"


@app.post("/agent/llama-index")
async def llama_index_agent(ask: Ask):
    # The agent streams its model calls (its default); OpenAI sends the token counts of a stream only when the request
    # asks for them, as an application that wants them does.
    llm = OpenAI(
        model="gpt-4o-mini",
        api_base=STUB + "/v1",
        api_key="sk-test",
        additional_kwargs={"stream_options": {"include_usage": True}},
    )
    agent = FunctionAgent(name="weather_agent", tools=[get_weather], llm=llm, system_prompt="be brief")
    return {"answer": str(await agent.run(ask.prompt))}

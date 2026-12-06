# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Microsoft Agent Framework, with one tool, and no tracing of its own.

POST /agent/agent-framework: the agent calls its model through the OpenAI SDK; the mock provider
(testing/mock/server.py) answers the first call with a call of the tool `get_weather` and the second with the usual
answer, one round of an agent loop. The framework makes its agent, model and tool spans with the global OpenTelemetry
tracer, and the app sets no tracer provider and never calls `enable_instrumentation()`: the package registers its own
provider globally for the workload and makes that one call, so that those spans reach Impact AI.

POST /agent/agent-framework-off: the same agent in an application that turned the framework's telemetry off
(`disable_instrumentation()`); the package leaves that choice alone, and the answer is the same.
"""

import os

from agent_framework import Agent
from agent_framework.openai import OpenAIChatCompletionClient
from fastapi import FastAPI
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
    """The process's global tracer provider, as a library that makes its spans with the global tracer sees it, and the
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


def weather_agent() -> Agent:
    client = OpenAIChatCompletionClient(model="gpt-4o-mini", api_key="sk-test", base_url=STUB + "/v1")
    return Agent(client=client, name="weather_agent", instructions="be brief", tools=[get_weather])


@app.post("/agent/agent-framework")
async def agent_framework_agent(ask: Ask):
    return {"answer": (await weather_agent().run(ask.prompt)).text}


@app.post("/agent/agent-framework-off")
async def agent_framework_off(ask: Ask):
    from agent_framework.observability import disable_instrumentation

    disable_instrumentation()
    return {"answer": (await weather_agent().run(ask.prompt)).text}

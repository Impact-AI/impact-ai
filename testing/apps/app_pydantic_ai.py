# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Pydantic AI, with one tool, and no tracing of its own.

POST /agent/pydantic-ai: the agent calls its model through the OpenAI SDK; the mock provider (testing/mock/server.py)
answers the first call with a call of the tool `get_weather` and the second with the usual answer, one round of an agent
loop. The app never calls `Agent.instrument_all()` and passes no `instrument=`: the package makes that one call when the
app imports Pydantic AI, which it does when it starts, as an application does.

POST /agent/pydantic-ai-own: the same agent in an application that switched Pydantic AI's telemetry off for its agent
(`instrument=False`); the package leaves that choice alone, and the answer is the same.
"""

import os

from fastapi import FastAPI
from pydantic import BaseModel
from pydantic_ai import Agent
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

app = FastAPI()
STUB = os.environ["STUB_URL"]


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/otel/global-tracer-provider")
def global_tracer_provider():
    """The process's global tracer provider (the package gives Pydantic AI its own provider and never sets this
    one), and
    the GenAI log-event switch the package leaves as the application had it."""
    emit_event = os.environ.get("OTEL_INSTRUMENTATION_GENAI_EMIT_EVENT")
    try:
        from opentelemetry import trace
    except ImportError:
        return {"provider": None, "genaiEmitEvent": emit_event}
    return {"provider": type(trace.get_tracer_provider()).__name__, "genaiEmitEvent": emit_event}


def get_weather(city: str) -> str:
    """Weather of a city."""
    return f"Sunny in {city}"


def weather_agent(**options) -> Agent:
    model = OpenAIChatModel("gpt-4o-mini", provider=OpenAIProvider(base_url=STUB + "/v1", api_key="sk-test"))
    return Agent(model, name="weather_agent", instructions="be brief", tools=[get_weather], **options)


@app.post("/agent/pydantic-ai")
async def pydantic_ai_agent(ask: Ask):
    return {"answer": (await weather_agent().run(ask.prompt)).output}


@app.post("/agent/pydantic-ai-own")
async def pydantic_ai_own(ask: Ask):
    return {"answer": (await weather_agent(instrument=False).run(ask.prompt)).output}

# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Agno, with one tool, and no tracing of its own.

POST /agent/agno: the agent calls its model through the OpenAI SDK; the mock provider (testing/mock/server.py)
answers the
first call with a call of the tool `get_weather` and the second with the usual answer, one round of an agent loop. The
app imports Agno when it starts, as an application does, so that the overhead measurement counts the instrumentation's
start in the start time. Agno's own telemetry (its usage statistics) is left at its default: injection changes
none of it.
"""

import os

from agno.agent import Agent
from agno.models.openai import OpenAIChat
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


def weather_agent() -> Agent:
    model = OpenAIChat(id="gpt-4o-mini", base_url=STUB + "/v1", api_key="sk-test")
    return Agent(name="Weather agent", model=model, tools=[get_weather], instructions="be brief")


@app.post("/agent/agno")
def agno_agent(ask: Ask):
    return {"answer": weather_agent().run(ask.prompt).content}

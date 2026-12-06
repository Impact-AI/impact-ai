# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Microsoft's AutoGen (autogen-agentchat on autogen-core), with one tool,
and no tracing of its own.

POST /agent/autogen: the agent calls its model through the OpenAI SDK; the mock provider (testing/mock/server.py)
answers the first call with a call of the tool `get_weather` and the second, the agent's reflection on the tool's
result, with the usual answer, one round of an agent loop. AutoGen makes its runtime, agent and tool spans with the
global
OpenTelemetry tracer, and the app sets no tracer provider: the package registers its own globally for the workload, so
that those spans reach Impact AI.
"""

import os

from autogen_agentchat.agents import AssistantAgent
from autogen_ext.models.openai import OpenAIChatCompletionClient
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


async def get_weather(city: str) -> str:
    """Weather of a city."""
    return f"Sunny in {city}"


@app.post("/agent/autogen")
async def autogen_agent(ask: Ask):
    client = OpenAIChatCompletionClient(model="gpt-4o-mini-2024-07-18", api_key="sk-test", base_url=STUB + "/v1")
    agent = AssistantAgent(
        "weather_agent", model_client=client, tools=[get_weather], system_message="be brief", reflect_on_tool_use=True
    )
    result = await agent.run(task=ask.prompt)
    await client.close()
    return {"answer": result.messages[-1].content}

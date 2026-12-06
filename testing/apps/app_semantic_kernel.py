# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Microsoft's Semantic Kernel, with one tool, and no tracing of its own.

POST /agent/semantic-kernel: the agent calls its model through the OpenAI SDK; the mock provider
(testing/mock/server.py) answers the first call with a call of the tool `get_weather` and the second with the usual
answer, one round of an agent loop. Semantic Kernel makes its agent, model and tool spans with the global OpenTelemetry
tracer, once its model diagnostics are switched on; the app sets no tracer provider and no diagnostics switch: the
package registers its own provider globally for the workload and makes that switch, so that those spans reach
Impact AI.

"""

import os

from fastapi import FastAPI
from openai import AsyncOpenAI
from pydantic import BaseModel
from semantic_kernel.agents import ChatCompletionAgent
from semantic_kernel.connectors.ai.open_ai import OpenAIChatCompletion
from semantic_kernel.functions import kernel_function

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


class WeatherPlugin:
    @kernel_function(name="get_weather", description="Weather of a city.")
    def get_weather(self, city: str) -> str:
        return f"Sunny in {city}"


def weather_agent() -> ChatCompletionAgent:
    client = AsyncOpenAI(base_url=STUB + "/v1", api_key="sk-test")
    service = OpenAIChatCompletion(ai_model_id="gpt-4o-mini", async_client=client)
    return ChatCompletionAgent(
        service=service, name="weather_agent", instructions="be brief", plugins=[WeatherPlugin()]
    )


@app.post("/agent/semantic-kernel")
async def semantic_kernel_agent(ask: Ask):
    return {"answer": (await weather_agent().get_response(messages=ask.prompt)).message.content}

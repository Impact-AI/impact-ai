# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): an agent built with Google's Agent Development Kit, with one tool, and no tracing of its
own.

POST /agent/google-adk: the agent calls Gemini through Google's SDK; the mock provider (testing/mock/server.py) answers
the first call with a call of the tool `get_weather` and the second with the usual answer, one round of an agent loop.
ADK makes its agent, model and tool spans with the global OpenTelemetry tracer, and the app never sets a tracer
provider: the package registers its own globally for the workload, so that those spans reach Impact AI.

POST /agent/google-adk-own: the same agent in an application that sets up a tracer provider of its own, in code, once
the process is running (as ADK's own telemetry setup does): ADK's spans go there and not to Impact AI. With
OWN_TRACER=at-import the application does that before it imports ADK, as an application that configures OpenTelemetry by
hand at start-up does: the package then leaves ADK alone. GET /own-spans lists the names the application's provider
received.
"""

import os
import uuid

from fastapi import FastAPI

OWN: list = []  # the spans of the application's own tracer provider, once it has one


def own_tracer_provider() -> None:
    """The application's own OpenTelemetry setup, by hand: an SDK provider that keeps the names of its spans."""
    from opentelemetry import trace
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor, SpanExporter, SpanExportResult

    class Keep(SpanExporter):
        def export(self, spans):
            OWN.extend(span.name for span in spans)
            return SpanExportResult.SUCCESS

    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(Keep()))
    trace.set_tracer_provider(provider)


if os.environ.get("OWN_TRACER") == "at-import":
    own_tracer_provider()

from google.adk.agents import Agent  # noqa: E402
from google.adk.runners import InMemoryRunner  # noqa: E402
from google.genai import types  # noqa: E402
from pydantic import BaseModel  # noqa: E402

app = FastAPI()
STUB = os.environ["STUB_URL"]
os.environ.setdefault("GOOGLE_GEMINI_BASE_URL", STUB)
os.environ.setdefault("GEMINI_API_KEY", "gemini-stub-key")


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


async def run(prompt: str) -> str:
    agent = Agent(name="weather_agent", model="gemini-2.5-flash", instruction="be brief", tools=[get_weather])
    runner = InMemoryRunner(agent=agent, app_name="weather")
    session = await runner.session_service.create_session(app_name="weather", user_id="u1", session_id=uuid.uuid4().hex)
    message = types.Content(role="user", parts=[types.Part(text=prompt)])
    answer = ""
    async for event in runner.run_async(user_id="u1", session_id=session.id, new_message=message):
        if event.is_final_response() and event.content and event.content.parts:
            answer = "".join(part.text or "" for part in event.content.parts)
    return answer


@app.post("/agent/google-adk")
async def google_adk_agent(ask: Ask):
    return {"answer": await run(ask.prompt)}


@app.post("/agent/google-adk-own")
async def google_adk_own(ask: Ask):
    """The application sets up OpenTelemetry itself, once, in code, then runs the agent."""
    own_tracer_provider()
    return {"answer": await run(ask.prompt)}


@app.get("/own-spans")
def own_spans():
    return {"names": OWN}

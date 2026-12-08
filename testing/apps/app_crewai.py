# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): a crew built with CrewAI, with one agent and one tool, and no tracing of its own.

POST /agent/crewai: the agent calls its model through the OpenAI SDK; the mock provider (testing/mock/server.py) answers
the first call with a call of the tool `get_weather` and the second with the usual answer, one round of an agent loop.
The app imports CrewAI when it starts, as an application does, so that the overhead measurement counts the
instrumentation's start in the start time. CrewAI's own usage telemetry is left at its default: injection changes
none of it.

On SIGUSR2 the process collects its garbage and gives the memory its allocator holds free back (glibc's malloc_trim), so
that the overhead measurement reads what each side needs (python/tests/overhead, harness.settle): each request builds a
crew in a thread of its own, and the memory freed in each thread's arena is kept. Over 300 calls the process grew by
23 to 78 MiB without the kit and by 27 to 44 with it; after two collections and trims the two sides read 219 to 224
and 228 to 232 MiB.
"""

import ctypes
import gc
import os
import signal
import tempfile

# CrewAI writes under the user's home when it is imported (its data folder and its token store, in ~/.local); a pod
# that runs as a user with no home of its own has HOME=/, where it cannot. An image with a home user gives it one, and
# so does this fixture when the home it has cannot be written: nothing else of CrewAI changes.
if not os.access(os.path.expanduser("~"), os.W_OK):
    os.environ["HOME"] = tempfile.mkdtemp(prefix="crewai-home-")

from crewai import LLM, Agent, Crew, Task  # noqa: E402
from crewai.tools import tool
from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()
STUB = os.environ["STUB_URL"]


def settle(_signal, _frame) -> None:
    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (
        OSError,
        AttributeError,
    ):  # no glibc (musl): its allocator gives memory back by itself
        pass


signal.signal(signal.SIGUSR2, settle)


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/otel/global-tracer-provider")
def global_tracer_provider():
    """The process's global tracer provider (the package never sets it for a library that is given its provider),
    and the GenAI log-event switch the package leaves as the application had it."""
    emit_event = os.environ.get("OTEL_INSTRUMENTATION_GENAI_EMIT_EVENT")
    try:
        from opentelemetry import trace
    except ImportError:
        return {"provider": None, "genaiEmitEvent": emit_event}
    return {
        "provider": type(trace.get_tracer_provider()).__name__,
        "genaiEmitEvent": emit_event,
    }


@tool("get_weather")
def get_weather(city: str) -> str:
    """Weather of a city."""
    return f"Sunny in {city}"


def weather_crew(prompt: str) -> Crew:
    llm = LLM(
        model="openai/gpt-4o-mini",
        base_url=STUB + "/v1",
        api_key="sk-test",
        stream=False,
    )
    agent = Agent(
        role="Weather agent",
        goal="Answer questions about the weather",
        backstory="Brief.",
        tools=[get_weather],
        llm=llm,
        allow_delegation=False,
    )
    task = Task(description=prompt, expected_output="One sentence", agent=agent)
    return Crew(agents=[agent], tasks=[task])


@app.post("/agent/crewai")
def crewai_agent(ask: Ask):
    return {"answer": str(weather_crew(ask.prompt).kickoff().raw)}

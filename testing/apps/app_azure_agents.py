# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): a FastAPI app that runs an agent of the Azure AI Agents service with Azure's SDK
(`AgentsClient`), with azure-core's OpenTelemetry plugin installed, and has no tracing of its own.

POST /agent/azure-ai-agents: the app creates an agent, a thread and a message and runs the agent on the thread, the
service's own loop (the model runs on its side). The mock (testing/mock/server.py) answers the service's routes, and a
run is complete at once with its usage. Azure's SDK makes its spans with the global OpenTelemetry tracer once
`settings.tracing_implementation` says `opentelemetry` and its instrumentor is on; the app does neither and sets no
tracer
provider: the package makes both calls and registers its own provider globally for the workload, so that those spans
reach Impact AI.
"""

import os

from azure.ai.agents import AgentsClient
from azure.core.credentials import AccessToken, AzureKeyCredential
from azure.core.pipeline.policies import AzureKeyCredentialPolicy
from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()
STUB = os.environ["STUB_URL"]


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


class Credential:
    """A token credential that needs no sign-in: the service is the mock, and the client takes its key policy below."""

    def get_token(self, *scopes, **kwargs):
        return AccessToken("stub", 4102444800)

    def close(self):
        return None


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


@app.post("/agent/azure-ai-agents")
def azure_ai_agents(ask: Ask):
    client = AgentsClient(
        endpoint=STUB,
        credential=Credential(),
        authentication_policy=AzureKeyCredentialPolicy(AzureKeyCredential("azure-stub-key"), "api-key"),
    )
    with client:
        agent = client.create_agent(model="gpt-4o-mini", name="weather_agent", instructions="be brief")
        thread = client.threads.create()
        client.messages.create(thread_id=thread.id, role="user", content=ask.prompt)
        run = client.runs.create_and_process(thread_id=thread.id, agent_id=agent.id)
        answer = [message for message in client.messages.list(thread_id=thread.id)][0].content[0].text.value
    return {"answer": answer if run.status == "completed" else run.status}

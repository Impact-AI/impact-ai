# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): a FastAPI app that calls a model through the OpenAI client of Azure AI Foundry's project
client (`AIProjectClient.get_openai_client()`), with azure-core's OpenTelemetry plugin installed, and has no tracing of
its own.

POST /chat/azure-ai-projects: one Responses call. The mock provider (testing/mock/server.py) answers it on the route of
the project's OpenAI endpoint. Azure's project client makes its spans with the global OpenTelemetry tracer once its
instrumentor is on and the experimental tracing switch says so; the app does neither and sets no tracer provider: the
package does both and registers its own provider globally for the workload, so that those spans reach Impact AI.
"""

import os

from azure.ai.projects import AIProjectClient
from azure.core.credentials import AccessToken
from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI()
STUB = os.environ["STUB_URL"]


class Ask(BaseModel):
    prompt: str = "What is the weather in Paris?"


class Credential:
    """A token credential that needs no sign-in: the service is the mock."""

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


@app.post("/chat/azure-ai-projects")
def azure_ai_projects_chat(ask: Ask):
    with AIProjectClient(endpoint=STUB, credential=Credential()) as project:
        openai = project.get_openai_client(base_url=STUB + "/v1", api_key="azure-stub-key")
        reply = openai.responses.create(model="gpt-4o-mini", input=ask.prompt)
        return {"answer": reply.output_text}

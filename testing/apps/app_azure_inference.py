# SPDX-License-Identifier: Apache-2.0

"""Fixture workload (ASGI): a FastAPI app that calls a model through Azure AI Inference's `ChatCompletionsClient`, with
azure-core's OpenTelemetry plugin installed, and has no tracing of its own.

POST /chat/azure-ai-inference: one chat completion. The mock provider (testing/mock/server.py) answers it on the route
of an OpenAI-compatible endpoint, which Azure AI Inference calls with its own client and pipeline. Azure's SDK makes its
spans with the global OpenTelemetry tracer once `settings.tracing_implementation` says `opentelemetry` and its
instrumentor is on; the app does neither and sets no tracer provider: the package makes both calls and registers its own
provider globally for the workload, so that those spans reach Impact AI.
"""

import os

from azure.ai.inference import ChatCompletionsClient
from azure.ai.inference.models import UserMessage
from azure.core.credentials import AzureKeyCredential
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


@app.post("/chat/azure-ai-inference")
def azure_ai_inference_chat(ask: Ask):
    client = ChatCompletionsClient(endpoint=STUB + "/v1", credential=AzureKeyCredential("azure-stub-key"))
    with client:
        reply = client.complete(messages=[UserMessage(ask.prompt)], model="gpt-4o-mini")
    return {"answer": reply.choices[0].message.content}

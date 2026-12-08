# SPDX-License-Identifier: Apache-2.0

"""Instrumentors of the kit's own, for the libraries whose OpenTelemetry support is a call the application makes.

An upstream package (OpenTelemetry's GenAI packages, OpenLLMetry's, OpenInference's) instruments most libraries. A few
libraries trace themselves and ask the application for one documented step: Pydantic AI's `Agent.instrument_all()`, the
opt-in of Azure's SDKs, Microsoft Agent Framework's `enable_instrumentation()`. The package makes that one call, once,
when the application imports the library, with the kit's tracer provider, and changes nothing else. Each class here has
the interface of an upstream instrumentor (`instrument(tracer_provider=..., **options)`), so that the runtime applies it
the same way, behind the same private tracer provider, the same post-import hook and the same version range of the
qualification.

An application that made its own choice keeps it: a call that finds the library's telemetry already switched on, or
explicitly off, does nothing. A failure never reaches the application (runtime.Hooks catches it).

CrewAI has neither an upstream package the kit ships nor tracing of its own: the kit traces its steps itself, in
crewai_steps.py, which the registry below names too.

A library that makes its spans with the global OpenTelemetry tracer (Google ADK, Microsoft Agent Framework, Semantic
Kernel, AutoGen, Azure's AI packages, MCP's SDK from 2.0) takes no provider at all. Its instrumentor sets `GLOBAL`:
runtime.Hooks then registers the package's provider globally for the workload, behind a stand-in that gives way to a
provider the application sets itself (global_provider.py), or leaves the library alone where the application already has
one. What the instrumentor does beyond that is the library's own switch, where it has one.

Standard library only at import; each library is imported when its instrumentor runs, which is when the application has
imported it.
"""

from __future__ import annotations

import os
from collections.abc import Mapping

from impact_instrumentation import defaults

# (name, module, class, ((distribution, range), ...), ()): the entries of the registry the build generates from the
# entry points of the upstream instrumentations, for the libraries the kit instruments itself.
REGISTRY = (
    ("pydantic_ai", __name__, "PydanticAIInstrumentor", (("pydantic-ai-slim", ">=2"),), ()),
    ("google_adk", __name__, "GoogleADKInstrumentor", (("google-adk", ">=1.16"),), ()),
    ("mcp", __name__, "MCPInstrumentor", (("mcp", ">=2"),), ()),
    ("agent_framework", __name__, "AgentFrameworkInstrumentor", (("agent-framework-core", ">=1.26"),), ()),
    (
        "azure_ai_inference",
        __name__,
        "AzureAIInferenceInstrumentor",
        (("azure-ai-inference", ">=1.0.0b9"), ("azure-core-tracing-opentelemetry", "")),
        (),
    ),
    (
        "azure_ai_agents",
        __name__,
        "AzureAIAgentsInstrumentor",
        (("azure-ai-agents", ">=1.1.0"), ("azure-core-tracing-opentelemetry", "")),
        (),
    ),
    (
        "azure_ai_projects",
        __name__,
        "AzureAIProjectsInstrumentor",
        (("azure-ai-projects", ">=2"), ("azure-core-tracing-opentelemetry", "")),
        (),
    ),
    ("autogen", __name__, "AutoGenInstrumentor", (("autogen-core", ">=0.6.2"),), ()),
    ("semantic_kernel", __name__, "SemanticKernelInstrumentor", (("semantic-kernel", ">=1.47"),), ()),
    # CrewAI's crew, agent and tool steps, which the kit traces itself (crewai_steps.py). From 1.15.21: the releases
    # before it pin an OpenTelemetry (1.34 to 1.42) whose OTLP exporter imports a name the payload's newer API no longer
    # has, so the application does not start (the matrix measured 1.10.1, 1.14.7 and 1.15.0 failing and 1.15.21,
    # 1.15.29 and 1.15.45 passing).
    ("crewai", "impact_instrumentation.crewai_steps", "CrewAIInstrumentor", (("crewai", ">=1.15.21"),), ()),
)


def content_on_span(environ: Mapping[str, str] | None = None) -> bool:
    """Whether the workload's content setting keeps prompts and replies on the span (the kit's default). A library
    with a
    switch of its own gets it set from this when the package starts, never one value for the pod."""
    mode = ((environ if environ is not None else os.environ).get(defaults.CONTENT_MODE) or "").strip().lower()
    return mode not in defaults.NO_CONTENT_ON_SPAN


class PydanticAIInstrumentor:
    """Pydantic AI traces its agents, model requests and tools with OpenTelemetry once `Agent.instrument_all()` is
    called, or `instrument=` is passed to an agent. The package makes that call with its own tracer provider, unless the
    application already chose (a default of its own, or Logfire's)."""

    def instrument(self, *, tracer_provider=None, **_options) -> None:
        from pydantic_ai import Agent
        from pydantic_ai.models.instrumented import InstrumentationSettings

        if Agent._instrument_default is not False:  # noqa: SLF001 - the application's own default, on or off, stays
            return
        Agent.instrument_all(
            InstrumentationSettings(tracer_provider=tracer_provider, include_content=content_on_span())
        )


class GlobalTracer:
    """A library that makes its spans with the global tracer and has no switch to turn: registering the provider
    globally (runtime.Hooks, for `GLOBAL`) is all there is to do."""

    GLOBAL = True

    def instrument(self, **_options) -> None:
        return None


class GoogleADKInstrumentor(GlobalTracer):
    """Google's Agent Development Kit makes its agent, model and tool spans with the global tracer
    (`gcp.vertex.agent`), content included unless ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS says otherwise. The package keeps
    that switch where the workload's content setting asks for no content on the span, and never over the
    application's."""

    def instrument(self, **_options) -> None:
        if not content_on_span() and "ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS" not in os.environ:
            os.environ["ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS"] = "false"


class MCPInstrumentor(GlobalTracer):
    """MCP's Python SDK from 2.0 makes a span for each request and tool call, client and server, with the global tracer,
    and carries the trace context in the request's `_meta`."""


_TRUE = {"1", "true", "yes", "on"}


class AgentFrameworkInstrumentor(GlobalTracer):
    """Microsoft Agent Framework makes its agent, model and tool spans with the global tracer once its instrumentation
    is
    enabled (a default of the newest releases, `enable_instrumentation()` in the others), and records message content
    only with `enable_sensitive_data`. The package makes the library's own call where its telemetry is off by default
    and
    the application did not choose, and sets the content switch from the workload's content setting. An application that
    turned the telemetry off (`ENABLE_INSTRUMENTATION=false`, `disable_instrumentation()`) or set the content switch
    (`ENABLE_SENSITIVE_DATA`) keeps its choice."""

    def instrument(self, **_options) -> None:
        from agent_framework import observability

        settings = observability.OBSERVABILITY_SETTINGS
        if getattr(settings, "_user_disabled", False):
            return
        if "ENABLE_INSTRUMENTATION" not in os.environ and not settings.enable_instrumentation:
            observability.enable_instrumentation()
        if (
            settings.enable_instrumentation
            and "ENABLE_SENSITIVE_DATA" not in os.environ
            and content_on_span()
            and not settings.enable_sensitive_data
        ):
            settings.enable_sensitive_data = True


class SemanticKernelInstrumentor(GlobalTracer):
    """Semantic Kernel makes its agent, model and tool spans with the global tracer once its experimental model
    diagnostics are on, and records prompts and replies only with the sensitive switch. Both are read from the
    environment (SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS and ..._SENSITIVE) when the library's modules
    are imported, three times over, so the package sets the two where the application did not (the sensitive one from
    the
    workload's content setting) and puts the values into the settings the library has already read. An application that
    set either switch, on or off, keeps its choice."""

    ENABLE = "SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS"
    SENSITIVE = ENABLE + "_SENSITIVE"
    # The modules that read the switches into a settings object of their own (MODEL_DIAGNOSTICS_SETTINGS).
    MODULES = (
        "semantic_kernel.utils.telemetry.model_diagnostics.decorators",
        "semantic_kernel.utils.telemetry.model_diagnostics.function_tracer",
        "semantic_kernel.utils.telemetry.agent_diagnostics.decorators",
    )

    def instrument(self, **_options) -> None:
        import sys

        environ = os.environ
        if self.ENABLE in environ and environ[self.ENABLE].strip().lower() not in _TRUE:
            return  # the application switched the diagnostics off
        environ.setdefault(self.ENABLE, "true")
        if content_on_span():
            environ.setdefault(self.SENSITIVE, "true")
        for name in self.MODULES:
            settings = getattr(sys.modules.get(name), "MODEL_DIAGNOSTICS_SETTINGS", None)
            if settings is not None:
                settings.enable_otel_diagnostics = environ[self.ENABLE].strip().lower() in _TRUE
                settings.enable_otel_diagnostics_sensitive = environ.get(self.SENSITIVE, "").strip().lower() in _TRUE


class AutoGenInstrumentor(GlobalTracer):
    """AutoGen (autogen-core, with autogen-agentchat on it) makes its runtime, agent and tool spans with the global
    tracer, unless AUTOGEN_DISABLE_RUNTIME_TRACING says otherwise, and takes the runtime's provider from the global
    one when the application passes none."""


class _Azure(GlobalTracer):
    """The common step of Azure's SDKs: their spans are made by azure-core's tracing, which an application turns on with
    `settings.tracing_implementation = "opentelemetry"` (or AZURE_SDK_TRACING_IMPLEMENTATION) and which needs the
    package
    azure-core-tracing-opentelemetry in the workload's own environment (its code is part of the `azure.core` package,
    which the payload cannot add to; frameworks.NEEDS says so, and the registry arms these only where it is installed).
    The package makes the setting where the application made none."""

    @staticmethod
    def tracing() -> None:
        from azure.core.settings import settings

        if "AZURE_SDK_TRACING_IMPLEMENTATION" not in os.environ and settings.tracing_implementation() is None:
            settings.tracing_implementation = "opentelemetry"

    @staticmethod
    def content() -> bool | None:
        """The content setting of Azure's own switch, None where the application set it (the SDK then reads it)."""
        if "AZURE_TRACING_GEN_AI_CONTENT_RECORDING_ENABLED" in os.environ:
            return None
        return content_on_span()


class AzureAIInferenceInstrumentor(_Azure):
    """Azure AI Inference's own instrumentor, `AIInferenceInstrumentor().instrument()`, with azure-core's OpenTelemetry
    tracing on: a span per chat call, its content as span events."""

    def instrument(self, **_options) -> None:
        from azure.ai.inference.tracing import AIInferenceInstrumentor

        self.tracing()
        AIInferenceInstrumentor().instrument(enable_content_recording=self.content())


class AzureAIAgentsInstrumentor(_Azure):
    """Azure AI Agents' own instrumentor, `AIAgentsInstrumentor().instrument()`, with azure-core's OpenTelemetry tracing
    on: a span for each operation on an agent, a thread, a message and a run, with the run's model and usage."""

    def instrument(self, **_options) -> None:
        from azure.ai.agents.telemetry import AIAgentsInstrumentor

        self.tracing()
        AIAgentsInstrumentor().instrument(enable_content_recording=self.content())


class AzureAIProjectsInstrumentor(_Azure):
    """Azure AI Foundry's project client has its own instrumentor, `AIProjectInstrumentor().instrument()`, which traces
    the client's operations and the Responses calls of the OpenAI client it hands out. The library gates it behind an
    experimental switch, AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING=true, which the package sets in the process where the
    application did not decide (an application that set it to anything else keeps its choice), and its content recording
    follows OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT, which the package leaves as the kit's own default."""

    def instrument(self, **_options) -> None:
        from azure.ai.projects.telemetry import AIProjectInstrumentor

        self.tracing()
        os.environ.setdefault("AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING", "true")
        AIProjectInstrumentor().instrument(enable_content_recording=content_on_span())

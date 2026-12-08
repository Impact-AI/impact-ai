# SPDX-License-Identifier: Apache-2.0

"""The kit's own instrumentors: the one documented call a library asks of the application, made once, with the kit's
tracer provider, and never over a choice the application made."""

from __future__ import annotations

import importlib
import os
import sys
import types

import pytest

from impact_instrumentation import instrumentors


def fake_pydantic_ai(monkeypatch, default):
    calls = []

    class Settings:
        def __init__(self, **options):
            self.options = options

    class Agent:
        _instrument_default = default

        @classmethod
        def instrument_all(cls, instrument=True):
            calls.append(instrument)
            cls._instrument_default = instrument

    package = types.ModuleType("pydantic_ai")
    package.Agent = Agent
    models = types.ModuleType("pydantic_ai.models")
    instrumented = types.ModuleType("pydantic_ai.models.instrumented")
    instrumented.InstrumentationSettings = Settings
    monkeypatch.setitem(sys.modules, "pydantic_ai", package)
    monkeypatch.setitem(sys.modules, "pydantic_ai.models", models)
    monkeypatch.setitem(sys.modules, "pydantic_ai.models.instrumented", instrumented)
    return calls


def test_pydantic_ai_is_instrumented_once_with_the_kits_provider(monkeypatch):
    monkeypatch.delenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", raising=False)
    calls = fake_pydantic_ai(monkeypatch, False)
    instrumentors.PydanticAIInstrumentor().instrument(tracer_provider="provider")
    assert len(calls) == 1
    assert calls[0].options == {"tracer_provider": "provider", "include_content": True}


@pytest.mark.parametrize("default", [True, object()])
def test_an_application_default_of_its_own_stays(monkeypatch, default):
    calls = fake_pydantic_ai(monkeypatch, default)
    instrumentors.PydanticAIInstrumentor().instrument(tracer_provider="provider")
    assert calls == []


@pytest.mark.parametrize(("mode", "content"), [("SPAN_ONLY", True), ("NO_CONTENT", False), ("event_only", False)])
def test_the_content_setting_decides_pydantic_ai_s_include_content(monkeypatch, mode, content):
    monkeypatch.setenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", mode)
    calls = fake_pydantic_ai(monkeypatch, False)
    instrumentors.PydanticAIInstrumentor().instrument(tracer_provider="provider")
    assert calls[0].options["include_content"] is content


# --- the libraries that make their spans with the global tracer (instrumentors.GlobalTracer)


@pytest.mark.parametrize(
    "instrumentor",
    [
        instrumentors.GoogleADKInstrumentor,
        instrumentors.MCPInstrumentor,
        instrumentors.AgentFrameworkInstrumentor,
        instrumentors.SemanticKernelInstrumentor,
        instrumentors.AutoGenInstrumentor,
        instrumentors.AzureAIInferenceInstrumentor,
        instrumentors.AzureAIAgentsInstrumentor,
        instrumentors.AzureAIProjectsInstrumentor,
    ],
)
def test_each_of_them_asks_the_runtime_for_the_global_provider(instrumentor):
    assert instrumentor.GLOBAL is True


def test_the_registry_names_each_of_them_once_with_a_class_that_exists():
    for name, module, cls, _required, _any in instrumentors.REGISTRY:
        assert getattr(importlib.import_module(module), cls), name
    assert len({entry[0] for entry in instrumentors.REGISTRY}) == len(instrumentors.REGISTRY)


@pytest.mark.parametrize(("mode", "set_to"), [("SPAN_ONLY", None), ("NO_CONTENT", "false")])
def test_adk_records_content_unless_the_workload_asks_for_none(monkeypatch, mode, set_to):
    monkeypatch.setenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", mode)
    monkeypatch.delenv("ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS", raising=False)
    instrumentors.GoogleADKInstrumentor().instrument()
    assert os.environ.get("ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS") == set_to


def test_adk_content_switch_of_the_application_stays(monkeypatch):
    monkeypatch.setenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "NO_CONTENT")
    monkeypatch.setenv("ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS", "true")
    instrumentors.GoogleADKInstrumentor().instrument()
    assert os.environ["ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS"] == "true"


def fake_agent_framework(monkeypatch, *, enabled, disabled_by_app=False, sensitive=False):
    calls = []

    class Settings:
        _user_disabled = disabled_by_app
        enable_instrumentation = enabled
        enable_sensitive_data = sensitive

    observability = types.ModuleType("agent_framework.observability")
    observability.OBSERVABILITY_SETTINGS = Settings()

    def enable_instrumentation():
        calls.append("enable_instrumentation")
        Settings.enable_instrumentation = True
        observability.OBSERVABILITY_SETTINGS.enable_instrumentation = True

    observability.enable_instrumentation = enable_instrumentation
    package = types.ModuleType("agent_framework")
    package.observability = observability
    monkeypatch.setitem(sys.modules, "agent_framework", package)
    monkeypatch.setitem(sys.modules, "agent_framework.observability", observability)
    return observability.OBSERVABILITY_SETTINGS, calls


def test_agent_framework_content_follows_the_content_setting_where_its_telemetry_is_on(monkeypatch):
    for name in ("ENABLE_INSTRUMENTATION", "ENABLE_SENSITIVE_DATA"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", raising=False)
    settings, calls = fake_agent_framework(monkeypatch, enabled=True)
    instrumentors.AgentFrameworkInstrumentor().instrument()
    assert calls == []  # on by default in this release: nothing to call
    assert settings.enable_sensitive_data is True


def test_agent_framework_telemetry_that_is_off_by_default_is_enabled_with_the_librarys_own_call(monkeypatch):
    for name in ("ENABLE_INSTRUMENTATION", "ENABLE_SENSITIVE_DATA"):
        monkeypatch.delenv(name, raising=False)
    settings, calls = fake_agent_framework(monkeypatch, enabled=False)
    instrumentors.AgentFrameworkInstrumentor().instrument()
    assert calls == ["enable_instrumentation"]
    assert settings.enable_sensitive_data is True


@pytest.mark.parametrize("how", ["disabled in code", "disabled in the environment"])
def test_agent_framework_telemetry_the_application_turned_off_stays_off(monkeypatch, how):
    monkeypatch.delenv("ENABLE_SENSITIVE_DATA", raising=False)
    if how == "disabled in the environment":
        monkeypatch.setenv("ENABLE_INSTRUMENTATION", "false")
    else:
        monkeypatch.delenv("ENABLE_INSTRUMENTATION", raising=False)
    settings, calls = fake_agent_framework(monkeypatch, enabled=False, disabled_by_app=how == "disabled in code")
    instrumentors.AgentFrameworkInstrumentor().instrument()
    assert calls == []
    assert settings.enable_sensitive_data is False


def test_agent_framework_content_switch_of_the_application_stays(monkeypatch):
    monkeypatch.setenv("ENABLE_SENSITIVE_DATA", "false")
    monkeypatch.delenv("ENABLE_INSTRUMENTATION", raising=False)
    settings, _ = fake_agent_framework(monkeypatch, enabled=True)
    instrumentors.AgentFrameworkInstrumentor().instrument()
    assert settings.enable_sensitive_data is False


def fake_semantic_kernel(monkeypatch):
    settings = []
    for name in instrumentors.SemanticKernelInstrumentor.MODULES:
        module = types.ModuleType(name)
        module.MODEL_DIAGNOSTICS_SETTINGS = types.SimpleNamespace(
            enable_otel_diagnostics=False, enable_otel_diagnostics_sensitive=False
        )
        monkeypatch.setitem(sys.modules, name, module)
        settings.append(module.MODEL_DIAGNOSTICS_SETTINGS)
    return settings


def test_semantic_kernel_diagnostics_are_switched_on_in_the_environment_and_in_the_settings_already_read(monkeypatch):
    for name in (instrumentors.SemanticKernelInstrumentor.ENABLE, instrumentors.SemanticKernelInstrumentor.SENSITIVE):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", raising=False)
    settings = fake_semantic_kernel(monkeypatch)
    instrumentors.SemanticKernelInstrumentor().instrument()
    assert os.environ[instrumentors.SemanticKernelInstrumentor.ENABLE] == "true"  # for the modules not imported yet
    assert os.environ[instrumentors.SemanticKernelInstrumentor.SENSITIVE] == "true"
    assert all(s.enable_otel_diagnostics and s.enable_otel_diagnostics_sensitive for s in settings)
    monkeypatch.delenv(instrumentors.SemanticKernelInstrumentor.ENABLE)
    monkeypatch.delenv(instrumentors.SemanticKernelInstrumentor.SENSITIVE)


def test_semantic_kernel_content_follows_the_content_setting(monkeypatch):
    monkeypatch.delenv(instrumentors.SemanticKernelInstrumentor.ENABLE, raising=False)
    monkeypatch.delenv(instrumentors.SemanticKernelInstrumentor.SENSITIVE, raising=False)
    monkeypatch.setenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "NO_CONTENT")
    settings = fake_semantic_kernel(monkeypatch)
    instrumentors.SemanticKernelInstrumentor().instrument()
    assert all(s.enable_otel_diagnostics and not s.enable_otel_diagnostics_sensitive for s in settings)
    assert instrumentors.SemanticKernelInstrumentor.SENSITIVE not in os.environ
    monkeypatch.delenv(instrumentors.SemanticKernelInstrumentor.ENABLE)


def test_semantic_kernel_diagnostics_the_application_turned_off_stay_off(monkeypatch):
    monkeypatch.setenv(instrumentors.SemanticKernelInstrumentor.ENABLE, "false")
    settings = fake_semantic_kernel(monkeypatch)
    instrumentors.SemanticKernelInstrumentor().instrument()
    assert not any(s.enable_otel_diagnostics for s in settings)


def fake_azure(monkeypatch, *, implementation=None):
    """azure-core's settings, an Azure instrumentor that records how it was called."""
    calls = []

    class Setting:
        def __init__(self, value):
            self.value = value

        def __call__(self):
            return self.value

    class Settings:
        tracing_implementation_value = implementation

        @property
        def tracing_implementation(self):
            return Setting(self.tracing_implementation_value)

        @tracing_implementation.setter
        def tracing_implementation(self, value):
            self.tracing_implementation_value = value

    settings = Settings()
    azure_settings = types.ModuleType("azure.core.settings")
    azure_settings.settings = settings
    monkeypatch.setitem(sys.modules, "azure.core.settings", azure_settings)

    def instrumentor(module, name):
        class Instrumentor:
            def instrument(self, **options):
                calls.append((name, options))

        package = types.ModuleType(module)
        setattr(package, f"{name}", Instrumentor)
        monkeypatch.setitem(sys.modules, module, package)

    instrumentor("azure.ai.inference.tracing", "AIInferenceInstrumentor")
    instrumentor("azure.ai.agents.telemetry", "AIAgentsInstrumentor")
    instrumentor("azure.ai.projects.telemetry", "AIProjectInstrumentor")
    return settings, calls


@pytest.mark.parametrize(
    ("instrumentor", "name"),
    [
        (instrumentors.AzureAIInferenceInstrumentor, "AIInferenceInstrumentor"),
        (instrumentors.AzureAIAgentsInstrumentor, "AIAgentsInstrumentor"),
        (instrumentors.AzureAIProjectsInstrumentor, "AIProjectInstrumentor"),
    ],
)
def test_azure_sdks_get_azure_cores_opentelemetry_tracing_and_their_own_instrumentor(monkeypatch, instrumentor, name):
    for variable in ("AZURE_SDK_TRACING_IMPLEMENTATION", "AZURE_TRACING_GEN_AI_CONTENT_RECORDING_ENABLED"):
        monkeypatch.delenv(variable, raising=False)
    monkeypatch.delenv("AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING", raising=False)
    monkeypatch.delenv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", raising=False)
    settings, calls = fake_azure(monkeypatch)
    instrumentor().instrument(tracer_provider="provider")
    assert settings.tracing_implementation_value == "opentelemetry"
    assert calls == [(name, {"enable_content_recording": True})]
    monkeypatch.delenv("AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING", raising=False)


def test_azure_content_recording_the_application_set_stays(monkeypatch):
    monkeypatch.setenv("AZURE_TRACING_GEN_AI_CONTENT_RECORDING_ENABLED", "false")
    _, calls = fake_azure(monkeypatch)
    instrumentors.AzureAIInferenceInstrumentor().instrument()
    assert calls == [("AIInferenceInstrumentor", {"enable_content_recording": None})]  # the SDK reads its own variable


def test_an_azure_tracing_choice_the_application_made_stays(monkeypatch):
    monkeypatch.setenv("AZURE_SDK_TRACING_IMPLEMENTATION", "opentelemetry")
    settings, calls = fake_azure(monkeypatch)
    instrumentors.AzureAIAgentsInstrumentor().instrument()
    assert settings.tracing_implementation_value is None  # the SDK reads the variable itself
    assert len(calls) == 1


def test_the_projects_experimental_switch_the_application_set_stays(monkeypatch):
    monkeypatch.setenv("AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING", "false")
    fake_azure(monkeypatch)
    instrumentors.AzureAIProjectsInstrumentor().instrument()
    assert os.environ["AZURE_EXPERIMENTAL_ENABLE_GENAI_TRACING"] == "false"

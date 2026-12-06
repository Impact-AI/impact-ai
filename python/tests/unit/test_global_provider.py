# SPDX-License-Identifier: Apache-2.0

"""The global tracer provider, for the libraries that make their spans with the global tracer, and only while the
application has none: Google ADK, Microsoft Agent Framework, MCP's SDK from 2.0 and the others take no provider, so the
package registers its own globally for a workload that has one of them, behind a stand-in that gives way to a provider
the application sets itself, in code, after the process started."""

from __future__ import annotations

import sys
import types

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from impact_instrumentation import global_provider, runtime


@pytest.fixture(autouse=True)
def default_global_provider():
    """OpenTelemetry's own default before and after: no provider set, the set-once unused."""
    before = trace._TRACER_PROVIDER, trace._TRACER_PROVIDER_SET_ONCE._done, trace._set_tracer_provider
    trace._TRACER_PROVIDER, trace._TRACER_PROVIDER_SET_ONCE._done = None, False
    yield
    trace._TRACER_PROVIDER, trace._TRACER_PROVIDER_SET_ONCE._done, trace._set_tracer_provider = before


def recording():
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider, exporter


def names(exporter) -> list[str]:
    return [span.name for span in exporter.get_finished_spans()]


def test_a_workload_with_no_tracer_gets_the_package_s_provider_as_the_global_one():
    ours, exporter = recording()
    assert global_provider.register(ours, lambda: None) is not None
    assert isinstance(trace.get_tracer_provider(), global_provider.GlobalProvider)
    with trace.get_tracer("library").start_as_current_span("model call"):
        pass
    assert names(exporter) == ["model call"]


def test_a_tracer_the_library_took_before_the_provider_was_registered_reaches_it_too():
    # Libraries take their tracer once, at import, which is before the package's hook has run.
    early = trace.get_tracer("library")
    ours, exporter = recording()
    global_provider.register(ours, lambda: None)
    with early.start_as_current_span("model call"):
        pass
    assert names(exporter) == ["model call"]


def test_the_application_s_own_provider_set_later_replaces_it_and_receives_the_spans():
    ours, ours_exporter = recording()
    told = []
    global_provider.register(ours, lambda: told.append("owned"))
    tracer = trace.get_tracer("library")  # taken while the package's provider is the global one
    with tracer.start_as_current_span("before"):
        pass
    theirs, theirs_exporter = recording()
    trace.set_tracer_provider(theirs)  # no "Overriding of current TracerProvider is not allowed"
    assert trace.get_tracer_provider() is theirs
    with tracer.start_as_current_span("after"):
        pass
    assert names(ours_exporter) == ["before"]
    assert names(theirs_exporter) == ["after"]
    assert told == ["owned"]  # said once, when a span found the application's provider in place
    with tracer.start_as_current_span("again"):
        pass
    assert told == ["owned"]


def test_the_application_setting_its_provider_is_known_before_any_span_goes_through_the_stand_in():
    # A library that took its tracer before the stand-in existed holds OpenTelemetry's proxy, which resolves to the
    # application's provider directly: only the call that sets it tells the package.
    early = trace.get_tracer("library")
    told = []
    global_provider.register(recording()[0], lambda: told.append("owned"))
    theirs, exporter = recording()
    trace.set_tracer_provider(theirs)
    assert told == ["owned"]
    with early.start_as_current_span("model call"):
        pass
    assert names(exporter) == ["model call"]


def test_the_watch_on_the_setting_call_is_made_once():
    global_provider.register(recording()[0], lambda: None)
    watching = trace._set_tracer_provider
    global_provider.register(recording()[0], lambda: None)
    assert trace._set_tracer_provider is watching


def test_the_application_s_own_provider_set_before_the_library_is_left_alone():
    theirs, theirs_exporter = recording()
    trace.set_tracer_provider(theirs)
    ours, ours_exporter = recording()
    assert global_provider.register(ours, lambda: None) is None
    assert global_provider.application_owns()
    assert trace.get_tracer_provider() is theirs
    with trace.get_tracer("library").start_as_current_span("model call"):
        pass
    assert names(theirs_exporter) == ["model call"]
    assert names(ours_exporter) == []


def test_an_sdk_configured_by_hand_is_the_application_s_own():
    # OpenTelemetry's SDK set up in code, the way an application does it, before the library is imported.
    configured, exporter = recording()
    trace.set_tracer_provider(configured)
    assert global_provider.register(TracerProvider(), lambda: None) is None
    with trace.get_tracer("library").start_as_current_span("model call"):
        pass
    assert names(exporter) == ["model call"]


def test_registering_twice_is_one_registration():
    ours, _ = recording()
    first = global_provider.register(ours, lambda: None)
    assert global_provider.register(ours, lambda: None) is first


def test_a_failing_report_never_reaches_the_span():
    ours, _ = recording()

    def broken():
        raise RuntimeError("no report")

    global_provider.register(ours, broken)
    tracer = trace.get_tracer("library")
    theirs, exporter = recording()
    trace.set_tracer_provider(theirs)
    with tracer.start_as_current_span("after"):
        pass
    assert names(exporter) == ["after"]


# --- runtime.Hooks: a library whose instrumentor says it uses the global tracer ---------------------------------------


@pytest.fixture
def library(monkeypatch):
    """A module with an instrumentor of a library that makes its spans with the global tracer, and one that does not."""
    calls = []

    class Global:
        GLOBAL = True

        def instrument(self, **options):
            calls.append(("global", options["tracer_provider"]))

    class Explicit:
        def instrument(self, **options):
            calls.append(("explicit", options["tracer_provider"]))

    module = types.ModuleType("fake_global_instrumentors")
    module.Global, module.Explicit = Global, Explicit
    monkeypatch.setitem(sys.modules, "fake_global_instrumentors", module)
    return calls


def hooks_with(monkeypatch, reports):
    ours, exporter = recording()
    hooks = runtime.Hooks({}, lambda exc: None, lambda armed, skipped: reports.append((armed, skipped)))
    monkeypatch.setattr(hooks, "_provider", lambda: ours)
    return hooks, ours, exporter


def spec(name: str, cls: str):
    return runtime.Spec(name, "fake_global_instrumentors", cls, (), (), ())


def test_only_a_library_that_asks_for_it_registers_the_provider_globally(monkeypatch, library):
    hooks, ours, _ = hooks_with(monkeypatch, [])
    hooks.apply(spec("explicit_lib", "Explicit"), None)
    assert library == [("explicit", ours)]
    assert trace.get_tracer_provider().__class__.__name__ == "ProxyTracerProvider"  # OpenTelemetry's own default
    hooks.apply(spec("global_lib", "Global"), None)
    assert library[-1] == ("global", ours)
    assert isinstance(trace.get_tracer_provider(), global_provider.GlobalProvider)
    assert hooks.applied == ["explicit_lib", "global_lib"]


def test_a_library_is_not_instrumented_where_the_application_has_its_own_provider(monkeypatch, library):
    trace.set_tracer_provider(recording()[0])
    reports = []
    hooks, _, _ = hooks_with(monkeypatch, reports)
    hooks.apply(spec("global_lib", "Global"), None)
    assert library == []
    assert hooks.skipped == {"global_lib": runtime.OWNED}
    assert reports[-1] == ([], {"global_lib": runtime.OWNED})
    assert "global_lib" not in hooks.applied


def test_the_report_says_so_when_the_application_takes_the_global_place_after_the_start(monkeypatch, library):
    reports = []
    hooks, _, _ = hooks_with(monkeypatch, reports)
    hooks.apply(spec("explicit_lib", "Explicit"), None)
    hooks.apply(spec("global_lib", "Global"), None)
    tracer = trace.get_tracer("library")
    theirs, exporter = recording()
    trace.set_tracer_provider(theirs)
    with tracer.start_as_current_span("model call"):
        pass
    assert names(exporter) == ["model call"]
    assert reports == [(["explicit_lib"], {"global_lib": runtime.OWNED})]
    assert "owned by another tracer" in runtime.OWNED

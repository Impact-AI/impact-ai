# SPDX-License-Identifier: Apache-2.0

"""The global tracer provider, for the libraries that make their spans with it, and only while the application has none.

Most libraries take the package's tracer provider explicitly (runtime.Hooks gives it to each instrumentor), and the
process's global provider stays OpenTelemetry's own default. A few libraries make their spans with the global tracer and
take no provider: Google ADK, Microsoft Agent Framework, Semantic Kernel, AutoGen, Azure's AI packages, and MCP's SDK
from 2.0. For a workload that has one of them, and only while the application has no tracer provider of its own, the
package registers a provider globally that does two things:

* **It gives the application the last word.** The provider is not set through `set_tracer_provider`, whose set-once
  would make a provider the application sets later fail with "Overriding of current TracerProvider is not allowed". It
  is put where the API keeps the global provider and leaves the set-once unused, so an application that sets its own
  provider after the process has started (a Strands-style call in code, an SDK configured by hand) replaces it, as it
  would replace OpenTelemetry's proxy without the kit.
* **Its tracers follow the global provider.** A tracer this provider hands out (a library takes it once, at import)
  asks the global provider on every span: while the package's provider is the global one, the span goes to the package's
  provider; once the application's own is, the span goes there, as it would without the kit, the package's spans for
  these libraries stop, and `on_owned` is told once so that the setup report says so.

A provider the application registered before the library was imported is the application's own: nothing is registered,
and the library is left to it (`owned`). An SDK that only a traced library brings along (ADK, Semantic Kernel) does not
register a provider by being installed, so it does not count.

Needs the OpenTelemetry API only; imported when the first library that needs it is applied.
"""

from __future__ import annotations

import threading
from collections.abc import Callable

from opentelemetry import trace


class _Tracer(trace.Tracer):
    """A tracer that asks the global provider for the real one on every span."""

    def __init__(self, owner: GlobalProvider, name: str, version, schema_url, attributes) -> None:
        self._owner = owner
        self._arguments = (name, version, schema_url, attributes)
        self._real: dict[int, trace.Tracer] = {}

    def _target(self) -> trace.Tracer:
        current = trace.get_tracer_provider()
        if isinstance(current, GlobalProvider | trace.ProxyTracerProvider):
            current = self._owner.provider  # the package's own: no application provider has taken the global place
        else:
            self._owner.owned(current)
        found = self._real.get(id(current))
        if found is None:
            found = self._real[id(current)] = current.get_tracer(*self._arguments)
        return found

    def start_span(self, *args, **kwargs):
        return self._target().start_span(*args, **kwargs)

    def start_as_current_span(self, *args, **kwargs):
        return self._target().start_as_current_span(*args, **kwargs)


class GlobalProvider(trace.TracerProvider):
    """Stands in as the process's global tracer provider until the application sets its own."""

    def __init__(self, provider: trace.TracerProvider, on_owned: Callable[[], None]) -> None:
        self.provider = provider
        self._on_owned = on_owned
        self._told = False
        self._lock = threading.Lock()

    def get_tracer(
        self, instrumenting_module_name, instrumenting_library_version=None, schema_url=None, attributes=None
    ):
        return _Tracer(self, instrumenting_module_name, instrumenting_library_version, schema_url, attributes)

    def owned(self, _provider) -> None:
        """A span found the application's own provider as the global one: say so, once."""
        with self._lock:
            if self._told:
                return
            self._told = True
        try:
            self._on_owned()
        except Exception:  # noqa: BLE001, S110 - the report is best effort; the span goes on
            pass


def application_owns() -> bool:
    """Whether the process's global tracer provider is one the application (or a library acting for it) registered."""
    current = trace.get_tracer_provider()
    return not isinstance(current, GlobalProvider | trace.ProxyTracerProvider)


def register(provider: trace.TracerProvider, on_owned: Callable[[], None]) -> GlobalProvider | None:
    """Make `provider` the global one, behind a GlobalProvider, unless the application has registered its own. Returns
    the GlobalProvider in place, or None when the application's own is."""
    current = trace.get_tracer_provider()
    if isinstance(current, GlobalProvider):
        return current
    if not isinstance(current, trace.ProxyTracerProvider):
        return None
    stand_in = GlobalProvider(provider, on_owned)
    # The place the API keeps the global provider, written without `set_tracer_provider`: its set-once stays unused, so
    # that the application's own call, later, is what it would be without the package.
    trace._TRACER_PROVIDER = stand_in  # noqa: SLF001
    _watch(stand_in)
    return stand_in


def _watch(stand_in: GlobalProvider) -> None:
    """Tell the stand-in when the application sets a provider of its own. A library that took its tracer before the
    package registered the stand-in holds OpenTelemetry's proxy, which resolves to whatever provider is global when its
    first span starts (the application's own, if it was set by then), so no span passes through the stand-in to find
    out:
    the call that sets it is where the package learns of it."""
    original = trace._set_tracer_provider  # noqa: SLF001
    if getattr(original, "_impact_watch", False):
        return

    def watching(tracer_provider, log):
        original(tracer_provider, log)
        if tracer_provider is not stand_in and trace._TRACER_PROVIDER is tracer_provider:  # noqa: SLF001
            stand_in.owned(tracer_provider)

    watching._impact_watch = True  # type: ignore[attr-defined]
    trace._set_tracer_provider = watching  # noqa: SLF001

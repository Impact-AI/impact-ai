# SPDX-License-Identifier: Apache-2.0

"""Proof first: .NET 8, and a .NET the kit is not proved on.

The Operator injects every .NET workload the same way, and the kit's hook comes first in DOTNET_STARTUP_HOOKS. A
startup hook that cannot load stops the application, and one built for a newer .NET than the workload's cannot load
(System.Runtime of its version is not there). So the hook is built for net8.0, the oldest .NET the upstream agent
supports, and decides by the .NET it finds: on one the kit is not proved on (the build's DOTNET_VERSIONS) it stops the
upstream agent through the agent's own exclusion switch and says why, and the service starts and serves as it would
without the kit.

A service on .NET 8 started untraced, and could not be stopped beside another tracer either, because the image did not
carry what the Operator's DOTNET_ADDITIONAL_DEPS and DOTNET_SHARED_STORE name. The agent's zip has not carried those
folders since 1.18.0 (it ships the script that makes them, and the Operator's own image runs it), and the profiler,
attached
as the process starts, redirects an application's System.Diagnostics.DiagnosticSource 8.0 to the agent's 10.0, which
with no
store only the agent's loader provides: a service without a copy of its own did not start with the loader excluded. The
kit's
image makes the folders, so .NET 8 is a .NET like another: traced where the build names it, stopped by exclusion where
not.
The service here is on .NET 8 and brings no package of its own.
"""

from __future__ import annotations

import time

import pytest
from dotnet_support import DOTNETS, OLDER_IMAGE, agent_spans, http, require_images, server_span, wait_ready, wait_until

pytestmark = pytest.mark.dotnet

OWN_SETTING = "OTEL_EXPORTER_OTLP_HEADERS"


def test_a_dotnet_the_kit_is_not_proved_on_starts_without_the_kit(start_app, mock):
    """The image a release publishes names .NET 10 only: a service on .NET 8 starts, answers and sends nothing."""
    require_images(OLDER_IMAGE)
    app = start_app(image=OLDER_IMAGE, only_ten=True)
    wait_ready(app)
    status, answer = http("POST", f"{app.url}/chat", {})
    assert status == 200 and "Hello from .NET 8.0." in str(answer), (status, answer, app.logs()[-3000:])
    time.sleep(2)
    logs = app.logs()
    assert "impact.ai: not started: .NET 8.0, where the kit is proved on 10.0" in logs, logs[-5000:]
    assert "Automatic Instrumentation won't be loaded" in logs
    assert agent_spans(mock) == []


def test_a_dotnet_the_build_names_is_traced_with_no_package_of_its_own(start_app, mock):
    if "8.0" not in DOTNETS:
        pytest.skip("the kit is not proved on .NET 8 in this run")
    require_images(OLDER_IMAGE)
    app = start_app(image=OLDER_IMAGE)
    wait_ready(app)
    status, answer = http("POST", f"{app.url}/chat", {})
    assert status == 200 and "Hello from .NET 8.0." in str(answer), (status, answer, app.logs()[-3000:])
    server = wait_until(
        lambda: server_span(mock, "/chat"), timeout=60, message=lambda: f"the request's span\n{app.logs()}"
    )
    assert server["resource"]["service.name"] == "support-assistant"
    logs = app.logs()
    assert "impact.ai: started" in logs, logs[-5000:]
    assert "Automatic Instrumentation won't be loaded" not in logs


def test_the_agent_is_stopped_on_a_dotnet_that_needs_its_assemblies_from_the_store(start_app, mock):
    """The case that did not start: .NET 8, the upstream profiler attached, the agent stood down by exclusion, and a
    service with no System.Diagnostics.DiagnosticSource of its own."""
    if "8.0" not in DOTNETS:
        pytest.skip("the kit is not proved on .NET 8 in this run")
    require_images(OLDER_IMAGE)
    app = start_app(image=OLDER_IMAGE, env={OWN_SETTING: "x-api-key=secret-of-the-workload"})
    wait_ready(app)
    status, answer = http("POST", f"{app.url}/chat", {})
    assert status == 200 and "Hello from .NET 8.0." in str(answer), (status, answer, app.logs()[-3000:])
    time.sleep(2)
    logs = app.logs()
    assert f"impact.ai: stood down: {OWN_SETTING} (set by the workload)" in logs, logs[-5000:]
    assert "secret-of-the-workload" not in logs
    assert "Automatic Instrumentation won't be loaded" in logs
    assert agent_spans(mock) == []

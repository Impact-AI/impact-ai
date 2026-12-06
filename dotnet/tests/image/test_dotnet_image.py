# SPDX-License-Identifier: Apache-2.0

"""The kit's .NET image: the layout the Operator expects, what the agent needs to start on .NET 8, 9 and 10, the
licenses of what the image bundles, and its labels. Built and published like the Python and Node.js images
(scripts/release.sh)."""

from __future__ import annotations

import json
import os
import re

import pytest
from dotnet_support import IMAGE, image_files, require_images, run

pytestmark = pytest.mark.dotnet

PLATFORMS = {"x64": "linux/amd64", "arm64": "linux/arm64"}


def test_the_image_runs_as_non_root_and_the_operators_copy_works(payload):
    require_images(IMAGE)
    out = run("run", "--rm", "--entrypoint", "sh", IMAGE, "-c", "id -u; ls /autoinstrumentation").stdout.split()
    assert out[0] == "65532"
    assert {"linux", "linux-musl", "net", "impact", "AdditionalDeps", "store"} <= set(out)
    # the fixture ran `cp -r /autoinstrumentation/. /otel-auto-instrumentation-dotnet` as the image's user
    copied = run("run", "--rm", "--entrypoint", "ls", "-v", f"{payload}:/x", IMAGE, "/x/impact", "/x/store").stdout
    assert "Impact.StartupHook.dll" in copied


@pytest.mark.parametrize("arch", PLATFORMS)
def test_the_agents_assemblies_are_where_the_operators_environment_looks_for_them(arch):
    """DOTNET_ADDITIONAL_DEPS and DOTNET_SHARED_STORE name AdditionalDeps and store. The agent's zip carries the script
    that makes them (generate-additional-deps.sh). Without them a service on a .NET older than the agent's assemblies
    does not start when the agent is stopped: its profiler redirects System.Diagnostics.DiagnosticSource to the agent's
    10, which only the store provides before the agent's loader runs."""
    files = image_files(f"{IMAGE}-{arch}", PLATFORMS[arch])
    for major in (8, 9, 10):
        context = (
            f"/autoinstrumentation/AdditionalDeps/shared/Microsoft.NETCore.App/{major}.0.0/"
            "OpenTelemetry.AutoInstrumentation.AdditionalDeps.deps.json"
        )
        assert isinstance(files.get(context), bytes), context
        assert isinstance(files.get(f"/autoinstrumentation/net/net{major}.0/OpenTelemetry.dll"), bytes)
    for major in (8, 9):
        store = (
            f"/autoinstrumentation/store/{arch}/net{major}.0/system.diagnostics.diagnosticsource/10.0.0/lib/net{major}.0/"
            "System.Diagnostics.DiagnosticSource.dll"
        )
        assert isinstance(files.get(store), bytes), store
    # what the contexts list is what the store holds, for this architecture
    plan = files["/autoinstrumentation/additional-deps-copy-plan.txt"].decode()
    stored = [line.split("|")[1] for line in plan.splitlines() if line.startswith("net") and "store/" in line]
    assert stored and all(isinstance(files.get(f"/autoinstrumentation/{path}"), bytes) for path in stored)
    assert all(f"store/{arch}/" in path for path in stored), "the plan of this architecture's zip"


def test_the_licenses_of_what_the_image_bundles():
    files = image_files(IMAGE)
    assert (
        files["/licenses/LICENSE"] == files["/licenses/dotnet/LICENSE"]
        or b"Apache License" in files["/licenses/LICENSE"]
    )
    assert b"Apache License" in files["/licenses/dotnet/LICENSE"], "the upstream agent's own license"
    assert isinstance(files.get("/licenses/NOTICE"), bytes)
    assert isinstance(files.get("/licenses/busybox/COPYING"), bytes)
    # a directory for every package the agent bundles (what its contexts list), with the package's nuspec, which names
    # its license,
    # and the license and notice files it ships
    packages = set()
    for path, content in files.items():
        if re.fullmatch(r"/autoinstrumentation/additional-deps-contexts/net\d+\.0\.deps\.json", path):
            for target in json.loads(content)["targets"].values():
                packages.update(name.replace("/", ".").lower() for name in target)
    assert len(packages) > 50, packages
    for package in sorted(packages):
        directory = f"/licenses/dotnet/{package}/"
        names = [path[len(directory) :] for path in files if path.startswith(directory)]
        nuspec = [name for name in names if name.endswith(".nuspec")]
        assert nuspec, f"{package}: no nuspec in {directory}"
        text = files[directory + nuspec[0]].decode()
        assert re.search(r"<license\b|<licenseUrl>", text), f"{package}: its nuspec names no license"
        if package.startswith(("opentelemetry.", "microsoft.extensions.", "system.")):
            assert any(name.upper().startswith(("LICENSE", "THIRD-PARTY")) for name in names), f"{package}: {names}"
    # nothing in /licenses is a binary of the agent
    assert not [path for path in files if path.startswith("/licenses/") and path.endswith((".dll", ".so"))]


def test_the_labels_and_the_version_of_the_hook():
    require_images(IMAGE)
    labels = json.loads(run("image", "inspect", IMAGE, "--format", "{{json .Config.Labels}}").stdout)
    version = os.environ.get("VERSION", "0.0.0-dev")
    assert labels["org.opencontainers.image.version"] == version
    assert labels["org.opencontainers.image.title"] == "impact.ai .NET auto-instrumentation"
    assert labels["org.opencontainers.image.source"].startswith("https://github.com/")
    hook = image_files(IMAGE)["/autoinstrumentation/impact/Impact.StartupHook.dll"]
    assert version.encode() in hook, "the hook carries the kit's version"

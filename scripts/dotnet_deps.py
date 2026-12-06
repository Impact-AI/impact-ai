#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Write the pinned package lines of the .NET images, and check them.

    scripts/dotnet_deps.py feed testing/apps/dotnet/chat/Chat.csproj testing/apps/dotnet/sk/Sk.csproj ... [--dotnet 10.0
    --dotnet 8.0]
    scripts/dotnet_deps.py agent <the unpacked upstream agent>        (the packages the agent bundles, for /licenses)
    scripts/dotnet_deps.py --check testing/apps/dotnet/Dockerfile dotnet/Dockerfile       (what `make lint` runs)

The kit's images restore nothing from the network: every NuGet package a build needs is fetched from nuget.org by URL
and SHA-256 (`ADD --checksum`), as java/Dockerfile does for the agent, and the build restores from that folder only.
`feed` restores each project for each .NET (DotnetVersion, as the Dockerfile builds it) with the .NET SDK on your PATH,
in a folder of its own, and prints one ADD line per package it needed (the union, sorted), pinning the SHA-256 of the
package file NuGet downloaded. `agent` reads the packages the upstream agent bundles from the contexts it ships
(`additional-deps-contexts/*.json`) and prints the lines of the license stage of dotnet/Dockerfile, which extracts each
package's license and notice files for /licenses. `--check` reads Dockerfiles and fails on a package that is not fetched
from nuget.org over HTTPS, one pinned twice in a stage, or a file name that differs from the package's.

Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

FLAT = "https://api.nuget.org/v3-flatcontainer/"
ADD = re.compile(r"^ADD --checksum=sha256:([0-9a-f]{64}) (\S+) (\S+)$")


def line(path: Path, destination: str) -> str:
    """The ADD line of a package file NuGet downloaded: <packages>/<id>/<version>/<id>.<version>.nupkg."""
    package_id, version = path.parent.parent.name, path.parent.name  # both lower case in the packages folder
    url = f"{FLAT}{package_id}/{version}/{package_id}.{version}.nupkg"
    return f"ADD --checksum=sha256:{hashlib.sha256(path.read_bytes()).hexdigest()} {url} {destination}"


def feed(projects: list[Path], dotnets: list[str], source: str | None, configfile: Path | None) -> list[str]:
    lines: set[str] = set()
    for dotnet in dotnets:
        for project in projects:
            with tempfile.TemporaryDirectory() as scratch:
                packages = Path(scratch, "packages")
                command = [
                    os.environ.get("DOTNET", "dotnet"),
                    "restore",
                    str(project),
                    "--packages",
                    str(packages),
                    f"-p:DotnetVersion={dotnet}",
                    f"-p:MSBuildProjectExtensionsPath={scratch}/obj/",
                    f"-p:BaseIntermediateOutputPath={scratch}/obj/",
                ]
                if source:
                    command += ["--source", source]
                if configfile:
                    command += ["--configfile", str(configfile)]
                subprocess.run(command, check=True, stdout=subprocess.DEVNULL)  # noqa: S603 - the SDK, fixed arguments
                for nupkg in packages.rglob("*.nupkg"):
                    lines.add(line(nupkg, "/feed/"))
    return sorted(lines, key=lambda text: text.split(" ")[2])


def agent_packages(agent: Path) -> list[tuple[str, str]]:
    """(id, version) of every package the upstream agent bundles, from the contexts it ships."""
    found: set[tuple[str, str]] = set()
    for context in sorted(agent.glob("additional-deps-contexts/*.json")):
        for target in json.loads(context.read_text())["targets"].values():
            for name in target:
                package_id, version = name.split("/")
                found.add((package_id, version))
    return sorted(found)


def agent(path: Path, source: str | None) -> list[str]:
    lines = []
    with tempfile.TemporaryDirectory() as scratch:
        for package_id, version in agent_packages(path):
            lower, number = package_id.lower(), version.lower()
            target = Path(scratch, lower, number, f"{lower}.{number}.nupkg")
            target.parent.mkdir(parents=True)
            url = f"{(source or FLAT).rstrip('/')}/{lower}/{number}/{lower}.{number}.nupkg"
            subprocess.run(["curl", "-fsSL", "-o", str(target), url], check=True)  # noqa: S603, S607 - fixed arguments
            lines.append(line(target, "/packages/"))
    return lines


def check(dockerfile: Path) -> list[str]:
    """What is wrong with the ADD lines of a Dockerfile, one sentence each."""
    problems: list[str] = []
    seen: set[tuple[str, str]] = set()
    stage = ""
    for number, text in enumerate(dockerfile.read_text().splitlines(), 1):
        if text.startswith("FROM "):
            stage = text
        match = ADD.match(text)
        if not match:
            continue
        _, url, destination = match.groups()
        if not url.startswith(FLAT):
            continue  # the upstream agent, the Datadog tracer and the like have their own lines
        parts = url[len(FLAT) :].split("/")
        if len(parts) != 3 or parts[2] != f"{parts[0]}.{parts[1]}.nupkg" or parts[0] != parts[0].lower():
            problems.append(f"{dockerfile.name}:{number}: {url} is not a package file of nuget.org's flat container")
        if destination not in ("/feed/", "/packages/"):
            problems.append(f"{dockerfile.name}:{number}: a package goes into /feed/ or /packages/, not {destination}")
        if (stage, url) in seen:
            problems.append(f"{dockerfile.name}:{number}: {url} is pinned twice in one stage")
        seen.add((stage, url))
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("args", nargs="*", help="feed or agent, then paths; with --check, Dockerfiles")
    parser.add_argument("--check", action="store_true", help="check Dockerfiles instead of resolving packages")
    parser.add_argument("--dotnet", action="append", help="a .NET to restore for (default 10.0 and 8.0)")
    parser.add_argument("--source", help="a package source other than nuget.org")
    parser.add_argument("--configfile", type=Path, help="a NuGet.config for `dotnet restore`")
    args = parser.parse_args(argv)
    if args.check:
        problems = [problem for path in map(Path, args.args) for problem in check(path)]
        for problem in problems:
            print(problem, file=sys.stderr)
        return 1 if problems else 0
    command, paths = (args.args[:1] or [""])[0], [Path(a) for a in args.args[1:]]
    if command == "feed" and paths:
        print("\n".join(feed(paths, args.dotnet or ["10.0", "8.0"], args.source, args.configfile)))
    elif command == "agent" and len(paths) == 1:
        print("\n".join(agent(paths[0], args.source)))
    else:
        parser.error("name `feed` and projects, `agent` and the agent's folder, or --check and Dockerfiles")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

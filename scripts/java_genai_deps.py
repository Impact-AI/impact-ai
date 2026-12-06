#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Write the pinned dependency lines of a Java fixture that uses the AI SDKs.

    scripts/java_genai_deps.py testing/apps/java/genai/pom-openai-4.xml          (needs Maven, once, on a workstation)
    scripts/java_genai_deps.py --check testing/apps/java/genai/Dockerfile        (what `make lint` runs; no Maven)

The kit's images take no build tool and resolve nothing: every jar a fixture needs is fetched from Maven Central by
URL and SHA-256 (`ADD --checksum` in testing/apps/java/genai/Dockerfile), as java/Dockerfile does for the agent. The
pom beside the Dockerfile names the libraries and their versions and nothing else is read from it at build time; this
script asks Maven (a copy of it on your PATH, or MVN=<path>) to resolve their runtime closure into a folder of
Maven Central's layout, and prints one ADD line per jar, sorted, for the stage of that pom. It pins the SHA-256 of the
file Maven Central served; the check below reads the Dockerfile and fails on a jar that is not fetched from Maven
Central
over HTTPS, one pinned twice, or a name two lines would write to.

Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

CENTRAL = "https://repo1.maven.org/maven2/"
PLUGIN = "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies"
ADD = re.compile(r"^ADD --checksum=sha256:([0-9a-f]{64}) (\S+) (\S+)$")


def resolve(pom: Path) -> list[str]:
    mvn = os.environ.get("MVN", "mvn")
    with tempfile.TemporaryDirectory() as out:
        command = [mvn, "-B", "-q", "-f", str(pom), PLUGIN, f"-DoutputDirectory={out}", "-DincludeScope=runtime"]
        command.append("-Dmdep.useRepositoryLayout=true")
        subprocess.run(command, check=True)  # noqa: S603 - Maven with fixed arguments
        lines = []
        for jar in sorted(Path(out).rglob("*.jar")):
            data = jar.read_bytes()
            relative = jar.relative_to(out).as_posix()
            lines.append(
                f"ADD --checksum=sha256:{hashlib.sha256(data).hexdigest()} {CENTRAL}{relative} /deps/{jar.name}"
            )
        return lines


def check(dockerfile: Path) -> list[str]:
    """What is wrong with the ADD lines of a fixture's Dockerfile, one sentence each."""
    problems, seen_urls = [], set()
    stages: dict[str, set[str]] = {}
    stage = ""
    for number, line in enumerate(dockerfile.read_text().splitlines(), 1):
        if line.startswith("FROM "):
            stage = line
            stages[stage] = set()
        match = ADD.match(line)
        if not match:
            if line.startswith("ADD "):
                problems.append(
                    f"{dockerfile.name}:{number}: an ADD that is not pinned by SHA-256 in the form of this tool"
                )
            continue
        _, url, destination = match.groups()
        if not url.startswith(CENTRAL):
            problems.append(f"{dockerfile.name}:{number}: {url} is not Maven Central")
        if not url.endswith(".jar") or not destination.startswith("/deps/"):
            problems.append(f"{dockerfile.name}:{number}: only jars, into /deps/")
        if (stage, url) in seen_urls:
            problems.append(f"{dockerfile.name}:{number}: {url} is pinned twice in one stage")
        seen_urls.add((stage, url))
        if destination in stages[stage]:
            problems.append(f"{dockerfile.name}:{number}: {destination} is written twice in one stage")
        stages[stage].add(destination)
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("path", type=Path)
    parser.add_argument("--check", action="store_true", help="check a Dockerfile instead of resolving a pom")
    args = parser.parse_args(argv)
    if args.check:
        problems = check(args.path)
        for problem in problems:
            print(problem, file=sys.stderr)
        return 1 if problems else 0
    print("\n".join(resolve(args.path)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""An SPDX 2.3 SBOM for each Go binary a release attaches, from the build information Go embeds in it.

    python3 scripts/go_binary_sbom.py --version 0.4.0 BINARY...

Beside each binary it writes <binary>.spdx.json: the binary by name, version and SHA-256, and what `go version -m` reads
from it, the Go toolchain that built it (its standard library), its main module and every module it was linked with,
each with its purl. Standard library only; needs `go` on the PATH. scripts/build-reporter-binaries.sh runs it for the
reporter's static binaries, so that every file of a release has a bill of materials.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def project_url() -> str:
    """The public repository releases are made in (scripts/names.sh, RELEASE_REPOSITORY)."""
    names = (ROOT / "scripts" / "names.sh").read_text()
    return "https://github.com/" + re.search(r"^RELEASE_REPOSITORY=(\S+)$", names, re.MULTILINE).group(1)


def build_info(binary: Path) -> dict:
    """The toolchain, main module and linked modules `go version -m` reads from a binary."""
    output = subprocess.run(  # noqa: S603 - go with a file of this release
        ["go", "version", "-m", str(binary)],  # noqa: S607
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    lines = output.splitlines()
    toolchain = lines[0].rsplit(" ", 1)[-1].strip() if lines else ""
    if not toolchain.startswith("go"):
        raise ValueError(f"{binary} holds no Go build information")
    info: dict = {"go": toolchain, "main": None, "deps": []}
    for line in lines[1:]:
        fields = line.strip().split("\t")
        if fields[0] == "mod" and len(fields) >= 2:
            info["main"] = {"path": fields[1], "version": fields[2] if len(fields) > 2 else ""}
        elif fields[0] == "dep" and len(fields) >= 3:
            info["deps"].append({"path": fields[1], "version": fields[2]})
        elif fields[0] == "=>" and info["deps"] and len(fields) >= 3:
            info["deps"][-1] = {"path": fields[1], "version": fields[2]}  # a replace: what was linked
    return info


def sbom(binary: Path, version: str, info: dict, created: str) -> dict:
    """The SPDX 2.3 document of one binary."""
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    root = "SPDXRef-Package-binary"
    packages = [
        {
            "SPDXID": root,
            "name": binary.name,
            "versionInfo": version,
            "packageFileName": binary.name,
            "downloadLocation": "NOASSERTION",
            "filesAnalyzed": False,
            "licenseDeclared": "Apache-2.0",
            "licenseConcluded": "NOASSERTION",
            "copyrightText": "NOASSERTION",
            "supplier": "Organization: Impact AI",
            "checksums": [{"algorithm": "SHA256", "checksumValue": digest}],
        }
    ]
    relationships = [{"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": root}]
    go = info["go"].removeprefix("go")
    modules = [("SPDXRef-Package-stdlib", "stdlib", go, f"pkg:golang/stdlib@v{go}")]
    if info["main"]:
        main = info["main"]
        linked = version if main["version"] in ("", "(devel)") else main["version"]
        modules.append(("SPDXRef-Package-main", main["path"], linked, f"pkg:golang/{main['path']}@{linked}"))
    for number, dep in enumerate(sorted(info["deps"], key=lambda d: (d["path"], d["version"])), start=1):
        modules.append(
            (f"SPDXRef-Package-go-{number}", dep["path"], dep["version"], f"pkg:golang/{dep['path']}@{dep['version']}")
        )
    for spdx_id, name, module_version, purl in modules:
        packages.append(
            {
                "SPDXID": spdx_id,
                "name": name,
                "versionInfo": module_version,
                "downloadLocation": "NOASSERTION",
                "filesAnalyzed": False,
                "licenseConcluded": "NOASSERTION",
                "licenseDeclared": "NOASSERTION",
                "copyrightText": "NOASSERTION",
                "externalRefs": [
                    {"referenceCategory": "PACKAGE-MANAGER", "referenceType": "purl", "referenceLocator": purl}
                ],
            }
        )
        relationships.append({"spdxElementId": root, "relationshipType": "CONTAINS", "relatedSpdxElement": spdx_id})
    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": f"{binary.name}-{version}",
        "documentNamespace": f"{project_url()}/reporter/{binary.name}/{version}/{digest}",
        "creationInfo": {
            "created": created,
            "creators": ["Tool: scripts/go_binary_sbom.py", "Organization: Impact AI"],
        },
        "packages": packages,
        "relationships": relationships,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--version", required=True)
    parser.add_argument("binaries", nargs="+", type=Path)
    args = parser.parse_args(argv)
    version = args.version.removeprefix("v")
    epoch = int(os.environ.get("SOURCE_DATE_EPOCH", time.time()))
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))
    for binary in args.binaries:
        document = sbom(binary, version, build_info(binary), created)
        target = binary.with_name(binary.name + ".spdx.json")
        target.write_text(json.dumps(document, indent=2) + "\n")
        print(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())

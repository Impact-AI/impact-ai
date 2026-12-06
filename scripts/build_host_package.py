#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Build the host package of the virtual-machine target: one archive per architecture with the collector, the language
packages and the installer.

    python3 scripts/build_host_package.py --out build/host --version 0.4.0 [--arch amd64,arm64]
        [--collector-tarball FILE] [--reporter-binary FILE] [--python-payload DIR] [--nodejs-payload DIR]
        [--no-python] [--no-nodejs]

The archive impact-ai-host-<version>-<arch>.tar.gz unpacks into one directory:

    install.sh                         the installer (vm/install.sh)
    bin/otelcol                        the core collector, by the SHA-256 in vm/collector.json
    bin/impact-reporter                the reporter binary: `fetch-key` reads the key from the customer's own secret
    bin/impact-ai-run                  the launcher a service starts through (vm/impact-ai-run)
    libexec/impact-ai-collector        what the collector service runs (vm/impact-ai-collector)
    share/collector.yaml               the collector's configuration (collector/config.yaml)
    payload/python, payload/nodejs     the images' payloads: the same packages and the same qualification
    licenses/                          ours, the collector's, and those of every package in the payloads

Beside it: its SHA-256, and an SPDX 2.3 SBOM. The archive is the same for the same inputs (sorted names, one time, no
owner). Nothing is published, and the installer takes nothing from the network: everything is in the archive.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lambda"))
import build_layer as python_layer  # noqa: E402
import build_nodejs_layer as nodejs_layer  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
VM = ROOT / "vm"
ARCHES = {"amd64": "x86_64", "arm64": "aarch64"}
COLLECTOR = json.loads((VM / "collector.json").read_text())
PROJECT_URL = python_layer.PROJECT_URL
ARCHIVE_TIME = 0


def collector_binary(arch: str, tarball: Path | None, scratch: Path) -> Path:
    """The collector executable of the release for this architecture, after its archive matches the pinned SHA-256."""
    want = COLLECTOR["sha256"][arch]
    if tarball is None:
        url = COLLECTOR["url"].format(version=COLLECTOR["version"], arch=arch)
        tarball = scratch / f"otelcol-{arch}.tar.gz"
        with urllib.request.urlopen(url, timeout=120) as response, tarball.open("wb") as out:  # noqa: S310 - https, pinned
            shutil.copyfileobj(response, out)
    found = hashlib.sha256(tarball.read_bytes()).hexdigest()
    if found != want:
        raise SystemExit(f"{tarball}: SHA-256 {found}, want {want} (vm/collector.json)")
    target = scratch / f"otelcol-{arch}"
    target.mkdir(exist_ok=True)
    with tarfile.open(tarball) as archive:
        archive.extract("otelcol", target, filter="data")
    return target / "otelcol"


def reporter_binary(arch: str, given: Path | None, version: str, scratch: Path) -> Path:
    if given is not None:
        return given
    target = scratch / f"impact-reporter-{arch}"
    environment = {**os.environ, "CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": arch}
    command = [
        "go",
        "build",
        "-trimpath",
        "-ldflags",
        f"-s -w -X main.version={version}",
        "-o",
        str(target),
        "./cmd/reporter",
    ]
    subprocess.run(command, cwd=ROOT / "reporter", env=environment, check=True)  # noqa: S603 - fixed tool and arguments
    return target


def stage(
    tree: Path, *, arch: str, version: str, collector: Path, reporter: Path, python: Path | None, nodejs: Path | None
):
    """The package's files under `tree`, with the modes the installer keeps."""
    (tree / "bin").mkdir(parents=True)
    (tree / "libexec").mkdir()
    (tree / "share").mkdir()
    (tree / "licenses").mkdir()
    shutil.copy2(collector, tree / "bin" / "otelcol")
    shutil.copy2(reporter, tree / "bin" / "impact-reporter")
    shutil.copy2(VM / "impact-ai-run", tree / "bin" / "impact-ai-run")
    shutil.copy2(VM / "impact-ai-collector", tree / "libexec" / "impact-ai-collector")
    shutil.copy2(VM / "install.sh", tree / "install.sh")
    shutil.copy2(ROOT / "collector" / "config.yaml", tree / "share" / "collector.yaml")
    shutil.copy2(ROOT / "LICENSE", tree / "licenses" / "LICENSE")
    shutil.copy2(ROOT / "NOTICE", tree / "licenses" / "NOTICE")
    # The collector's release archive holds the binary only; its license is Apache-2.0, as the text beside ours.
    (tree / "licenses" / "opentelemetry-collector").mkdir()
    shutil.copy2(ROOT / "LICENSE", tree / "licenses" / "opentelemetry-collector" / "LICENSE")
    (tree / "VERSION").write_text(f"{version}\n")
    (tree / "package.json").write_text(
        json.dumps(
            {
                "schema": "impact.host.package.v1",
                "version": version,
                "architecture": ARCHES[arch],
                "collector": COLLECTOR["version"],
                "languages": [name for name, found in (("python", python), ("nodejs", nodejs)) if found],
            },
            indent=2,
        )
        + "\n"
    )
    for name, payload in (("python", python), ("nodejs", nodejs)):
        if payload is not None:
            shutil.copytree(payload / "autoinstrumentation", tree / "payload" / name, symlinks=False)
            shutil.copytree(payload / "licenses" / name, tree / "licenses" / name)
    for path in [tree, *tree.rglob("*")]:
        if path.is_dir():
            path.chmod(0o755)
        else:
            executable = path.parent.name in ("bin", "libexec") or path.name == "install.sh"
            path.chmod(0o755 if executable else 0o644)


def write_archive(tree: Path, archive: Path, prefix: str) -> None:
    """The tree as a gzipped tar that is the same for the same inputs."""
    archive.parent.mkdir(parents=True, exist_ok=True)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as out:
        for path in sorted([tree, *tree.rglob("*")], key=lambda p: p.relative_to(tree).as_posix()):
            name = prefix if path == tree else f"{prefix}/{path.relative_to(tree).as_posix()}"
            info = tarfile.TarInfo(name)
            info.mtime, info.uid, info.gid, info.uname, info.gname = ARCHIVE_TIME, 0, 0, "", ""
            info.mode = path.stat().st_mode & 0o777
            if path.is_dir():
                info.type = tarfile.DIRTYPE
                out.addfile(info)
            else:
                info.size = path.stat().st_size
                with path.open("rb") as handle:
                    out.addfile(info, handle)
    with archive.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0, compresslevel=9) as gz:
        gz.write(buffer.getvalue())


def check(archive: Path, prefix: str, languages: list[str]) -> list[str]:
    """What the installer needs from the archive; empty when it is all there."""
    problems = []
    with tarfile.open(archive) as found:
        members = {m.name: m for m in found.getmembers()}
    required = ["install.sh", "bin/otelcol", "bin/impact-reporter", "bin/impact-ai-run", "libexec/impact-ai-collector",
                "share/collector.yaml", "licenses/LICENSE", "package.json", "VERSION"]  # fmt: skip
    required += [f"payload/{name}" for name in languages]
    for name in required:
        if f"{prefix}/{name}" not in members:
            problems.append(f"no {name}")
    for name in (
        "install.sh",
        "bin/otelcol",
        "bin/impact-reporter",
        "bin/impact-ai-run",
        "libexec/impact-ai-collector",
    ):
        member = members.get(f"{prefix}/{name}")
        if member is not None and member.mode & 0o111 != 0o111:
            problems.append(f"{name} is not executable")
    return problems


def sbom(indexes: dict[str, list[dict]], *, version: str, arch: str, archive: str, sha256: str, created: str) -> dict:
    root = "SPDXRef-Package-impact-ai-host"
    packages = [
        {
            "SPDXID": root,
            "name": f"impact-ai-host-{ARCHES[arch]}",
            "versionInfo": version,
            "packageFileName": archive,
            "downloadLocation": "NOASSERTION",
            "filesAnalyzed": False,
            "licenseDeclared": "Apache-2.0",
            "licenseConcluded": "NOASSERTION",
            "copyrightText": "NOASSERTION",
            "supplier": "Organization: Impact AI",
            "checksums": [{"algorithm": "SHA256", "checksumValue": sha256}],
        },
        {
            "SPDXID": "SPDXRef-Package-otelcol",
            "name": "opentelemetry-collector",
            "versionInfo": COLLECTOR["version"],
            "downloadLocation": COLLECTOR["url"].format(version=COLLECTOR["version"], arch=arch),
            "filesAnalyzed": False,
            "licenseDeclared": "Apache-2.0",
            "licenseConcluded": "NOASSERTION",
            "copyrightText": "NOASSERTION",
            "checksums": [{"algorithm": "SHA256", "checksumValue": COLLECTOR["sha256"][arch]}],
        },
    ]
    relationships = [
        {"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": root},
        {"spdxElementId": root, "relationshipType": "CONTAINS", "relatedSpdxElement": "SPDXRef-Package-otelcol"},
    ]
    number = 0
    for ecosystem, index in indexes.items():
        for dist in sorted(index, key=lambda d: (d["name"].lower(), d["version"])):
            number += 1
            spdx_id = f"SPDXRef-Package-{ecosystem}-{number}"
            name = dist["name"].replace("@", "%40", 1) if ecosystem == "npm" else dist["name"].lower()
            licensed = dist.get("license") or ""
            packages.append(
                {
                    "SPDXID": spdx_id,
                    "name": dist["name"],
                    "versionInfo": dist["version"],
                    "downloadLocation": "NOASSERTION",
                    "filesAnalyzed": False,
                    "licenseDeclared": licensed if python_layer._simple_license(licensed) else "NOASSERTION",
                    "licenseConcluded": "NOASSERTION",
                    "copyrightText": "NOASSERTION",
                    "externalRefs": [
                        {
                            "referenceCategory": "PACKAGE-MANAGER",
                            "referenceType": "purl",
                            "referenceLocator": f"pkg:{'pypi' if ecosystem == 'python' else 'npm'}/{name}"
                            f"@{dist['version']}",
                        }
                    ],
                }
            )
            relationships.append({"spdxElementId": root, "relationshipType": "CONTAINS", "relatedSpdxElement": spdx_id})
    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": f"impact-ai-host-{ARCHES[arch]}-{version}",
        "documentNamespace": f"{PROJECT_URL}/host/{ARCHES[arch]}/{version}/{sha256}",
        "creationInfo": {"created": created, "creators": ["Tool: scripts/build_host_package.py"]},
        "packages": packages,
        "relationships": relationships,
    }


def build(arch: str, args: argparse.Namespace, created: str) -> Path:
    prefix = f"impact-ai-host-{args.version}-{ARCHES[arch]}"
    with tempfile.TemporaryDirectory() as scratch_name:
        scratch = Path(scratch_name)
        python = nodejs = None
        if args.python_payload:
            python = args.python_payload
        elif not args.no_python:
            python = python_layer.assemble(
                arch, scratch / "python", version=args.version, pythons=list(python_layer.PYTHONS), uv=args.uv
            )
        if args.nodejs_payload:
            nodejs = args.nodejs_payload
        elif not args.no_nodejs:
            nodejs = nodejs_layer.assemble(scratch / "nodejs", version=args.version, scratch=scratch)
        tree = scratch / "tree"
        collector = collector_binary(arch, args.collector_tarball, scratch)
        reporter = reporter_binary(arch, args.reporter_binary, args.version, scratch)
        stage(
            tree, arch=arch, version=args.version, collector=collector, reporter=reporter, python=python, nodejs=nodejs
        )
        archive = args.out / f"{prefix}.tar.gz"
        write_archive(tree, archive, prefix)
        indexes = {}
        for name, ecosystem in (("python", "python"), ("nodejs", "npm")):
            index = tree / "licenses" / name / "index.json"
            if index.exists():
                indexes[ecosystem] = json.loads(index.read_text())
        languages = [n for n, p in (("python", python), ("nodejs", nodejs)) if p]
    problems = check(archive, prefix, languages)
    if problems:
        raise SystemExit(f"{archive}: {'; '.join(problems)}")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_name(archive.name + ".sha256").write_text(f"{digest}  {archive.name}\n")
    document = sbom(indexes, version=args.version, arch=arch, archive=archive.name, sha256=digest, created=created)
    archive.with_name(archive.name + ".spdx.json").write_text(json.dumps(document, indent=2) + "\n")
    print(f"{archive.name}: {archive.stat().st_size / python_layer.MIB:.1f} MiB", file=sys.stderr)
    return archive


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--arch", default="amd64,arm64")
    parser.add_argument("--version", default="0.0.0-dev")
    parser.add_argument("--uv", default="uv")
    parser.add_argument("--collector-tarball", type=Path)
    parser.add_argument("--reporter-binary", type=Path)
    parser.add_argument("--python-payload", type=Path, help="an assembled payload (autoinstrumentation/ and licenses/)")
    parser.add_argument("--nodejs-payload", type=Path)
    parser.add_argument("--no-python", action="store_true")
    parser.add_argument("--no-nodejs", action="store_true")
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    created = python_layer.created_time()
    for arch in args.arch.split(","):
        build(arch, args, created)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Build the Node.js layer of AWS Lambda, one archive per architecture, from the payload the Node.js image carries.

    python3 lambda/build_nodejs_layer.py --out build/lambda [--arch amd64,arm64] [--version 0.4.0]

The payload is the image's own: nodejs/tools/assemble_payload.mjs over the trees installed from the lock file with
`npm ci --ignore-scripts --install-links` (no package script runs), so the layer and the image hold the same packages
and the same qualification. The archive is laid out as Lambda extracts it into /opt, next to the Python layer's files
(the two layers can be attached together: they share one wrapper, byte for byte, and nothing else):

    impact-ai-instrument               the wrapper AWS_LAMBDA_EXEC_WRAPPER names (lambda/impact-ai-instrument)
    impact-ai/lambda/start.js          the preload the wrapper puts in NODE_OPTIONS (lambda/start.js)
    impact-ai/lambda/handler.mjs       the handler the runtime loads, which loads the function's own
    impact-ai/nodejs/                  the payload: the preload, impact/ (with aws-lambda.js) and the OpenTelemetry tree
    impact-ai/licenses/nodejs/         ours, and those of every package in the payload with their index
    impact-ai/layer-nodejs.json        version, architecture and the Node.js versions it is built for

Nothing goes into /opt/nodejs, which Lambda puts on every function's module path: the function sees none of the
layer's packages unless it loads them. The packages are plain JavaScript, so both archives hold the same files; they
are separate because a layer version names the architectures it is compatible with.

Beside each archive (impact-ai-nodejs-<arch>.zip) it writes an SPDX 2.3 SBOM (.spdx.json) and the archive's SHA-256,
and for both of them SIZES-nodejs.md and sizes-nodejs.json: the archive and its unpacked size against Lambda's limits,
and the bytes of environment variables a function's change adds (lambda/environment.json) against its budget. The
archive is built the same way twice from the same inputs. Nothing is published.

Standard library only; Node.js and npm install and assemble the payload.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_layer as python_layer  # noqa: E402 - the Python layer's archive, SBOM and size helpers are shared

ROOT = python_layer.ROOT
LAMBDA_DIR = python_layer.LAMBDA_DIR
NODEJS_DIR = ROOT / "nodejs"
PREFIX = python_layer.PREFIX
WRAPPER = python_layer.WRAPPER
ARCHITECTURES = python_layer.ARCHITECTURES
LIMITS = python_layer.LIMITS
MIB = python_layer.MIB
NODE_VERSIONS = ("22.x", "24.x")
REQUIRED = (
    f"{PREFIX}/lambda/start.js",
    f"{PREFIX}/lambda/handler.mjs",
    f"{PREFIX}/nodejs/autoinstrumentation.js",
    f"{PREFIX}/nodejs/impact/aws-lambda.js",
    f"{PREFIX}/nodejs/impact/aws-secret.js",
    f"{PREFIX}/nodejs/impact/version.js",
    f"{PREFIX}/nodejs/qualification.json",
    f"{PREFIX}/licenses/LICENSE",
    f"{PREFIX}/licenses/nodejs/index.json",
)


def archive_name(arch: str) -> str:
    return f"impact-ai-nodejs-{ARCHITECTURES[arch]}.zip"


def install_trees(scratch: Path) -> Path:
    """The tree of the image's build, installed the way the image installs it: from the lock file, no script run."""
    for name in ("shims", "trees"):
        shutil.copytree(NODEJS_DIR / name, scratch / name, ignore=shutil.ignore_patterns("node_modules"))
    for tree in sorted((scratch / "trees").iterdir()):
        if tree.is_dir():
            command = ["npm", "ci", "--ignore-scripts", "--install-links", "--omit=dev", "--no-audit", "--no-fund"]
            subprocess.run([*command, "--loglevel=error"], cwd=tree, check=True)  # noqa: S603 - fixed tool and arguments
    return scratch / "trees"


def assemble(out: Path, *, version: str, scratch: Path) -> Path:
    """The payload of the image (autoinstrumentation/ and licenses/nodejs/), by the image's own script, unchanged."""
    trees = install_trees(scratch)
    command = [
        "node", str(NODEJS_DIR / "tools" / "assemble_payload.mjs"),
        "--trees", str(trees), "--src", str(NODEJS_DIR / "src"), "--out", str(out), "--version", version,
        "--license", str(ROOT / "LICENSE"), "--qualification", str(NODEJS_DIR / "qualification.json"),
    ]  # fmt: skip
    subprocess.run(command, check=True)  # noqa: S603 - our own script
    return out


def lay_out(payload: Path, tree: Path, *, arch: str, version: str) -> Path:
    """The layer's files under `tree`, as Lambda extracts them into /opt."""
    if tree.exists():
        shutil.rmtree(tree)
    base = tree / PREFIX
    shutil.copytree(payload / "autoinstrumentation", base / "nodejs", symlinks=False)
    (base / "lambda").mkdir(parents=True)
    shutil.copy2(LAMBDA_DIR / "start.js", base / "lambda" / "start.js")
    shutil.copy2(LAMBDA_DIR / "handler.mjs", base / "lambda" / "handler.mjs")
    shutil.copy2(LAMBDA_DIR / WRAPPER, tree / WRAPPER)
    licenses = base / "licenses"
    licenses.mkdir()
    shutil.copy2(ROOT / "LICENSE", licenses / "LICENSE")
    shutil.copy2(ROOT / "NOTICE", licenses / "NOTICE")
    shutil.copytree(payload / "licenses" / "nodejs", licenses / "nodejs")
    (base / "layer-nodejs.json").write_text(
        json.dumps(
            {
                "schema": "impact.lambda.layer.v1",
                "runtime": "nodejs",
                "version": version,
                "architecture": ARCHITECTURES[arch],
                "nodejs": list(NODE_VERSIONS),
                "wrapper": f"/opt/{WRAPPER}",
            },
            indent=2,
        )
        + "\n"
    )
    for path in [tree, *tree.rglob("*")]:
        if path.is_dir():
            path.chmod(0o755)
        else:
            path.chmod(0o755 if path == tree / WRAPPER else 0o644)
    return tree


def check(archive: Path) -> list[str]:
    """What a layer must hold for the wrapper to start the package; empty when it does."""
    problems = []
    with zipfile.ZipFile(archive) as layer:
        infos = {info.filename: info for info in layer.infolist()}
        wrapper = infos.get(WRAPPER)
        if wrapper is None:
            problems.append(f"no {WRAPPER}")
        elif (wrapper.external_attr >> 16) & 0o111 != 0o111:
            problems.append(f"{WRAPPER} is not executable")
        problems += [f"no {name}" for name in REQUIRED if name not in infos]
        outside = sorted({n.split("/")[0] for n in infos} - {WRAPPER, PREFIX})
        if outside:
            problems.append(f"files outside {PREFIX}/ and the wrapper: {outside}")
        if layer.read(WRAPPER) != (LAMBDA_DIR / WRAPPER).read_bytes():
            problems.append(f"{WRAPPER} is not the wrapper of lambda/")
    return problems


def sizes(archive: Path) -> dict:
    with zipfile.ZipFile(archive) as layer:
        infos = layer.infolist()
    unzipped = sum(info.file_size for info in infos)
    return {
        "archive": archive.name,
        "zippedBytes": archive.stat().st_size,
        "unzippedBytes": unzipped,
        "files": len(infos),
        "roomLeftBytes": LIMITS["unzippedBytes"] - unzipped,
        "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
    }


def sbom(index: list[dict], *, version: str, arch: str, archive: str, sha256: str, created: str) -> dict:
    """An SPDX 2.3 document of the layer: the archive, and every npm package in it by name, version and license."""
    layer_id = "SPDXRef-Package-impact-ai-lambda-nodejs"
    packages = [
        {
            "SPDXID": layer_id,
            "name": f"impact-ai-lambda-nodejs-{ARCHITECTURES[arch]}",
            "versionInfo": version,
            "packageFileName": archive,
            "downloadLocation": "NOASSERTION",
            "filesAnalyzed": False,
            "licenseDeclared": "Apache-2.0",
            "licenseConcluded": "NOASSERTION",
            "copyrightText": "NOASSERTION",
            "supplier": "Organization: Impact AI",
            "checksums": [{"algorithm": "SHA256", "checksumValue": sha256}],
        }
    ]
    relationships = [
        {"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": layer_id}
    ]
    for number, dist in enumerate(sorted(index, key=lambda d: (d["name"].lower(), d["version"])), start=1):
        spdx_id = f"SPDXRef-Package-npm-{number}"
        license_name = dist.get("license") or ""
        packages.append(
            {
                "SPDXID": spdx_id,
                "name": dist["name"],
                "versionInfo": dist["version"],
                "downloadLocation": "NOASSERTION",
                "filesAnalyzed": False,
                "licenseDeclared": license_name if python_layer._simple_license(license_name) else "NOASSERTION",
                "licenseConcluded": "NOASSERTION",
                "copyrightText": "NOASSERTION",
                "externalRefs": [
                    {
                        "referenceCategory": "PACKAGE-MANAGER",
                        "referenceType": "purl",
                        "referenceLocator": f"pkg:npm/{dist['name'].replace('@', '%40', 1)}@{dist['version']}",
                    }
                ],
            }
        )
        relationships.append({"spdxElementId": layer_id, "relationshipType": "CONTAINS", "relatedSpdxElement": spdx_id})
    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": f"impact-ai-lambda-nodejs-{ARCHITECTURES[arch]}-{version}",
        "documentNamespace": f"{python_layer.PROJECT_URL}/lambda/nodejs/{ARCHITECTURES[arch]}/{version}/{sha256}",
        "creationInfo": {"created": created, "creators": ["Tool: lambda/build_nodejs_layer.py"]},
        "packages": packages,
        "relationships": relationships,
    }


def render(report: dict) -> str:
    def mib(value: int) -> str:
        return f"{value / MIB:.1f} MiB"

    rows = [
        f"| {layer['architecture']} | {mib(layer['zippedBytes'])} | {mib(layer['unzippedBytes'])} | "
        f"{mib(layer['roomLeftBytes'])} |"
        for layer in report["layers"]
    ]
    environment = report["environment"]
    variables = "\n".join(
        f"| `{row['name']}`{' (provisional)' if row.get('provisional') else ''} | {row['valueBytes']} | "
        f"{row['bytes']} |"
        for row in environment["rows"]
    )
    limits = report["limits"]
    return (
        f"# The Node.js layer for AWS Lambda, {report['version']}\n\n"
        f"One archive per architecture, for Node.js {' and '.join(report['nodejs'])}. Lambda allows {limits['layers']} "
        f"layers and {mib(limits['unzippedBytes'])} unpacked for a function and all its layers together, and "
        f"{mib(limits['zippedBytes'])} for an archive uploaded directly. The room left is what the function's own code "
        "and its other layers can take beside this one.\n\n"
        "| Architecture | Archive | Unpacked | Room left |\n|---|---|---|---|\n"
        + "\n".join(rows)
        + "\n\n## Environment variables a function's change adds\n\n"
        f"At most {environment['bytes']} bytes of Lambda's {limits['environmentBytes']} (budget "
        f"{environment['budgetBytes']}), counting each value at the longest it may be.\n\n"
        "| Variable | Value bytes | Bytes |\n|---|---|---|\n"
        + variables
        + "\n"
        + (
            "\nA provisional variable is not for a customer's function yet: lambda/environment.json says why.\n"
            if any(row.get("provisional") for row in environment["rows"])
            else ""
        )
    )


def build(arch: str, out: Path, *, version: str, created: str) -> dict:
    with tempfile.TemporaryDirectory() as scratch:
        payload = assemble(Path(scratch) / "payload", version=version, scratch=Path(scratch))
        tree = lay_out(payload, Path(scratch) / "layer", arch=arch, version=version)
        archive = out / archive_name(arch)
        python_layer.write_zip(tree, archive)
        index = json.loads((tree / PREFIX / "licenses" / "nodejs" / "index.json").read_text())
    problems = check(archive)
    if problems:
        raise SystemExit(f"{archive}: {'; '.join(problems)}")
    found = sizes(archive)
    found["architecture"] = ARCHITECTURES[arch]
    document = sbom(index, version=version, arch=arch, archive=archive.name, sha256=found["sha256"], created=created)
    archive.with_suffix(".spdx.json").write_text(json.dumps(document, indent=2) + "\n")
    archive.with_name(archive.name + ".sha256").write_text(f"{found['sha256']}  {archive.name}\n")
    return found


def report_for(layers: list[dict], manifest: dict, *, version: str) -> dict:
    total, rows = python_layer.environment_bytes(manifest)
    return {
        "schema": "impact.lambda.sizes.v1",
        "runtime": "nodejs",
        "version": version,
        "nodejs": list(NODE_VERSIONS),
        "limits": LIMITS,
        "layers": layers,
        "environment": {"bytes": total, "budgetBytes": manifest["budgetBytes"], "rows": rows},
        "ok": total <= manifest["budgetBytes"]
        and all(layer["unzippedBytes"] < LIMITS["unzippedBytes"] for layer in layers)
        and all(layer["zippedBytes"] < LIMITS["zippedBytes"] for layer in layers),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--arch", default="amd64,arm64", help="comma-separated: amd64, arm64")
    parser.add_argument("--version", default="0.0.0+dev")
    args = parser.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    created = python_layer.created_time()
    layers = [build(arch, args.out, version=args.version, created=created) for arch in args.arch.split(",")]
    manifest = json.loads((LAMBDA_DIR / "environment.json").read_text())
    report = report_for(layers, manifest, version=args.version)
    (args.out / "sizes-nodejs.json").write_text(json.dumps(report, indent=2) + "\n")
    (args.out / "SIZES-nodejs.md").write_text(render(report))
    for layer in layers:
        print(
            f"{layer['archive']}: {layer['zippedBytes'] / MIB:.1f} MiB, {layer['unzippedBytes'] / MIB:.1f} MiB "
            f"unpacked, {layer['files']} files",
            file=sys.stderr,
        )
    print(f"environment: at most {report['environment']['bytes']} bytes of {manifest['budgetBytes']}", file=sys.stderr)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

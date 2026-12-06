# SPDX-License-Identifier: Apache-2.0

"""The Node.js layer's archive (lambda/build_nodejs_layer.py): its layout, that it is the same for the same inputs, its
SBOM, the size report against Lambda's limits, and that it shares one wrapper with the Python layer."""

from __future__ import annotations

import importlib.util
import json
import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]


def load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


sys.path.insert(0, str(ROOT / "lambda"))
build = load("build_nodejs_layer", ROOT / "lambda" / "build_nodejs_layer.py")
python_layer = sys.modules["build_layer"]
check_internal = load("check_internal_details", ROOT / "scripts" / "check_internal_details.py")


def fake_payload(tmp: Path) -> Path:
    """What assemble_payload.mjs leaves: the payload and the licenses of what it holds."""
    payload = tmp / "payload"
    root = payload / "autoinstrumentation"
    (root / "impact").mkdir(parents=True)
    for name in (
        "autoinstrumentation.js",
        "qualification.json",
        "impact/aws-lambda.js",
        "impact/aws-secret.js",
        "impact/version.js",
    ):
        (root / name).write_text(f"// {name}\n")
        (root / name).chmod(0o444)  # the payload's modes are read-only; the layer's are its own
    licenses = payload / "licenses" / "nodejs"
    licenses.mkdir(parents=True)
    index = [
        {"name": "@opentelemetry/api", "version": "1.10.0", "license": "Apache-2.0", "authors": [], "files": []},
        {"name": "shimmer", "version": "1.2.1", "license": "BSD-2-Clause", "authors": [], "files": []},
        {"name": "odd", "version": "1.0", "license": "Some License, see file", "authors": [], "files": []},
    ]
    (licenses / "index.json").write_text(json.dumps(index))
    return payload


@pytest.fixture
def tree(tmp_path):
    return build.lay_out(fake_payload(tmp_path), tmp_path / "layer", arch="arm64", version="1.2.3")


def test_the_layer_is_laid_out_as_lambda_extracts_it_into_opt(tree, tmp_path):
    archive = tmp_path / "out" / build.archive_name("arm64")
    python_layer.write_zip(tree, archive)
    assert archive.name == "impact-ai-nodejs-arm64.zip"
    with zipfile.ZipFile(archive) as layer:
        infos = {info.filename: info for info in layer.infolist()}
        assert (infos["impact-ai-instrument"].external_attr >> 16) & 0o777 == 0o755
        assert (infos["impact-ai/nodejs/impact/aws-lambda.js"].external_attr >> 16) & 0o777 == 0o644
        assert layer.read("impact-ai/lambda/start.js") == (ROOT / "lambda" / "start.js").read_bytes()
        assert layer.read("impact-ai/lambda/handler.mjs") == (ROOT / "lambda" / "handler.mjs").read_bytes()
        assert layer.read("impact-ai/licenses/LICENSE") == (ROOT / "LICENSE").read_bytes()
        assert json.loads(layer.read("impact-ai/layer-nodejs.json")) == {
            "schema": "impact.lambda.layer.v1",
            "runtime": "nodejs",
            "version": "1.2.3",
            "architecture": "arm64",
            "nodejs": ["22.x", "24.x"],
            "wrapper": "/opt/impact-ai-instrument",
        }
        # Nothing in /opt/nodejs, which Lambda puts on every function's module path.
        assert {name.split("/")[0] for name in infos} == {"impact-ai-instrument", "impact-ai"}
    assert build.check(archive) == []


def test_the_two_layers_share_one_wrapper_and_no_other_file(tree, tmp_path):
    """Both layers can be attached to one function: the wrapper is the same bytes, and every other path differs."""
    python_files = {
        "impact-ai/lambda/sitecustomize.py",
        "impact-ai/python/impact_instrumentation/aws_lambda.py",
        "impact-ai/layer.json",
        "impact-ai/licenses/LICENSE",
        "impact-ai/licenses/NOTICE",
    }
    node_files = {str(p.relative_to(tree)) for p in tree.rglob("*") if p.is_file()}
    # LICENSE and NOTICE are the same bytes in both layers, so whichever wins when both are attached says the same.
    assert (node_files & python_files) == {
        "impact-ai/licenses/LICENSE",
        "impact-ai/licenses/NOTICE",
    }
    assert (tree / "impact-ai-instrument").read_bytes() == (ROOT / "lambda" / "impact-ai-instrument").read_bytes()
    assert not any(
        name.startswith("impact-ai/python") or name == "impact-ai/lambda/sitecustomize.py" for name in node_files
    )


def test_the_archive_is_the_same_for_the_same_inputs(tree, tmp_path):
    first, second = tmp_path / "a.zip", tmp_path / "b.zip"
    python_layer.write_zip(tree, first)
    (tree / "impact-ai" / "layer-nodejs.json").touch()  # a new time on a file changes nothing
    python_layer.write_zip(tree, second)
    assert first.read_bytes() == second.read_bytes()


def test_a_layer_without_its_wrapper_or_handler_fails_the_check(tree, tmp_path):
    (tree / "impact-ai-instrument").chmod(0o644)
    (tree / "impact-ai" / "lambda" / "handler.mjs").unlink()
    (tree / "nodejs").mkdir()
    (tree / "nodejs" / "stray.js").write_text("")
    archive = tmp_path / "bad.zip"
    python_layer.write_zip(tree, archive)
    assert build.check(archive) == [
        "impact-ai-instrument is not executable",
        "no impact-ai/lambda/handler.mjs",
        "files outside impact-ai/ and the wrapper: ['nodejs']",
    ]


def test_a_layer_with_another_wrapper_fails_the_check(tree, tmp_path):
    (tree / "impact-ai-instrument").write_text('#!/bin/sh\nexec "$@"\n')
    (tree / "impact-ai-instrument").chmod(0o755)
    archive = tmp_path / "other.zip"
    python_layer.write_zip(tree, archive)
    assert build.check(archive) == ["impact-ai-instrument is not the wrapper of lambda/"]


def test_the_sbom_names_every_package_by_name_version_and_purl(tree, tmp_path):
    index = json.loads((tree / "impact-ai" / "licenses" / "nodejs" / "index.json").read_text())
    document = build.sbom(
        index,
        version="1.2.3",
        arch="arm64",
        archive="impact-ai-nodejs-arm64.zip",
        sha256="ab" * 32,
        created="2026-11-26T00:00:00Z",
    )
    assert document["spdxVersion"] == "SPDX-2.3"
    layer, *packages = document["packages"]
    assert layer["checksums"] == [{"algorithm": "SHA256", "checksumValue": "ab" * 32}]
    purls = {p["name"]: p["externalRefs"][0]["referenceLocator"] for p in packages}
    assert purls["@opentelemetry/api"] == "pkg:npm/%40opentelemetry/api@1.10.0"
    assert purls["shimmer"] == "pkg:npm/shimmer@1.2.1"
    licenses = {p["name"]: p["licenseDeclared"] for p in packages}
    assert licenses == {"@opentelemetry/api": "Apache-2.0", "shimmer": "BSD-2-Clause", "odd": "NOASSERTION"}
    assert len(document["relationships"]) == 1 + len(packages)


def test_the_size_report_holds_each_archive_against_lambdas_limits(tree, tmp_path):
    archive = tmp_path / "out" / build.archive_name("arm64")
    python_layer.write_zip(tree, archive)
    found = build.sizes(archive)
    found["architecture"] = "arm64"
    manifest = json.loads((ROOT / "lambda" / "environment.json").read_text())
    report = build.report_for([found], manifest, version="1.2.3")
    assert report["ok"] is True
    assert found["roomLeftBytes"] == build.LIMITS["unzippedBytes"] - found["unzippedBytes"]
    assert "Node.js 22.x and 24.x" in build.render(report)
    report["layers"][0]["unzippedBytes"] = build.LIMITS["unzippedBytes"]
    assert build.report_for(report["layers"], manifest, version="1.2.3")["ok"] is False


def test_nothing_internal_reaches_the_archive(tree, tmp_path):
    archive = tmp_path / "clean.zip"
    python_layer.write_zip(tree, archive)
    assert check_internal.scan_zip(archive) == []

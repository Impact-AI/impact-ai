# SPDX-License-Identifier: Apache-2.0

"""The reporter as static binaries for `reporter exchange-aws` (scripts/build-reporter-binaries.sh): one file per
system and architecture under the names the key command downloads, built the same way twice, and the one of this
machine starts."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "build-reporter-binaries.sh"
ALL = ("reporter-linux-amd64", "reporter-linux-arm64", "reporter-darwin-amd64", "reporter-darwin-arm64")

pytestmark = pytest.mark.skipif(shutil.which("go") is None, reason="the Go toolchain of mise.toml is not on the PATH")


def build(out: Path, version: str = "9.9.9", **env: str) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603 - the script under test
        ["bash", str(SCRIPT), version, str(out)],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, **env},
    )


def test_a_release_has_a_binary_for_each_system_and_architecture_the_command_names(tmp_path):
    result = build(tmp_path / "all")
    assert result.returncode == 0, result.stderr
    assert tuple(sorted(p.name for p in (tmp_path / "all").iterdir())) == tuple(
        sorted([*ALL, *(f"{name}.spdx.json" for name in ALL)])
    )
    heads = {name: (tmp_path / "all" / name).read_bytes()[:4] for name in ALL}
    assert heads["reporter-linux-amd64"] == heads["reporter-linux-arm64"] == b"\x7fELF"
    assert heads["reporter-darwin-amd64"] == heads["reporter-darwin-arm64"] == b"\xcf\xfa\xed\xfe"  # 64-bit Mach-O


def test_the_same_source_builds_the_same_files_wherever_it_is_built_to(tmp_path):
    first, second = tmp_path / "one", tmp_path / "two" / "deeper"
    for out in (first, second):
        assert build(out, REPORTER_TARGETS="linux/amd64 darwin/arm64").returncode == 0
    for name in ("reporter-linux-amd64", "reporter-darwin-arm64"):
        assert (
            hashlib.sha256((first / name).read_bytes()).hexdigest()
            == hashlib.sha256((second / name).read_bytes()).hexdigest()
        )


def test_the_build_leaves_no_path_of_this_machine_in_the_binary(tmp_path):
    assert build(tmp_path, REPORTER_TARGETS="linux/amd64").returncode == 0
    assert str(ROOT).encode() not in (tmp_path / "reporter-linux-amd64").read_bytes()


def test_the_binary_of_this_machine_names_the_version_it_was_built_for(tmp_path):
    result = build(tmp_path, "0.4.0", REPORTER_TARGETS="linux/amd64")
    assert result.returncode == 0, result.stderr
    if os.uname().sysname == "Linux" and os.uname().machine in ("x86_64", "amd64"):
        said = subprocess.run(  # noqa: S603
            [str(tmp_path / "reporter-linux-amd64"), "-version"], capture_output=True, text=True, check=True
        )  # noqa: S603
        assert said.stdout.strip() == "impact-reporter 0.4.0"


def test_a_version_that_is_not_one_stops_the_build_before_anything_is_written(tmp_path):
    result = build(tmp_path / "out", "latest")
    assert result.returncode != 0 and "is not a version" in result.stderr
    assert not list((tmp_path / "out").glob("reporter-*"))


def test_each_binary_has_a_bill_of_materials_of_what_go_linked_into_it(tmp_path):
    assert build(tmp_path, REPORTER_TARGETS="linux/amd64").returncode == 0
    binary = tmp_path / "reporter-linux-amd64"
    document = json.loads((tmp_path / "reporter-linux-amd64.spdx.json").read_text())
    assert document["spdxVersion"] == "SPDX-2.3" and document["name"] == "reporter-linux-amd64-9.9.9"
    root, *modules = document["packages"]
    assert root["name"] == "reporter-linux-amd64" and root["versionInfo"] == "9.9.9"
    assert root["checksums"] == [
        {"algorithm": "SHA256", "checksumValue": hashlib.sha256(binary.read_bytes()).hexdigest()}
    ]
    purls = [module["externalRefs"][0]["referenceLocator"] for module in modules]
    assert purls[0].startswith("pkg:golang/stdlib@v1.") and purls[1].endswith("/reporter@9.9.9")
    assert {r["relatedSpdxElement"] for r in document["relationships"] if r["relationshipType"] == "CONTAINS"} == {
        module["SPDXID"] for module in modules
    }

# SPDX-License-Identifier: Apache-2.0

"""scripts/publish-lambda-layer.sh publishes only what a signed release carries, and only when told to.

It runs here in a copy of the scripts with cosign, aws and gh replaced by stand-ins that write down how they were
called: nothing reaches a real AWS account.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
REPOSITORY = "Impact-AI/impact-ai"
ARCHS = ("x86_64", "arm64")
ARN = "arn:aws:lambda:eu-west-1:111122223333:layer:impact-ai-python-x86_64:7"
COSIGN = '#!/bin/sh\necho "cosign $*" >>"$CALLS"\nexit "${COSIGN_EXIT:-0}"\n'
GH = '#!/bin/sh\necho "gh $*" >>"$CALLS"\nexit 0\n'
AWS = """#!/bin/sh
echo "aws $*" >>"$CALLS"
case "$*" in
  "sts get-caller-identity"*) echo 111122223333 ;;
  "lambda publish-layer-version"*) printf '{"LayerVersionArn": "%s"}\\n' "$ARN" ;;
esac
exit 0
"""


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    root = tmp_path / "repository"
    (root / "scripts").mkdir(parents=True)
    for name in ("publish-lambda-layer.sh", "names.sh"):
        shutil.copy2(ROOT / "scripts" / name, root / "scripts" / name)
    files = root / "release-files"
    files.mkdir()
    for language in ("python", "nodejs"):
        for arch in ARCHS:
            (files / f"impact-ai-{language}-{arch}.zip").write_bytes(f"{language} layer {arch}".encode())
    sums = "".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in sorted(files.glob("*.zip")))
    (files / "SHA256SUMS").write_text(sums)
    (files / "SHA256SUMS.sigstore.json").write_text("{}")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in (("cosign", COSIGN), ("aws", AWS), ("gh", GH)):
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    return root


def environment(tree: Path, **env: str) -> dict[str, str]:
    path = f"{tree.parent / 'bin'}{os.pathsep}{os.environ['PATH']}"
    return {**os.environ, "PATH": path, "CALLS": str(tree.parent / "calls"), "ARN": ARN, **env}


def run(tree: Path, *args: str, **env: str) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603
        ["bash", str(tree / "scripts" / "publish-lambda-layer.sh"), "--files", str(tree / "release-files"), *args],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        env=environment(tree, **env),
    )  # fmt: skip


def calls(tree: Path) -> list[str]:
    path = tree.parent / "calls"
    return path.read_text().splitlines() if path.exists() else []


def test_without_apply_it_verifies_the_files_and_runs_nothing_in_aws(tree):
    result = run(tree, "--version", "0.4.0", "--regions", "eu-west-1,us-east-1")
    assert result.returncode == 0, result.stderr
    assert [c for c in calls(tree) if c.startswith("aws ")] == []
    # two regions, two languages, two architectures
    assert result.stdout.count("would run: aws lambda publish-layer-version") == 8
    assert "dry run: nothing is published" in result.stdout
    identity = f"https://github.com/{REPOSITORY}/.github/workflows/release.yml@refs/tags/v0.4.0"
    assert any(c.startswith("cosign verify-blob ") and f"--certificate-identity {identity}" in c for c in calls(tree))


def test_apply_publishes_each_layer_and_architecture_in_each_region_for_the_runtimes_it_is_built_for(tree):
    result = run(tree, "--version", "v0.4.0", "--regions", "eu-west-1,us-east-1", "--apply")
    assert result.returncode == 0, result.stderr
    published = [c for c in calls(tree) if c.startswith("aws lambda publish-layer-version")]
    assert len(published) == 8
    runtimes = {
        "python": "--compatible-runtimes python3.11 python3.12 python3.13 python3.14",
        "nodejs": "--compatible-runtimes nodejs22.x nodejs24.x",
    }
    for language, compatible in runtimes.items():
        for arch in ARCHS:
            mine = [
                c
                for c in published
                if f"--layer-name impact-ai-{language}-{arch}" in c and f"--compatible-architectures {arch}" in c
            ]
            assert len(mine) == 2, (language, arch)
            assert all(compatible in c for c in mine)
            assert all("fileb://" in c and f"impact-ai-{language}-{arch}.zip" in c for c in mine)
    assert all("--license-info Apache-2.0" in c for c in published)
    assert "aws sts get-caller-identity --query Account --output text" in calls(tree)
    assert "publishing to AWS account 111122223333" in result.stdout
    assert not [c for c in calls(tree) if "add-layer-version-permission" in c], "private unless --public"
    versions = json.loads((tree / "release-files" / "layer-versions.json").read_text())
    assert len(versions) == 8 and versions[0]["arn"].endswith(":7") and versions[0]["version"] == "0.4.0"


def test_public_adds_the_permission_for_every_account_only_when_asked(tree):
    assert run(tree, "--version", "0.4.0", "--regions", "eu-west-1", "--apply", "--public").returncode == 0
    permissions = [c for c in calls(tree) if "add-layer-version-permission" in c]
    assert len(permissions) == 4  # one region, two languages, two architectures
    assert all(
        "--version-number 7" in c and "--principal *" in c and "--action lambda:GetLayerVersion" in c
        for c in permissions
    )


def test_a_signature_that_does_not_verify_stops_it_before_aws(tree):
    result = run(tree, "--version", "0.4.0", "--regions", "eu-west-1", "--apply", COSIGN_EXIT="1")
    assert result.returncode != 0
    assert [c for c in calls(tree) if c.startswith("aws ")] == []


@pytest.mark.parametrize("archive", ["impact-ai-python-arm64.zip", "impact-ai-nodejs-x86_64.zip"])
def test_an_archive_that_is_not_what_was_signed_stops_it(tree, archive):
    (tree / "release-files" / archive).write_bytes(b"tampered")
    result = run(tree, "--version", "0.4.0", "--regions", "eu-west-1", "--apply")
    assert result.returncode != 0
    assert [c for c in calls(tree) if c.startswith("aws ")] == []


def test_an_archive_the_signed_list_does_not_name_is_not_published(tree):
    sums = tree / "release-files" / "SHA256SUMS"
    sums.write_text("".join(line for line in sums.read_text().splitlines(keepends=True) if "arm64" not in line))
    result = run(tree, "--version", "0.4.0", "--regions", "eu-west-1", "--apply")
    assert result.returncode != 0 and "impact-ai-python-arm64.zip is not listed in SHA256SUMS" in result.stderr
    assert [c for c in calls(tree) if c.startswith("aws ")] == []


@pytest.mark.parametrize(
    "args",
    [["--regions", "eu-west-1"], ["--version", "0.4.0"], ["--version", "latest", "--regions", "eu-west-1"],
     ["--version", "0.4.0", "--regions", "eu-west-1;rm"], ["--version", "0.4.0", "--regions", "eu-west-1", "--oops"]],
)  # fmt: skip
def test_bad_arguments_are_refused_before_anything_runs(tree, args):
    result = run(tree, *args)
    assert result.returncode != 0
    assert calls(tree) == []


def test_it_downloads_the_release_files_when_it_is_not_given_them(tree):
    shutil.rmtree(tree / "release-files")
    result = subprocess.run(  # noqa: S603
        ["bash", str(tree / "scripts" / "publish-lambda-layer.sh"), "--version", "0.4.0", "--regions", "eu-west-1"],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        cwd=tree,
        env=environment(tree),
    )  # fmt: skip
    assert any(c.startswith(f"gh release download v0.4.0 --repo {REPOSITORY}") for c in calls(tree))
    assert result.returncode != 0, "the stand-in downloads nothing, so there is nothing signed to publish"

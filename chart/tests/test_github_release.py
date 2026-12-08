# SPDX-License-Identifier: Apache-2.0

"""The GitHub release of a version: its notes come from CHANGELOG.md, its files are the chart, the bills of materials,
LICENSE and NOTICE with SHA256SUMS and its signature, and it is published from a draft, as the repository's Latest
release unless it is a pre-release.

scripts/github-release.sh runs here in a copy of the scripts it needs, with cosign and gh replaced by stand-ins that
write down how they were called; scripts/release_notes.py runs as it is.
"""

from __future__ import annotations

import fnmatch
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ("github-release.sh", "release_notes.py", "lib.sh", "names.sh")
REPOSITORY = "Impact-AI/impact-ai"
LAYERS = ("x86_64", "arm64")  # the Lambda layer's architectures, as Lambda names them
HOSTS = ("x86_64", "aarch64")  # the host package's, as uname -m names them
REPORTERS = (
    "linux-amd64",
    "linux-arm64",
    "darwin-amd64",
    "darwin-arm64",
)  # reporter-<os>-<arch>, the key command's binaries
DIGEST = "sha256:" + "a" * 64
CHANGELOG = """# Changelog

## [Unreleased]

## [0.3.0] - 2026-11-14

### Added

- Something new.

## [0.3.0-rc1] - 2026-11-05

### Fixed

- Something old.
"""
COSIGN = """#!/bin/sh
echo "cosign $*" >>"$CALLS"
if [ "$1" = sign-blob ]; then
  while [ $# -gt 0 ]; do
    if [ "$1" = --bundle ]; then echo '{"bundle": true}' >"$2"; fi
    shift
  done
fi
exit 0
"""
GH = """#!/bin/sh
echo "gh $*" >>"$CALLS"
exit 0
"""


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    """A copy of what the script reads: the scripts, LICENSE, NOTICE, CHANGELOG.md and what make release wrote."""
    root = tmp_path / "repository"
    (root / "scripts").mkdir(parents=True)
    for name in SCRIPTS:
        shutil.copy2(ROOT / "scripts" / name, root / "scripts" / name)
    (root / "LICENSE").write_text("License\n")
    (root / "NOTICE").write_text("Notice\n")
    (root / "CHANGELOG.md").write_text(CHANGELOG)
    release = root / "build" / "release"
    release.mkdir(parents=True)
    for number in ("0.3.0", "0.3.0-rc1"):
        (release / f"impact-ai-{number}.tgz").write_bytes(b"chart " + number.encode())
    (release / "chart.name").write_text("ghcr.io/impact-ai/charts/impact-ai\n")
    (release / "chart.digest").write_text(DIGEST + "\n")
    for key, image in (
        ("python", "autoinstrumentation-python"),
        ("nodejs", "autoinstrumentation-nodejs"),
        ("reporter", "kubernetes-reporter"),
    ):
        (release / f"{key}.name").write_text(f"ghcr.io/impact-ai/{image}\n")
        (release / f"{key}.digest").write_text(DIGEST + "\n")
        for arch in ("amd64", "arm64"):
            (release / f"{key}-{arch}.spdx.json").write_text(f'{{"name": "{image} {arch}"}}\n')
    (release / "lambda").mkdir()
    for language in ("python", "nodejs"):
        for arch in LAYERS:
            (release / "lambda" / f"impact-ai-{language}-{arch}.zip").write_bytes(f"{language} layer {arch}".encode())
            (release / "lambda" / f"impact-ai-{language}-{arch}.spdx.json").write_text(
                f'{{"name": "{language} {arch}"}}\n'
            )
    (release / "host").mkdir()
    for number in ("0.3.0", "0.3.0-rc1"):
        for arch in HOSTS:
            package = release / "host" / f"impact-ai-host-{number}-{arch}.tar.gz"
            package.write_bytes(f"host {number} {arch}".encode())
            package.with_name(package.name + ".spdx.json").write_text(f'{{"name": "host {arch}"}}\n')
    (release / "reporter").mkdir()
    for system in REPORTERS:
        (release / "reporter" / f"reporter-{system}").write_bytes(b"reporter " + system.encode())
        (release / "reporter" / f"reporter-{system}.spdx.json").write_text(f'{{"name": "reporter {system}"}}\n')
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in (("cosign", COSIGN), ("gh", GH)):
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o755)
    return root


def run(tree: Path, *args: str, **env: str) -> subprocess.CompletedProcess:
    environment = {
        **os.environ,
        "PATH": f"{tree.parent / 'bin'}{os.pathsep}{os.environ['PATH']}",
        "CALLS": str(tree.parent / "calls"),
        "GITHUB_REPOSITORY": REPOSITORY,
        "ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.test",  # keyless, as in the release workflow
        **env,
    }
    environment.pop("COSIGN_KEY", None)
    return subprocess.run(  # noqa: S603
        ["bash", str(tree / "scripts" / "github-release.sh"), *args],  # noqa: S607
        capture_output=True,
        text=True,
        env=environment,
        check=False,
    )


def calls(tree: Path) -> list[str]:
    path = tree.parent / "calls"
    return path.read_text().splitlines() if path.exists() else []


def test_prepare_lists_the_files_of_the_release_with_their_sha256_and_signs_the_list(tree):
    result = run(tree, "prepare", "v0.3.0")
    assert result.returncode == 0, result.stderr
    files = tree / "build" / "release" / "github"
    assert sorted(p.name for p in files.iterdir()) == sorted(
        [
            "impact-ai-0.3.0.tgz",
            *(
                f"{image}-0.3.0-linux-{arch}.spdx.json"
                for image in ("autoinstrumentation-python", "autoinstrumentation-nodejs", "kubernetes-reporter")
                for arch in ("amd64", "arm64")
            ),
            *(
                f"impact-ai-{language}-{arch}.{extension}"
                for language in ("python", "nodejs")
                for arch in LAYERS
                for extension in ("zip", "spdx.json")
            ),
            *(f"impact-ai-host-0.3.0-{arch}.tar.gz{extension}" for arch in HOSTS for extension in ("", ".spdx.json")),
            *(f"reporter-{system}{extension}" for system in REPORTERS for extension in ("", ".spdx.json")),
            "LICENSE",
            "NOTICE",
            "SHA256SUMS",
            "SHA256SUMS.sigstore.json",
        ]
    )
    sums = dict(reversed(line.split("  ", 1)) for line in (files / "SHA256SUMS").read_text().splitlines())
    assert set(sums) == {p.name for p in files.iterdir()} - {"SHA256SUMS", "SHA256SUMS.sigstore.json"}
    for name, digest in sums.items():
        assert hashlib.sha256((files / name).read_bytes()).hexdigest() == digest, name
    sign, verify = calls(tree)
    assert sign.startswith("cosign sign-blob --yes --bundle ") and sign.endswith("/SHA256SUMS")
    identity = f"https://github.com/{REPOSITORY}/.github/workflows/release.yml@refs/tags/v0.3.0"
    assert verify.startswith("cosign verify-blob ") and f"--certificate-identity {identity}" in verify


def test_the_notes_are_the_changelog_section_what_was_published_and_how_to_verify_it(tree):
    assert run(tree, "prepare", "0.3.0").returncode == 0
    notes = (tree / "build" / "release" / "NOTES.md").read_text()
    assert notes.startswith("### Added\n\n- Something new.\n")
    assert "Something old" not in notes and "Unreleased" not in notes
    assert f"`ghcr.io/impact-ai/autoinstrumentation-python:0.3.0@{DIGEST}`" in notes
    assert f"`oci://ghcr.io/impact-ai/charts/impact-ai` version `0.3.0`, `{DIGEST}`" in notes
    assert "release.yml@refs/tags/v0.3.0" in notes and "sha256sum --check --ignore-missing SHA256SUMS" in notes
    assert "Python layer for AWS Lambda" in notes and "impact-ai-python-arm64.zip" in notes
    assert "Reporter for the AWS key command" in notes and "`reporter-darwin-arm64`" in notes


def test_the_notes_name_every_route_the_release_attaches(tree):
    assert run(tree, "prepare", "0.3.0").returncode == 0
    notes = (tree / "build" / "release" / "NOTES.md").read_text()
    for name in ("impact-ai-nodejs-x86_64.zip", "impact-ai-host-0.3.0-aarch64.tar.gz", "reporter-linux-amd64"):
        assert name in notes, name
    assert "Node.js layer for AWS Lambda" in notes and "Host package for Linux virtual machines" in notes


def test_the_notes_list_the_java_and_dotnet_images_when_the_release_pushed_them(tree):
    release = tree / "build" / "release"
    for key, image in (("java", "autoinstrumentation-java"), ("dotnet", "autoinstrumentation-dotnet")):
        (release / f"{key}.name").write_text(f"ghcr.io/impact-ai/{image}\n")
        (release / f"{key}.digest").write_text(DIGEST + "\n")
        for arch in ("amd64", "arm64"):
            (release / f"{key}-{arch}.spdx.json").write_text("{}\n")
    assert run(tree, "prepare", "0.3.0", **{"RELEASE_JAVA": "1", "RELEASE_DOTNET": "1"}).returncode == 0
    notes = (release / "NOTES.md").read_text()
    for image in ("autoinstrumentation-java", "autoinstrumentation-dotnet"):
        assert f"`ghcr.io/impact-ai/{image}:0.3.0@{DIGEST}`" in notes
    names = {p.name for p in (release / "github").iterdir()}
    assert "autoinstrumentation-dotnet-0.3.0-linux-arm64.spdx.json" in names


@pytest.mark.parametrize("changelog", ["## [Unreleased]\n\n## [0.3.0]\n\n- Not dated.\n", "## [0.2.1] - 2026-11-04\n"])
def test_a_version_without_a_dated_changelog_section_is_not_released(tree, changelog):
    (tree / "CHANGELOG.md").write_text("# Changelog\n\n" + changelog)
    result = run(tree, "prepare", "0.3.0")
    assert result.returncode != 0
    assert "CHANGELOG.md has no dated section '## [0.3.0] - YYYY-MM-DD'" in result.stderr
    assert calls(tree) == [], "nothing is signed for a release without notes"


@pytest.mark.parametrize(
    ("version", "prerelease", "latest"), [("0.3.0", False, "--latest"), ("0.3.0-rc1", True, "--latest=false")]
)
def test_publish_makes_a_draft_with_the_files_then_publishes_it_as_latest_unless_a_prerelease(
    tree, version, prerelease, latest
):
    assert run(tree, "prepare", version).returncode == 0
    bundle = tree.parent / "attestation.json"
    bundle.write_text("{}\n")
    result = run(tree, "publish", version, PROVENANCE_BUNDLE=str(bundle))
    assert result.returncode == 0, result.stderr
    create, edit = calls(tree)[2:]
    assert create.startswith(f"gh release create v{version} --repo {REPOSITORY} --draft --verify-tag --title {version}")
    assert ("--prerelease" in create) is prerelease
    assert "/provenance.sigstore.json" in create and "/SHA256SUMS.sigstore.json" in create
    assert "--latest" not in create, "a draft cannot be Latest: the step that publishes it says whether it is"
    # Said, not left to GitHub's default: the release action's releases in the same repository are made with
    # --latest=false, and the repository's Latest has to be the kit's final version, never a pre-release.
    assert edit == f"gh release edit v{version} --repo {REPOSITORY} --draft=false {latest}"


def test_publish_refuses_files_that_were_not_prepared(tree):
    result = run(tree, "publish", "0.3.0")
    assert result.returncode != 0 and "run prepare first" in result.stderr
    assert calls(tree) == []


def test_release_notes_runs_alone_and_fails_without_a_section(tree):
    release = tree / "build" / "release"
    ok = subprocess.run(  # noqa: S603
        [
            sys.executable,
            str(ROOT / "scripts" / "release_notes.py"),
            "v0.3.0-rc1",
            str(release),
            "--changelog",
            str(tree / "CHANGELOG.md"),
            "--repository",
            REPOSITORY,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0 and ok.stdout.startswith("### Fixed\n\n- Something old.\n"), ok.stderr
    missing = subprocess.run(  # noqa: S603
        [
            sys.executable,
            str(ROOT / "scripts" / "release_notes.py"),
            "v9.9.9",
            str(release),
            "--changelog",
            str(tree / "CHANGELOG.md"),
            "--repository",
            REPOSITORY,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert missing.returncode == 1 and "no dated section '## [9.9.9]" in missing.stderr


def test_the_reporter_binaries_are_listed_in_the_signed_sha256sums_under_the_names_the_key_command_downloads(tree):
    assert run(tree, "prepare", "0.3.0").returncode == 0
    files = tree / "build" / "release" / "github"
    sums = dict(reversed(line.split("  ", 1)) for line in (files / "SHA256SUMS").read_text().splitlines())
    for system in REPORTERS:
        name = f"reporter-{system}"
        assert sums[name] == hashlib.sha256(f"reporter {system}".encode()).hexdigest()
        assert not (files / name).is_dir() and (files / name).read_bytes() == f"reporter {system}".encode()


def test_a_release_without_a_reporter_binary_is_not_prepared(tree):
    (tree / "build" / "release" / "reporter" / "reporter-darwin-arm64").unlink()
    result = run(tree, "prepare", "0.3.0")
    assert result.returncode != 0
    assert calls(tree) == [], "nothing is signed for a release that lacks one"


def uploaded(path: str, pattern: str) -> bool:
    """Whether actions/upload-artifact uploads a path for a pattern: in its globs a * never crosses a /."""
    parts, wanted = path.split("/"), pattern.split("/")
    return len(parts) == len(wanted) and all(map(fnmatch.fnmatchcase, parts, wanted))


def test_the_publish_job_hands_the_github_release_job_every_file_the_release_attaches(tree):
    # The github-release job has only what the publish job uploads: prepare has to succeed on that alone.
    workflow = yaml.safe_load((ROOT / ".github" / "workflows" / "release.yml").read_text())
    upload = next(step for step in workflow["jobs"]["publish"]["steps"] if "upload-artifact" in step.get("uses", ""))
    patterns = upload["with"]["path"].split()
    for path in list((tree / "build" / "release").rglob("*")):
        if path.is_file() and not any(uploaded(path.relative_to(tree).as_posix(), p) for p in patterns):
            path.unlink()
    result = run(tree, "prepare", "v0.3.0")
    assert result.returncode == 0, result.stderr

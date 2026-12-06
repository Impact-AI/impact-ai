# SPDX-License-Identifier: Apache-2.0

"""scripts/release-npm.sh: the setup command on npm as @impactai/setup at the release's version.

npm is a stand-in that writes down how it was called and plays the registry: what was published, its provenance, the
install a developer's npx makes. The script publishes only in the release workflow of the public repository, stamps the
release's version into a copy of setup/, sends a pre-release to the dist-tag next, never publishes a version twice, and
fails unless the package is on npm with npm's signature and the provenance of the run.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "release-npm.sh"
PUBLIC = "Impact-AI/impact-ai"
NPM = r"""#!/bin/sh
n=$(printf %03d "$(ls "$CALLS" | grep -c '[.]args$')")
printf '%s\n' "$@" >"$CALLS/$n.args"
pwd >"$CALLS/$n.cwd"
case "$1 $2" in
  "--version "*) echo "$FAKE_NPM_VERSION" ;;
  "view "*)
    [ -f "$REGISTRY/published" ] || { echo "npm error 404 Not Found" >&2; exit 1; }
    case "$3" in
      version) cat "$REGISTRY/published" ;;
      dist.attestations.provenance.predicateType) [ -n "$NO_PROVENANCE" ] || echo https://slsa.dev/provenance/v1 ;;
    esac ;;
  "pkg set") node -e 'const fs = require("fs"); const p = JSON.parse(fs.readFileSync("package.json"));
    p.version = process.argv[1].split("=")[1]; fs.writeFileSync("package.json", JSON.stringify(p))' "$3" ;;
  "publish "*) cp package.json "$REGISTRY/package.json"
    node -p 'require("./package.json").version' >"$REGISTRY/published" ;;
  "init "*) echo '{}' >package.json ;;
  "install "*) mkdir -p node_modules/.bin
    printf '#!/bin/sh\ncat "%s/published"\n' "$REGISTRY" >node_modules/.bin/impact-ai-setup
    chmod +x node_modules/.bin/impact-ai-setup ;;
  "audit signatures") exit "${AUDIT_EXIT:-0}" ;;
esac
"""


@pytest.fixture
def npm(tmp_path: Path) -> dict[str, Path]:
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "npm").write_text(NPM)
    (tools / "npm").chmod(0o755)
    for name in ("calls", "registry"):
        (tmp_path / name).mkdir()
    return {"tools": tools, "calls": tmp_path / "calls", "registry": tmp_path / "registry"}


def run(npm: dict[str, Path], **env: str | None) -> subprocess.CompletedProcess:
    environment = {**os.environ, "PATH": f"{npm['tools']}{os.pathsep}{os.environ['PATH']}", "CALLS": str(npm["calls"]),
                   "REGISTRY": str(npm["registry"]), "FAKE_NPM_VERSION": "11.19.1", "GITHUB_REPOSITORY": PUBLIC,
                   "VERSION": "v0.4.0", "NPM_WAIT_SECONDS": "0", "NPM_WAIT_ATTEMPTS": "2"}  # fmt: skip
    for name, value in env.items():
        if value is None:
            environment.pop(name, None)
        else:
            environment[name] = value
    return subprocess.run(  # noqa: S603
        ["bash", str(SCRIPT)],  # noqa: S607
        capture_output=True, text=True, env=environment, stdin=subprocess.DEVNULL, check=False,
    )  # fmt: skip


def calls(npm: dict[str, Path]) -> list[list[str]]:
    return [path.read_text().splitlines() for path in sorted(npm["calls"].glob("*.args"))]


def published(npm: dict[str, Path]) -> list[list[str]]:
    return [args for args in calls(npm) if args[0] == "publish"]


pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="the script reads setup/package.json with node")


@pytest.mark.parametrize(
    ("repository", "message"),
    [
        (None, "refusing to publish from outside GitHub Actions"),
        ("some-fork/development-copy", "refusing to publish from some-fork"),
    ],
    ids=["on a workstation", "in another repository"],
)  # fmt: skip
def test_it_publishes_from_the_release_workflow_of_the_public_repository_alone(npm, repository, message):
    result = run(npm, GITHUB_REPOSITORY=repository)
    assert result.returncode == 1 and message in result.stderr
    assert PUBLIC in result.stderr
    assert calls(npm) == [], "npm was not called"


@pytest.mark.parametrize("version", ["", "0.4", "v0.4.0.1", "v0.4.0 ", "latest", "v01.4.0"])
def test_a_version_that_is_not_a_release_tag_is_refused(npm, version):
    result = run(npm, VERSION=version)
    assert result.returncode == 1 and "is not vX.Y.Z" in result.stderr
    assert published(npm) == []


@pytest.mark.parametrize("old", ["10.9.2", "11.5.0", "11.4.9"])
def test_an_npm_older_than_trusted_publishing_is_refused_before_anything_is_published(npm, old):
    result = run(npm, FAKE_NPM_VERSION=old)
    assert result.returncode == 1 and "needs 11.5.1 or later" in result.stderr
    assert published(npm) == []


@pytest.mark.parametrize(("version", "tag"), [("v0.4.0", "latest"), ("v0.5.0-rc1", "next")])
def test_the_release_version_goes_to_npm_and_a_pre_release_to_next(npm, version, tag):
    result = run(npm, VERSION=version)
    assert result.returncode == 0, result.stdout + result.stderr
    assert published(npm) == [["publish", "--access", "public", "--tag", tag]]
    package = json.loads((npm["registry"] / "package.json").read_text())
    assert (package["name"], package["version"]) == ("@impactai/setup", version.removeprefix("v"))
    # the tree keeps its development version: the stamp is on a copy
    assert json.loads((ROOT / "setup" / "package.json").read_text())["version"] == "0.0.0-dev"
    (publish_cwd,) = [
        path.read_text().strip() for path in sorted(npm["calls"].glob("*.cwd"))
        if path.with_suffix(".args").read_text().startswith("publish")
    ]  # fmt: skip
    assert not publish_cwd.startswith(str(ROOT))
    assert ["audit", "signatures"] in calls(npm), "checked the way a developer's install is"
    assert f"is on npm (dist-tag {tag}), signed, with the provenance of this run" in result.stdout


def test_a_version_already_on_npm_is_checked_and_not_published_again(npm):
    (npm["registry"] / "published").write_text("0.4.0\n")
    result = run(npm)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "is on npm already" in result.stdout
    assert published(npm) == []
    assert ["audit", "signatures"] in calls(npm)


def test_a_package_without_provenance_fails_the_release(npm):
    result = run(npm, NO_PROVENANCE="1")
    assert result.returncode == 1 and "has no provenance on npm" in result.stderr


def test_a_package_whose_signature_does_not_verify_fails_the_release(npm):
    result = run(npm, AUDIT_EXIT="1")
    assert result.returncode == 1

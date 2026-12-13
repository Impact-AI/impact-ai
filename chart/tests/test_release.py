# SPDX-License-Identifier: Apache-2.0

"""The release stamps a copy of the chart with its version and the digests of the images it built (Python, Node.js and
the reporter); the uninstall steps in the README are the ones the script runs."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import yaml
from test_chart import CHART, CI_VALUES, helm

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import stamp_chart  # noqa: E402

PYTHON = "sha256:" + "1" * 64
REPORTER = "sha256:" + "2" * 64
NODEJS = "sha256:" + "3" * 64
JAVA = "sha256:" + "4" * 64
DOTNET = "sha256:" + "5" * 64


@pytest.fixture
def stamped(tmp_path):
    copy = tmp_path / "impact-ai"
    shutil.copytree(CHART, copy)
    stamp_chart.stamp(
        copy, "1.2.3", {"python": PYTHON, "reporter": REPORTER, "nodejs": NODEJS, "java": JAVA, "dotnet": DOTNET}
    )
    return copy


def test_stamping_sets_version_and_digests(stamped):
    chart = yaml.safe_load((stamped / "Chart.yaml").read_text())
    assert chart["version"] == chart["appVersion"] == "1.2.3"
    values = yaml.safe_load((stamped / "values.yaml").read_text())
    assert values["images"]["python"] == {
        "repository": "ghcr.io/impact-ai/autoinstrumentation-python",
        "tag": "1.2.3",
        "digest": PYTHON,
    }
    assert values["images"]["reporter"]["digest"] == REPORTER
    assert values["images"]["nodejs"] == {
        "repository": "ghcr.io/impact-ai/autoinstrumentation-nodejs",
        "tag": "1.2.3",
        "digest": NODEJS,
    }
    assert values["images"]["java"] == {
        "repository": "ghcr.io/impact-ai/autoinstrumentation-java",
        "tag": "1.2.3",
        "digest": JAVA,
    }
    assert values["images"]["dotnet"] == {
        "repository": "ghcr.io/impact-ai/autoinstrumentation-dotnet",
        "tag": "1.2.3",
        "digest": DOTNET,
    }
    # the upstream images keep the digests they were pinned with
    assert values["images"]["collector"]["digest"].startswith("sha256:28b6d")


def test_a_stamped_chart_installs_without_any_image_override(stamped):
    rendered = helm(
        "template", "impact-ai", str(stamped), "-n", "impact-ai", "--set-string", "product.id=p",
        "--set-string", "ingest.endpoint=https://ingest.example.test", "--set", "ingest.key=k", "--set",
        "cluster.uid=4e5622e7-f420-499c-9662-50af7f8a64b9",
    ).stdout  # fmt: skip
    assert f"ghcr.io/impact-ai/autoinstrumentation-python:1.2.3@{PYTHON}" in rendered
    assert f"ghcr.io/impact-ai/kubernetes-reporter:1.2.3@{REPORTER}" in rendered
    # the release wrote a Node.js image, so the Instrumentation injects Node.js too
    assert f"ghcr.io/impact-ai/autoinstrumentation-nodejs:1.2.3@{NODEJS}" in rendered
    # the release wrote a Java and a .NET image, so the Instrumentation injects them too
    assert f"ghcr.io/impact-ai/autoinstrumentation-java:1.2.3@{JAVA}" in rendered
    assert f"ghcr.io/impact-ai/autoinstrumentation-dotnet:1.2.3@{DOTNET}" in rendered


def test_a_chart_stamped_without_a_nodejs_image_injects_python_alone(tmp_path):
    copy = tmp_path / "impact-ai"
    shutil.copytree(CHART, copy)
    stamp_chart.stamp(copy, "1.2.3", {"python": PYTHON, "reporter": REPORTER})
    rendered = helm(
        "template", "impact-ai", str(copy), "-n", "impact-ai", "--set-string", "product.id=p",
        "--set-string", "ingest.endpoint=https://ingest.example.test", "--set", "ingest.key=k", "--set",
        "cluster.uid=4e5622e7-f420-499c-9662-50af7f8a64b9",
    ).stdout  # fmt: skip
    assert f"ghcr.io/impact-ai/autoinstrumentation-python:1.2.3@{PYTHON}" in rendered
    assert "autoinstrumentation-nodejs" not in rendered
    assert "autoinstrumentation-java" not in rendered and "autoinstrumentation-dotnet" not in rendered


def test_the_chart_as_committed_cannot_be_installed_by_accident():
    result = helm(
        "template", "impact-ai", str(CHART), "-n", "impact-ai", "--set-string", "product.id=p",
        "--set-string", "ingest.endpoint=https://ingest.example.test", "--set", "ingest.key=k", "--set",
        "cluster.uid=4e5622e7-f420-499c-9662-50af7f8a64b9", check=False,
    )  # fmt: skip
    assert result.returncode != 0
    assert "neither a tag nor a digest" in result.stderr


@pytest.mark.parametrize(
    ("version", "python", "message"),
    [
        ("v1.2.3", PYTHON, "semantic version"),
        ("1.2", PYTHON, "semantic version"),
        ("1.2.3", "sha256:abc", "not a sha256"),
    ],
)
def test_stamping_rejects_bad_input(tmp_path, version, python, message):
    copy = tmp_path / "impact-ai"
    shutil.copytree(CHART, copy)
    with pytest.raises(SystemExit, match=message):
        stamp_chart.stamp(copy, version, {"python": python, "reporter": REPORTER, "nodejs": NODEJS})


def test_stamping_points_the_readme_at_the_documents_of_the_release(stamped):
    # helm show readme and Artifact Hub show the chart README of the version installed: its links go to that tag
    main = stamp_chart.DOCUMENTS + "main/"
    links = (CHART / "README.md").read_text().count(main)
    assert links > 0
    readme = (stamped / "README.md").read_text()
    assert main not in readme and readme.count(stamp_chart.DOCUMENTS + "v1.2.3/") == links
    assert stamp_chart.DOCUMENTS == f"https://github.com/{bash('echo $RELEASE_REPOSITORY')}/blob/"


def test_stamping_twice_fails_instead_of_overwriting_a_release(stamped):
    with pytest.raises(SystemExit, match="no empty tag and digest"):
        stamp_chart.stamp(stamped, "1.2.4", {"python": PYTHON, "reporter": REPORTER, "nodejs": NODEJS})


def test_the_ci_values_are_not_part_of_the_package():
    ignore = (CHART / ".helmignore").read_text().split()
    assert "ci/" in ignore and "tests/" in ignore
    assert CI_VALUES.is_file()


def test_the_readme_shows_the_commands_the_uninstall_script_runs():
    readme = (CHART / "README.md").read_text()
    script = (ROOT / "scripts" / "uninstall-cluster-kit.sh").read_text()
    for needle in (
        "helm uninstall impact-ai --namespace impact-ai --wait",
        "kubectl delete namespace impact-ai --wait",
        # what comes off, for each language: the same text in the README and in the script
        '"instrumentation.opentelemetry.io/inject-python":null,"instrumentation.opentelemetry.io/otel-python-platform":null',
        '"instrumentation.opentelemetry.io/inject-dotnet":null,"instrumentation.opentelemetry.io/otel-dotnet-auto-runtime":null',
        "for language in python nodejs java dotnet; do",
        "inject-$language']=='impact-ai/impact'",
    ):
        assert needle in readme, needle
    for needle in (
        'helm uninstall "$RELEASE" --namespace "$NAMESPACE" --wait',
        '"instrumentation.opentelemetry.io/inject-python":null,"instrumentation.opentelemetry.io/otel-python-platform":null',
        '"instrumentation.opentelemetry.io/inject-dotnet":null,"instrumentation.opentelemetry.io/otel-dotnet-auto-runtime":null',
        "for language in python nodejs java dotnet; do",
        'inject-$language"',  # the annotation looked for, built from the language
        "=='$NAMESPACE/impact'",  # and only the kit's own value: this install's namespace and Instrumentation
    ):
        assert needle in script, needle
    # names the resource type it keeps
    assert (
        "What remains afterwards: **the Operator's resource definition `instrumentations.opentelemetry.io`**" in readme
    )


# Sentences that were in the README and stopped being true. A claim that comes back has to be true again first.
RETIRED = (
    "It never stops a workload",
    "registry down: new pods start",
    "Webhook, Operator or registry down",
    "no cluster-wide access to Secrets",
    "placement of the kit's pods",
    "or `--reuse-values`",
    "`helm upgrade` keeps them if you pass the same flags",
    "until then only Python is injected",
    "an inject-nodejs annotation does nothing",
    "the end-to-end suite runs each case below",
    "the kit injects Python only",
    "opentelemetry-collector-contrib",
    "(a Node.js workload that calls OpenAI or Anthropic the same way)",
    "that may make that one Secret and nothing else",
    "a pod create does not wait for it",
    "replaces the registry host of **every** image",
    "keeps its upstream address",
    "except the Operator's unused --collector-image argument",
    "Tolerations for every pod of the kit",
    "Labels a node must have to run any pod of the kit",
    "GitHub records the build provenance (SLSA) of all five",
    "GitHub records the build provenance of all four",
    "which the release publishes and the Instrumentation does not inject yet",
    "OpenShift: planned",
)


def test_the_documents_no_longer_say_what_stopped_being_true():
    # The chart README, the root README, the values and what describes them: each of these sentences was true once.
    texts = {
        name: " ".join((ROOT / name).read_text().split())
        for name in (
            "chart/impact-ai/README.md",
            "README.md",
            "chart/impact-ai/values.yaml",
            "chart/impact-ai/values.schema.json",
            *(path.relative_to(ROOT).as_posix() for path in sorted((ROOT / "docs").glob("*.md"))),
        )
    }
    found = [(name, sentence) for name, text in texts.items() for sentence in RETIRED if sentence in text]
    assert found == []


# The commands of "Verify what you install" are the ones scripts/verify-release.sh (make verify-release, and the last
# step of the release workflow) runs against the release it just made: what the README tells a customer to type is what
# the release was checked with.
VERIFY_COMMANDS = (
    "cosign verify-attestation --type spdxjson",
    "--certificate-oidc-issuer",
    "https://token.actions.githubusercontent.com",
    ".github/workflows/release.yml@refs/tags/",
    "gh attestation verify",
    "--signer-workflow",
    ".github/workflows/release.yml",
)


def test_the_readme_shows_the_commands_the_release_is_verified_with():
    readme = (CHART / "README.md").read_text()
    script = (ROOT / "scripts" / "verify-release.sh").read_text()
    for needle in VERIFY_COMMANDS:
        assert needle in readme, f"README: {needle}"
        assert needle in script, f"scripts/verify-release.sh: {needle}"
    assert 'cosign verify "$registry/charts/impact-ai@$digest" --certificate-identity "$identity"' in readme
    assert "Impact-AI/impact-ai/.github/workflows/release.yml" in readme
    assert 'cosign verify "$registry/autoinstrumentation-python@<digest>"' in readme
    assert "kit_images=(python nodejs java dotnet reporter)" in script  # every image the chart can carry
    assert 'for image in "${kit_images[@]}"; do' in script, "checked if there"
    assert 'published_image "$image"' in script, "and each is looked for under the name it is published under"


def released_images() -> list[str]:
    """The images a release in the public repository publishes: release_images of scripts/lib.sh, with RELEASE_JAVA and
    RELEASE_DOTNET as the release workflow sets them."""
    workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text()
    java = "1" if re.search(r"RELEASE_JAVA:\s*[\"']?1\b", workflow) else ""
    dotnet = "1" if re.search(r"RELEASE_DOTNET:\s*[\"']?1\b", workflow) else ""
    result = subprocess.run(  # noqa: S603 - bash with a fixed snippet
        ["bash", "-c", f"set -eu; source '{ROOT / 'scripts' / 'lib.sh'}'; release_images"],  # noqa: S607
        capture_output=True,
        text=True,
        check=True,
        env={"PATH": os.environ["PATH"], "RELEASE_JAVA": java, "RELEASE_DOTNET": dotnet, "CONTAINER": "docker"},
    )
    return result.stdout.split()


def listed(names: list[str]) -> str:
    """`a`, `b` and `c`: how the documents list the published images."""
    quoted = [f"`{name}`" for name in names]
    return ", ".join(quoted[:-1]) + " and " + quoted[-1]


def test_the_documents_list_as_published_exactly_the_images_the_release_workflow_publishes():
    # The chart README, SECURITY.md and the root README say which images a release signs and publishes. That is
    # release_images as the workflow runs it: python, nodejs and reporter, and java and dotnet only once the workflow
    # sets RELEASE_JAVA=1 and RELEASE_DOTNET=1 (in the change that also attests them).
    keys = released_images()
    published = listed([bash(f"published_image {key}") for key in keys])
    count = {3: "three", 4: "four", 5: "five"}[len(keys)]
    chart = " ".join((CHART / "README.md").read_text().split())
    assert f"The chart and the {count} images a release publishes, {published}," in chart
    assert f"GitHub records the build provenance (SLSA) of the chart and the {count} images" in chart
    assert f"What this repository publishes: the Helm chart `impact-ai` and the images {published} at" in " ".join(
        (ROOT / "SECURITY.md").read_text().split()
    )
    assert f"The chart and the images {published} are" in " ".join((ROOT / "README.md").read_text().split())
    workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text()
    provenance = re.findall(r"- name: Build provenance of the (\w+)", workflow)
    assert sorted(provenance) == sorted([*keys, "chart"]), "the workflow attests what the release publishes"
    if "java" not in keys:
        # and the documents say that the Java image is built here and not published, rather than leave it out
        for text in (chart, " ".join((ROOT / "SECURITY.md").read_text().split())):
            assert "`autoinstrumentation-java`" in text and "publish" in text
        assert "RELEASE_JAVA=1" in chart
    if "dotnet" not in keys:
        for text in (chart, " ".join((ROOT / "SECURITY.md").read_text().split())):
            assert "`autoinstrumentation-dotnet`" in text and "publish" in text
        assert "RELEASE_DOTNET=1" in chart


def test_the_compatibility_page_lists_what_the_latest_release_carries():
    """docs/compatibility.md, "What each release carries": the row of the version CHANGELOG.md dates last names exactly
    the images the release workflow publishes (released_images), the Lambda layer and the relay."""
    changelog = (ROOT / "CHANGELOG.md").read_text()
    latest = re.search(r"(?m)^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$", changelog).group(1)
    page = (ROOT / "docs" / "compatibility.md").read_text()
    rows = {
        cells[0]: cells
        for cells in (
            [c.strip() for c in line.strip("|").split("|")]
            for line in page.split("## What each release carries")[1].splitlines()
            if line.startswith("|")
        )  # noqa: E501
    }
    row = rows[latest]
    named = re.findall(r"`((?:autoinstrumentation|kubernetes)-[a-z]+)`", row[2])
    assert named == [bash(f"published_image {key}") for key in released_images()]
    assert f"`impact-ai` {latest}" == row[1]
    assert "x86_64" in row[3] and "arm64" in row[3] and "forward.enabled" in row[4]


def test_security_md_covers_every_image_the_release_signs_and_says_who_owns_the_others():
    security = " ".join((ROOT / "SECURITY.md").read_text().split())
    script = (ROOT / "scripts" / "verify-release.sh").read_text()
    signed = re.search(r"kit_images=\(([a-z ]+)\)", script).group(1).split()
    assert signed == ["python", "nodejs", "java", "dotnet", "reporter"]
    for image in signed:
        public = bash(f"published_image {image}")
        assert f"`{public}`" in security, f"SECURITY.md leaves out the {public} image"
    # the Operator and the collector are the OpenTelemetry project's images: a report about them goes there
    assert "OpenTelemetry project" in security and "report" in security.split("OpenTelemetry project")[0][-400:]
    assert "bump" in security


def release_guard_marker() -> str:
    """The text release.sh looks for in SECURITY.md before it builds or pushes anything."""
    return re.search(r"grep -n '([^']+)' SECURITY\.md", (ROOT / "scripts" / "release.sh").read_text()).group(1)


PUBLIC_REPOSITORY = "Impact-AI/impact-ai"


def run_release_in_a_copy(tmp_path: Path, security: str, **env: str | None) -> tuple[subprocess.CompletedProcess, Path]:
    """release.sh and the scripts it sources, in a directory of their own with this SECURITY.md, run the way the release
    workflow of the public repository runs it (GITHUB_REPOSITORY) unless `env` says otherwise (None takes a variable
    away). The check that follows the SECURITY.md guard is a stand-in that ends the run with its own exit code, and
    docker, helm, cosign and trivy only write down that they were called."""
    copy = tmp_path / "copy"
    shutil.copytree(ROOT / "scripts", copy / "scripts", ignore=shutil.ignore_patterns("__pycache__"))
    (copy / "SECURITY.md").write_text(security)
    (copy / "scripts" / "check_internal_details.py").write_text("import sys\nsys.exit(7)\n")
    tools = tmp_path / "bin"
    tools.mkdir()
    calls = tmp_path / "calls.log"
    for tool in ("docker", "helm", "cosign", "trivy"):
        stub = tools / tool
        stub.write_text(f'#!/bin/sh\necho "{tool} $*" >> "{calls}"\n')
        stub.chmod(0o755)
    result = subprocess.run(  # noqa: S603 - the script under test, in a copy
        ["bash", str(copy / "scripts" / "release.sh")],  # noqa: S607
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
        env={
            key: value
            for key, value in {
                "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                "GITHUB_REPOSITORY": PUBLIC_REPOSITORY,
                "REGISTRY": f"ghcr.io/{PUBLIC_REPOSITORY}",
                "VERSION": "v0.0.0",
                "REGISTRY_USER": "user",
                "REGISTRY_TOKEN": "token",
                "CONTAINER": "docker",
                "ALLOW_UNSIGNED": "1",
                **env,
            }.items()
            if value is not None
        },
    )
    return result, calls


def overhead_records(directory: Path, *, leave_out: str = "") -> Path:
    """A record of every workload of python/tests/overhead/combos.py, as the release's overhead jobs keep them."""
    sys.path.insert(0, str(ROOT / "python" / "tests" / "overhead"))
    from combos import all_combos  # noqa: PLC0415 - the test tree's own list of workloads

    directory.mkdir()
    for combo in all_combos():
        if combo.id == leave_out:
            continue
        record = {
            "id": combo.id,
            "runtime": combo.runtime,
            "version": combo.version,
            "server": combo.server,
            "library": combo.library,
            "rounds": 3,
            "calls": 300,
            "warmup": combo.warmup or 100,
            "machine": {"pinned": combo.runtime != "node", "cpus": None},
            "attempts": [{"ok": True}],
            "median": {"cpu_ms_per_call": 0.5, "memory_mib": 20.0, "start_s": 0.5},
            "init_copy_s": 0.2,
            "ok": True,
        }
        (directory / f"{combo.id}.json").write_text(json.dumps(record))
    return directory


def test_a_release_stamps_the_overhead_its_overhead_jobs_measured_and_measures_nothing_itself(tmp_path):
    result, calls, _ = rehearse_release(tmp_path, OVERHEAD_RECORDS=str(overhead_records(tmp_path / "records")))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "from the records of the release's overhead jobs" in result.stdout
    assert "== measure the overhead" not in result.stdout
    report = (tmp_path / "copy" / "build" / "release" / "overhead" / "OVERHEAD.md").read_text()
    assert report.startswith("# Overhead of the injected instrumentation, release 9.9.9")
    assert "| Worst, Java |" in report and "| Worst, .NET |" in report


def test_a_release_without_the_record_of_a_workload_stops_before_anything_is_pushed(tmp_path):
    records = overhead_records(tmp_path / "records", leave_out="java21-httpserver")
    result, calls, _ = rehearse_release(tmp_path, OVERHEAD_RECORDS=str(records))
    assert result.returncode != 0
    assert "no overhead record of java21-httpserver" in result.stderr
    assert not [call for call in calls if "--push" in call], "nothing was pushed"


def test_a_release_with_a_placeholder_in_security_md_stops_before_anything_is_pushed(tmp_path):
    marker = release_guard_marker()
    planted = (ROOT / "SECURITY.md").read_text() + f"\n* By e-mail: <contact {marker}>\n"
    result, calls = run_release_in_a_copy(tmp_path, planted)
    assert result.returncode == 1, result.stdout + result.stderr
    assert "SECURITY.md still has a placeholder" in result.stderr and f"<contact {marker}>" in result.stderr
    assert "== check SECURITY.md" in result.stdout, "the run got as far as the guard"
    assert "== check the source" not in result.stdout, "and no further"
    assert not calls.exists(), "no build, push or signature was started"


def test_the_same_release_gets_past_the_guard_when_security_md_has_no_placeholder(tmp_path):
    result, calls = run_release_in_a_copy(tmp_path, (ROOT / "SECURITY.md").read_text())
    assert result.returncode == 7, result.stdout + result.stderr  # the stand-in check, which follows the guard
    assert "== check the source and the chart for internal details" in result.stdout
    assert not calls.exists()


def test_security_md_has_no_placeholder_left():
    assert release_guard_marker() not in (ROOT / "SECURITY.md").read_text()


# A release is made in the public repository, by its release workflow, on a tree that scripts/publish-public.sh put
# there. A tag in the development repository starts the same workflow and would push the images under that
# organisation's name.
CLEAN = (ROOT / "SECURITY.md").read_text()
DEVELOPMENT_REPOSITORY = "some-fork/development-copy"  # a repository that does not exist


def test_a_release_outside_the_public_repository_stops_before_anything_is_built(tmp_path):
    result, calls = run_release_in_a_copy(tmp_path, CLEAN, GITHUB_REPOSITORY=DEVELOPMENT_REPOSITORY)
    assert result.returncode == 1, result.stdout + result.stderr
    assert f"refusing to release from {DEVELOPMENT_REPOSITORY}" in result.stderr
    # plain words: where a release is made, the route to it, and the way to rehearse
    assert PUBLIC_REPOSITORY in result.stderr and "scripts/publish-public.sh" in result.stderr
    assert "RELEASE_REHEARSAL=1" in result.stderr
    assert result.stdout == "", "no step was announced"
    assert not calls.exists(), "no build, push or signature was started"
    assert not (tmp_path / "copy" / "build").exists(), "not even the output directory was made"


def test_a_release_run_outside_github_actions_is_refused_too(tmp_path):
    result, calls = run_release_in_a_copy(tmp_path, CLEAN, GITHUB_REPOSITORY=None)
    assert result.returncode == 1 and "refusing to release from outside GitHub Actions" in result.stderr
    assert not calls.exists()


@pytest.mark.parametrize(
    "repository",
    [PUBLIC_REPOSITORY, "impact-ai/impact-ai", "IMPACT-AI/IMPACT-AI"],
)
def test_a_release_in_the_public_repository_gets_past_the_guard_whatever_the_case(tmp_path, repository):
    result, calls = run_release_in_a_copy(tmp_path, CLEAN, GITHUB_REPOSITORY=repository)
    assert result.returncode == 7, result.stdout + result.stderr  # the stand-in check, which follows the guards
    assert "== check the source and the chart for internal details" in result.stdout
    assert not calls.exists()


@pytest.mark.parametrize(
    "rehearsal",
    [{"RELEASE_REHEARSAL": "1"}, {"INSECURE_REGISTRY": "1"}],
    ids=["RELEASE_REHEARSAL=1", "a local registry (INSECURE_REGISTRY=1)"],
)
@pytest.mark.parametrize(
    "repository", [None, DEVELOPMENT_REPOSITORY], ids=["on a workstation", "in another repository"]
)
def test_a_rehearsal_elsewhere_gets_past_the_guard(tmp_path, repository, rehearsal):
    result, _ = run_release_in_a_copy(tmp_path, CLEAN, GITHUB_REPOSITORY=repository, **rehearsal)
    assert result.returncode == 7, result.stdout + result.stderr
    assert "== check the source and the chart for internal details" in result.stdout


@pytest.mark.parametrize("value", ["", "0", "yes", "true"])
def test_only_an_explicit_release_rehearsal_equal_to_1_lifts_the_guard(tmp_path, value):
    result, _ = run_release_in_a_copy(
        tmp_path, CLEAN, GITHUB_REPOSITORY=DEVELOPMENT_REPOSITORY, RELEASE_REHEARSAL=value
    )
    assert result.returncode == 1 and "refusing to release" in result.stderr


@pytest.mark.parametrize("public_tree", [False, True], ids=["development", "public"])
def test_the_repository_releases_are_made_in_is_the_one_the_other_scripts_name(tmp_path, monkeypatch, public_tree):
    if public_tree:
        for name in ("scripts/names.sh", "scripts/verify-release.sh", "chart/impact-ai/README.md"):
            target = tmp_path / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, target)
        monkeypatch.setitem(globals(), "ROOT", tmp_path)
        monkeypatch.setitem(globals(), "CHART", tmp_path / "chart" / "impact-ai")
    repository = bash('echo "$RELEASE_REPOSITORY"')
    assert repository == PUBLIC_REPOSITORY
    assert f"ghcr.io/{repository}" in (ROOT / "scripts" / "verify-release.sh").read_text()
    assert repository in (CHART / "README.md").read_text(), "and the signing identity of the chart README"


def bash(code: str, **env: str) -> str:
    """What a bash snippet prints after scripts/names.sh is sourced: the names a release publishes under."""
    result = subprocess.run(  # noqa: S603 - bash with test-controlled text
        ["bash", "-c", f"set -eu; source '{ROOT / 'scripts' / 'names.sh'}'; {code}"],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        env={"PATH": os.environ["PATH"], **env},
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def bash_fails(code: str, **env: str) -> str:
    result = subprocess.run(  # noqa: S603
        ["bash", "-c", f"set -eu; source '{ROOT / 'scripts' / 'names.sh'}'; {code}"],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        env={"PATH": os.environ["PATH"], **env},
    )
    assert result.returncode != 0, result.stdout
    return result.stderr


@pytest.mark.parametrize(
    ("registry", "root"),
    [
        (
            "ghcr.io/Impact-AI/impact-ai",
            "ghcr.io/impact-ai",
        ),  # what ghcr.io/${{ github.repository }} is in the workflow
        ("ghcr.io/impact-ai/impact-ai", "ghcr.io/impact-ai"),
        ("ghcr.io/Some-Owner/example", "ghcr.io/some-owner"),
        ("localhost:5000/Rehearsal", "localhost:5000/rehearsal"),
        ("localhost:5000/Rehearsal/some/path", "localhost:5000/rehearsal"),
    ],
)
def test_the_publish_root_is_the_registry_host_and_the_lowercased_owner(registry, root):
    assert bash(f'publish_root "{registry}"') == root


def test_an_explicit_publish_root_replaces_it_but_has_to_be_lowercase():
    mirror = "registry.example.test/mirror/"
    root = bash('publish_root "ghcr.io/Impact-AI/impact-ai"', PUBLISH_ROOT=mirror)
    assert root == "registry.example.test/mirror"
    assert "capitals" in bash_fails('publish_root "ghcr.io/x/y"', PUBLISH_ROOT="ghcr.io/Impact-AI")


@pytest.mark.parametrize("registry", ["ghcr.io", "ghcr.io/", "localhost:5000"])
def test_a_registry_without_an_owner_has_no_publish_root(registry):
    assert "owner" in bash_fails(f'publish_root "{registry}"')


def test_the_images_and_the_chart_are_published_under_their_public_names():
    assert {key: bash(f"published_image {key}") for key in ("python", "nodejs", "reporter")} == {
        "python": "autoinstrumentation-python",
        "nodejs": "autoinstrumentation-nodejs",
        "reporter": "kubernetes-reporter",
    }
    assert bash("echo $CHART_NAME") == "impact-ai" == yaml.safe_load((CHART / "Chart.yaml").read_text())["name"]
    assert "unknown image" in bash_fails("published_image gateway")


def test_the_defaults_of_the_chart_are_where_the_release_in_the_public_repository_publishes():
    root = bash('publish_root "ghcr.io/Impact-AI/impact-ai"')
    images = yaml.safe_load((CHART / "values.yaml").read_text())["images"]
    for key in ("python", "nodejs", "reporter"):
        assert images[key]["repository"] == f"{root}/{bash(f'published_image {key}')}", key


def test_the_release_pushes_signs_and_verifies_under_the_publish_root_and_names_nothing_else():
    release = (ROOT / "scripts" / "release.sh").read_text()
    lib = (ROOT / "scripts" / "lib.sh").read_text()
    verify = (ROOT / "scripts" / "verify-release.sh").read_text()
    for text in (release, lib, verify):
        assert "scripts/names.sh" in text or "names.sh" in text
        assert "cluster-kit" not in text.replace("uninstall-cluster-kit", ""), "the chart has its public name"
    assert 'PUBLISH_ROOT="$(publish_root "$REGISTRY")"' in release
    assert "oci://$PUBLISH_ROOT/charts" in release and '"$REGISTRY/$' not in release
    assert '"$root/charts/$CHART_NAME@' in lib
    assert '"$root/$(published_image' in lib
    assert 'chart="oci://$root/charts/$CHART_NAME"' in verify


def test_the_signing_identity_is_the_release_workflow_of_the_public_repository():
    verify = (ROOT / "scripts" / "verify-release.sh").read_text()
    assert 'REGISTRY="${REGISTRY:-ghcr.io/Impact-AI/impact-ai}"' in verify
    assert "https://github.com/$repository/.github/workflows/release.yml@refs/tags/$VERSION" in verify
    assert 'repository="${REPOSITORY:-${REGISTRY#*/}}" # Impact-AI/impact-ai' in verify


def test_stamping_can_set_where_the_images_are_pulled_from(tmp_path):
    copy = tmp_path / "impact-ai"
    shutil.copytree(CHART, copy)
    repositories = {
        "python": "localhost:5000/rehearsal/autoinstrumentation-python",
        "nodejs": "localhost:5000/rehearsal/autoinstrumentation-nodejs",
        "reporter": "localhost:5000/rehearsal/kubernetes-reporter",
    }
    stamp_chart.stamp(
        copy, "1.2.3", {"python": PYTHON, "reporter": REPORTER, "nodejs": NODEJS}, repositories=repositories
    )
    values = yaml.safe_load((copy / "values.yaml").read_text())["images"]
    assert {key: values[key]["repository"] for key in repositories} == repositories
    assert values["python"]["digest"] == PYTHON and values["nodejs"]["tag"] == "1.2.3"


# Step 2 (the marks on the pods) and step 5 (the cluster-scoped objects) of the script, as the README shows them. The
# README's commands are the script's, with the default release and namespace written out.
STRIP_NEEDLES = (
    'STRIP=\'{"metadata":{"annotations":{'
    '"instrumentation.opentelemetry.io/inject-python":null,"instrumentation.opentelemetry.io/inject-nodejs":null,'
    '"instrumentation.opentelemetry.io/inject-java":null,"instrumentation.opentelemetry.io/inject-dotnet":null,'
    '"instrumentation.opentelemetry.io/container-names":null,'
    '"instrumentation.opentelemetry.io/otel-python-platform":null,'
    '"instrumentation.opentelemetry.io/otel-dotnet-auto-runtime":null,"impact.ai/auto-covered":null},'
    '"labels":{"impact.ai/auto-covered":null}}}\'',
    "kubectl get pods --all-namespaces --selector impact.ai/auto-covered=true "
    "--field-selector 'status.phase!=Succeeded,status.phase!=Failed' -o jsonpath=",
    'kubectl --namespace "$ns" patch pod "$name" --type merge -p "$STRIP"',
)
CLEAN_UP = (
    "kubectl delete clusterrolebindings,clusterroles,mutatingwebhookconfigurations,validatingwebhookconfigurations "
    '--selector "app.kubernetes.io/part-of=impact-ai,app.kubernetes.io/instance={release}" '
    "--ignore-not-found"
)


def test_the_script_takes_the_marks_off_the_pods_and_deletes_the_cluster_scoped_objects_in_its_last_steps():
    script = (ROOT / "scripts" / "uninstall-cluster-kit.sh").read_text()
    for needle in (*STRIP_NEEDLES, CLEAN_UP.format(release="$RELEASE")):
        assert needle in script, needle
    order = [
        script.index(n) for n in ('helm uninstall "$RELEASE"', "STRIP=", "for language in", "kubectl delete namespace")
    ]
    assert order == sorted(order), "the release, the pods, the workloads, the namespace"
    assert script.rstrip().endswith("--ignore-not-found"), "the cluster-scoped objects are the last step"


def test_the_readme_shows_the_marks_coming_off_the_pods_and_the_clean_up_the_script_ends_with():
    readme = (CHART / "README.md").read_text()
    if "--selector impact.ai/auto-covered" not in readme:
        pytest.skip(
            "the README does not show the marks coming off the pods yet: it is to show steps 2 and 5 of the script"
        )
    for needle in (*STRIP_NEEDLES, CLEAN_UP.format(release="impact-ai")):
        assert needle in readme, needle
    # The hook no longer takes the marks off: that is a step of the script, under the operator's own rights.
    prose = re.sub(r"\s*\n#?\s*", " ", readme)
    assert "takes the injection annotations (and the marker) off the pods the cover pod marked" not in prose
    assert "patches pods" not in prose and "patch pods" not in prose
    assert (
        readme.index("STRIP=")
        < readme.index("for language in python nodejs java dotnet; do")
        < readme.index("kubectl delete namespace impact-ai --wait")
        < readme.index("kubectl delete clusterrolebindings,")
    )


# A release rehearsed end to end with stand-ins for the tools: docker writes the digest a push would, helm prints the
# chart's digest and serves the values of the chart the run stamped, cosign, trivy and gh note that they were called.
STUB = """#!/usr/bin/env python3
import hashlib, json, os, sys
args = sys.argv[1:]


def empty(path):
    try:
        with open(path) as config:
            return not json.load(config).get("auths")
    except (OSError, ValueError):
        return False


# A call with no credentials at all, as a customer makes it: no GitHub token, and registry configurations for helm and
# docker that hold none. It is logged with "(anonymous)" after it.
anonymous = (
    not (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"))
    and empty(os.environ.get("HELM_REGISTRY_CONFIG", "/nowhere"))
    and empty(os.path.join(os.environ.get("DOCKER_CONFIG", "/nowhere"), "config.json"))
)
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(" ".join([os.path.basename(sys.argv[0]), *args]) + (" (anonymous)" if anonymous else "") + "\\n")
digest = lambda name: "sha256:" + hashlib.sha256(name.encode()).hexdigest()
tool = os.path.basename(sys.argv[0])
# STUB_PRIVATE names the packages only the organisation can pull ("charts/impact-ai" the chart); STUB_SIGNED_OUT says
# that this machine has no credentials for them either.
oci = [arg for arg in args if arg.startswith("oci://")]
if tool == "helm" and oci and "charts/" + oci[0].rsplit("/", 1)[1] in os.environ.get("STUB_PRIVATE", "").split():
    if anonymous or os.environ.get("STUB_SIGNED_OUT"):
        sys.exit("Error: failed to authorize: unexpected status from GET request to the token URL: 401 Unauthorized")
if tool == "helm" and args[:1] == ["pull"] and "--destination" in args:
    name = oci[0].rsplit("/", 1)[1] + "-" + args[args.index("--version") + 1] + ".tgz"
    with open(os.path.join(args[args.index("--destination") + 1], name), "wb") as out:
        out.write(CHART_PACKAGE)
if tool == "docker" and "--metadata-file" in args:
    path = args[args.index("--metadata-file") + 1]
    with open(path, "w") as out:
        out.write('{"containerimage.digest": "%s"}' % digest(os.path.basename(path)))
if tool == "gh" and args[:2] == ["release", "download"]:
    # the files of the GitHub release: the reporters the key command downloads, the layers, the host packages,
    # SHA256SUMS and its signature
    target = args[args.index("--dir") + 1]
    number = args[2].removeprefix("v")
    names = ["reporter-" + system for system in ("linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64")]
    names += [
        "impact-ai-%s-%s.zip" % (language, arch) for language in ("python", "nodejs") for arch in ("x86_64", "arm64")
    ]
    names += ["impact-ai-host-%s-%s.tar.gz" % (number, arch) for arch in ("x86_64", "aarch64")]
    sums = []
    for name in names:
        body = b"file " + name.encode()
        if os.environ.get("TAMPER") in (name, name.removeprefix("reporter-")):
            body += b" tampered"
        with open(os.path.join(target, name), "wb") as out:
            out.write(body)
        sums.append(hashlib.sha256(b"file " + name.encode()).hexdigest() + "  " + name)
    with open(os.path.join(target, "SHA256SUMS"), "w") as out:
        out.write("\\n".join(sums) + "\\n")
    with open(os.path.join(target, "SHA256SUMS.sigstore.json"), "w") as out:
        out.write("{}")
if tool == "helm" and args[:1] in (["push"], ["pull"]):
    print("Digest: " + digest("chart"))
if tool == "helm" and args[:2] == ["show", "values"]:
    print(open(os.environ["STUB_VALUES"]).read())
"""
# The bytes of the chart package the stub's `helm pull` writes.
CHART_PACKAGE = b"the chart package\n"
STUB = STUB.replace("CHART_PACKAGE", repr(CHART_PACKAGE))

OVERHEAD_STUB = """#!/usr/bin/env bash
mkdir -p "$2"
echo '{"schema": "impact.overhead.v1", "ok": true, "worst": {"cpuMsPerCall": 1, "memoryMiB": 10, "startSeconds": 1},
  "byRuntime": {"python": {"cpuMsPerCall": 1, "memoryMiB": 10, "startSeconds": 1, "workloads": 1}},
  "combos": [1]}' >"$2/results.json"
echo "# Overhead" >"$2/OVERHEAD.md"
"""

# The cells of the Python qualification (scripts/python-cells.sh all) note that they ran and pass.
CELLS_STUB = """#!/usr/bin/env bash
echo "python-cells.sh $*" >>"$STUB_CALLS"
"""


# The Python layer for AWS Lambda (lambda/build_layer.py) writes an archive and its bill of materials per architecture.
LAYER_STUB = """import os, pathlib, sys
out = pathlib.Path(sys.argv[sys.argv.index("--out") + 1])
out.mkdir(parents=True, exist_ok=True)
for arch in ("x86_64", "arm64"):
    (out / f"impact-ai-python-{arch}.zip").write_bytes(b"layer " + arch.encode())
    (out / f"impact-ai-python-{arch}.spdx.json").write_text("{}")
if os.environ.get("BREAK_LAYER"):
    sys.exit("the layer cannot be built")
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write("build_layer.py " + " ".join(sys.argv[1:]) + "\\n")
"""


# The Node.js layer for AWS Lambda (lambda/build_nodejs_layer.py): an archive and a bill of materials per architecture.
NODEJS_LAYER_STUB = """import os, pathlib, sys
out = pathlib.Path(sys.argv[sys.argv.index("--out") + 1])
out.mkdir(parents=True, exist_ok=True)
for arch in ("x86_64", "arm64"):
    (out / f"impact-ai-nodejs-{arch}.zip").write_bytes(b"nodejs layer " + arch.encode())
    (out / f"impact-ai-nodejs-{arch}.spdx.json").write_text("{}")
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write("build_nodejs_layer.py " + " ".join(sys.argv[1:]) + "\\n")
"""

# The host package for Linux virtual machines (scripts/build_host_package.py), one architecture a call.
HOST_STUB = """import os, pathlib, sys
argv = sys.argv[1:]
out = pathlib.Path(argv[argv.index("--out") + 1])
version, arch = argv[argv.index("--version") + 1], argv[argv.index("--arch") + 1]
out.mkdir(parents=True, exist_ok=True)
name = f"impact-ai-host-{version}-{dict(amd64='x86_64', arm64='aarch64')[arch]}.tar.gz"
(out / name).write_bytes(b"host " + arch.encode())
(out / (name + ".spdx.json")).write_text("{}")
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write("build_host_package.py " + " ".join(argv) + "\\n")
"""


# The reporter's static binaries (scripts/build-reporter-binaries.sh builds them with Go; the rehearsal has none of
# the source).
REPORTER_STUB = """#!/usr/bin/env bash
set -e
echo "build-reporter-binaries.sh $*" >>"$STUB_CALLS"
[ -z "${BREAK_REPORTER:-}" ] || { echo "the build for linux/amd64 failed" >&2; exit 1; }
mkdir -p "$2"
for system in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do echo "reporter $system" >"$2/reporter-$system"; done
"""


def stub_tools(tmp_path: Path) -> tuple[Path, Path]:
    tools = tmp_path / "bin"
    tools.mkdir()
    for tool in ("docker", "helm", "cosign", "trivy", "gh"):
        (tools / tool).write_text(STUB)
        (tools / tool).chmod(0o755)
    return tools, tmp_path / "calls.log"


def rehearse_release(tmp_path: Path, **env: str) -> tuple[subprocess.CompletedProcess, list[str], dict]:
    """release.sh in a copy of the repository's scripts and chart, signing with a key and verifying as it does in the
    workflow: its exit, the tools it called and the images of the chart it stamped."""
    copy = tmp_path / "copy"
    shutil.copytree(ROOT / "scripts", copy / "scripts", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(CHART, copy / "chart" / CHART.name)
    shutil.copy(ROOT / "SECURITY.md", copy / "SECURITY.md")
    # a release says what changed: the version's dated section, which the chart's Artifact Hub annotations come from
    (copy / "CHANGELOG.md").write_text(
        "# Changelog\n\n## [Unreleased]\n\n## [9.9.9] - 2026-11-14\n\n### Added\n\n- A rehearsal.\n"
    )
    (copy / "scripts" / "check_internal_details.py").write_text("")
    (copy / "scripts" / "overhead.sh").write_text(OVERHEAD_STUB)
    # the workloads a report assembled from the overhead jobs' records must hold (overhead_report.py --expect-all)
    workloads = copy / "python" / "tests" / "overhead"
    workloads.mkdir(parents=True)
    shutil.copy(ROOT / "python" / "tests" / "overhead" / "combos.py", workloads / "combos.py")
    (copy / "scripts" / "python-cells.sh").write_text(CELLS_STUB)
    (copy / "scripts" / "build-reporter-binaries.sh").write_text(REPORTER_STUB)
    (copy / "lambda").mkdir()
    (copy / "lambda" / "build_layer.py").write_text(LAYER_STUB)
    (copy / "lambda" / "build_nodejs_layer.py").write_text(NODEJS_LAYER_STUB)
    (copy / "scripts" / "build_host_package.py").write_text(HOST_STUB)
    tools, calls = stub_tools(tmp_path)
    values = copy / "build" / "chart" / CHART.name / "values.yaml"
    result = subprocess.run(  # noqa: S603 - the script under test, in a copy
        ["bash", str(copy / "scripts" / "release.sh")],  # noqa: S607
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
        env={
            "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
            "GITHUB_REPOSITORY": PUBLIC_REPOSITORY,
            "REGISTRY": f"ghcr.io/{PUBLIC_REPOSITORY}",
            "VERSION": "v9.9.9",
            "REGISTRY_USER": "user",
            "REGISTRY_TOKEN": "token",
            "CONTAINER": "docker",
            "COSIGN_KEY": "cosign.key",
            "COSIGN_PUBLIC_KEY": "cosign.pub",
            "STUB_CALLS": str(calls),
            "STUB_VALUES": str(values),
            **env,
        },
    )
    images = yaml.safe_load(values.read_text())["images"] if values.exists() else {}
    return result, calls.read_text().splitlines() if calls.exists() else [], images


def test_a_release_leaves_the_java_image_out_until_the_workflow_attests_it(tmp_path):
    """The workflow records the build provenance of the images it lists, and verify-release.sh requires it of every
    image in the chart: a release publishes the Java image only with RELEASE_JAVA=1, set when the workflow lists it."""
    result, calls, images = rehearse_release(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    assert not [call for call in calls if "java" in call], "nothing of Java was built, pushed, signed or verified"
    pushes = [i for i, call in enumerate(calls) if "--push" in call]
    assert pushes, "the images were pushed"
    assert not [call for call in calls if call.startswith("python-cells.sh")], (
        "the release's gate runs every cell before this job (scripts/ci_jobs.py): make release does not repeat them"
    )
    assert sorted((tmp_path / "copy" / "build" / "release").glob("*.digest")) == [
        tmp_path / "copy" / "build" / "release" / f"{key}.digest" for key in ("chart", "nodejs", "python", "reporter")
    ]
    assert images["java"]["digest"] == "" and images["python"]["digest"].startswith("sha256:")
    assert "== no java image in v9.9.9" in result.stdout
    assert "== verified v9.9.9" in result.stdout


def test_with_release_java_the_release_publishes_signs_and_verifies_the_java_image(tmp_path):
    result, calls, images = rehearse_release(tmp_path, RELEASE_JAVA="1")
    assert result.returncode == 0, result.stdout + result.stderr
    java = "ghcr.io/impact-ai/autoinstrumentation-java"
    assert any("-f java/Dockerfile" in call and "--push" in call for call in calls)
    assert images["java"]["digest"].startswith("sha256:") and images["java"]["repository"] == java
    signed = [call for call in calls if call.startswith("cosign sign ") and java in call]
    verified = [call for call in calls if call.startswith("cosign verify ") and java in call]
    assert signed and verified
    assert (tmp_path / "copy" / "build" / "release" / "java.name").read_text().strip() == java


def test_with_release_dotnet_the_release_publishes_signs_and_verifies_the_dotnet_image(tmp_path):
    result, calls, images = rehearse_release(tmp_path, RELEASE_DOTNET="1")
    assert result.returncode == 0, result.stdout + result.stderr
    dotnet = "ghcr.io/impact-ai/autoinstrumentation-dotnet"
    assert any("-f dotnet/Dockerfile" in call and "--push" in call for call in calls)
    assert images["dotnet"]["digest"].startswith("sha256:") and images["dotnet"]["repository"] == dotnet
    assert images["java"]["digest"] == "", "the Java image stays out until its own flag is set"
    assert [call for call in calls if call.startswith("cosign sign ") and dotnet in call]
    assert [call for call in calls if call.startswith("cosign verify ") and dotnet in call]
    assert [call for call in calls if call.startswith("cosign attest ") and dotnet in call], "its bill of materials"
    assert (tmp_path / "copy" / "build" / "release" / "dotnet.name").read_text().strip() == dotnet
    assert not [call for call in calls if "java" in call]


def test_a_release_without_either_flag_publishes_no_dotnet_image(tmp_path):
    result, calls, images = rehearse_release(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    assert not [call for call in calls if "dotnet" in call], "nothing of .NET was built, pushed, signed or verified"
    assert images["dotnet"]["digest"] == ""
    assert "== no dotnet image in v9.9.9" in result.stdout


def test_the_release_builds_the_lambda_layer_before_it_pushes_anything(tmp_path):
    result, calls, _ = rehearse_release(tmp_path, RELEASE_JAVA="1", RELEASE_DOTNET="1")
    assert result.returncode == 0, result.stdout + result.stderr
    built = [i for i, call in enumerate(calls) if call.startswith("build_layer.py ")]
    pushes = [i for i, call in enumerate(calls) if "--push" in call]
    assert len(built) == 1 and built[0] < pushes[0], "built once, and a layer that cannot be built stops the release"
    assert calls[built[0]].endswith("--out build/release/lambda --version 9.9.9")
    nodejs = [i for i, call in enumerate(calls) if call.startswith("build_nodejs_layer.py ")]
    assert len(nodejs) == 1 and nodejs[0] < pushes[0], "the Node.js layer too, before anything is pushed"
    assert calls[nodejs[0]].endswith("--out build/release/lambda --version 9.9.9")
    release = tmp_path / "copy" / "build" / "release" / "lambda"
    assert sorted(path.name for path in release.iterdir()) == sorted(
        f"impact-ai-{language}-{arch}.{extension}"
        for language in ("python", "nodejs")
        for arch in ("x86_64", "arm64")
        for extension in ("zip", "spdx.json")
    )


def test_the_release_builds_the_host_packages_from_its_own_reporter_binaries_before_it_pushes_anything(tmp_path):
    result, calls, _ = rehearse_release(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    built = [call for call in calls if call.startswith("build_host_package.py ")]
    first = min(i for i, call in enumerate(calls) if call.startswith("build_host_package.py "))
    reporters = min(i for i, call in enumerate(calls) if call.startswith("build-reporter-binaries.sh "))
    pushes = [i for i, call in enumerate(calls) if "--push" in call]
    assert reporters < first < pushes[0], "after the reporter binaries it carries, before anything is pushed"
    assert built == [
        f"build_host_package.py --out build/release/host --version 9.9.9 --arch {arch} "
        f"--reporter-binary build/release/reporter/reporter-linux-{arch}"
        for arch in ("amd64", "arm64")
    ]
    release = tmp_path / "copy" / "build" / "release" / "host"
    assert sorted(path.name for path in release.iterdir()) == sorted(
        f"impact-ai-host-9.9.9-{arch}.tar.gz{extension}"
        for arch in ("x86_64", "aarch64")
        for extension in ("", ".spdx.json")
    )


def test_the_release_builds_the_reporter_binaries_before_it_pushes_anything(tmp_path):
    result, calls, _ = rehearse_release(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    built = [i for i, call in enumerate(calls) if call.startswith("build-reporter-binaries.sh ")]
    pushes = [i for i, call in enumerate(calls) if "--push" in call]
    assert len(built) == 1 and built[0] < pushes[0]
    assert calls[built[0]] == "build-reporter-binaries.sh 9.9.9 build/release/reporter"
    release = tmp_path / "copy" / "build" / "release" / "reporter"
    assert sorted(path.name for path in release.iterdir()) == [
        f"reporter-{system}" for system in ("darwin-amd64", "darwin-arm64", "linux-amd64", "linux-arm64")
    ]


def test_binaries_that_cannot_be_built_stop_the_release_before_anything_is_pushed(tmp_path):
    result, calls, _ = rehearse_release(tmp_path, BREAK_REPORTER="1")
    assert result.returncode != 0
    assert not [call for call in calls if "--push" in call]


def test_a_layer_that_cannot_be_built_stops_the_release_before_anything_is_pushed(tmp_path):
    result, calls, _ = rehearse_release(tmp_path, BREAK_LAYER="1")
    assert result.returncode != 0
    assert not [call for call in calls if "--push" in call]


def verify_values(tmp_path: Path, java: bool, dotnet: bool = False) -> Path:
    """The values of a released chart: stamped with python, nodejs and reporter, and java and dotnet or, as v0.3.0-rc1
    and every release before them, with no images.java or images.dotnet at all."""
    copy = tmp_path / "chart"
    shutil.copytree(CHART, copy)
    digests = {"python": PYTHON, "reporter": REPORTER, "nodejs": NODEJS}
    if java:
        digests["java"] = JAVA
    if dotnet:
        digests["dotnet"] = DOTNET
    stamp_chart.stamp(copy, "0.3.0", digests)
    values = copy / "values.yaml"
    for key, kept in (("java", java), ("dotnet", dotnet)):
        if not kept:
            text, count = re.subn(rf"(?m)^  {key}:\n(?:    .*\n)+", "", values.read_text(), count=1)
            assert count == 1
            values.write_text(text)
    return values


def verify_release(tmp_path: Path, values: Path, **env: str | None) -> tuple[subprocess.CompletedProcess, list[str]]:
    """verify-release.sh with stubs of helm, cosign and gh. The pull without credentials is left out
    (VERIFY_ANONYMOUS_PULL=0) unless a test passes VERIFY_ANONYMOUS_PULL=None, the script's default: it has tests of its
    own, against a registry of the test's (registry, below)."""
    tools, calls = stub_tools(tmp_path)
    settings = {
        "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
        "VERSION": "v0.3.0",
        "STUB_CALLS": str(calls),
        "STUB_VALUES": str(values),
        "VERIFY_ANONYMOUS_PULL": "0",
        **env,
    }
    result = subprocess.run(  # noqa: S603 - the script under test
        ["bash", str(ROOT / "scripts" / "verify-release.sh")],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
        env={name: value for name, value in settings.items() if value is not None},
    )
    return result, calls.read_text().splitlines() if calls.exists() else []


def test_verify_release_still_verifies_a_release_from_before_the_java_image(tmp_path):
    result, calls = verify_release(tmp_path, verify_values(tmp_path, java=False))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "== no java image in v0.3.0" in result.stdout
    for name in ("autoinstrumentation-python", "autoinstrumentation-nodejs", "kubernetes-reporter"):
        assert any(call.startswith("cosign verify ") and name in call for call in calls), name
        assert any(call.startswith("gh attestation verify ") and name in call for call in calls), name
    assert not [call for call in calls if "autoinstrumentation-java" in call]


def test_verify_release_checks_the_reporter_binaries_against_the_signed_sha256sums_when_asked(tmp_path):
    values = verify_values(tmp_path, java=False)
    result, calls = verify_release(tmp_path, values, VERIFY_RELEASE_FILES="1")
    assert result.returncode == 0, result.stdout + result.stderr
    assert any(call.startswith("gh release download v0.3.0 ") and "--pattern reporter-*" in call for call in calls)
    assert any(call.startswith("cosign verify-blob ") and "SHA256SUMS" in call for call in calls)
    for system in ("linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"):
        assert f"ok   SHA-256 of reporter-{system}" in result.stdout
    for name in (
        *(f"impact-ai-{language}-{arch}.zip" for language in ("python", "nodejs") for arch in ("x86_64", "arm64")),
        "impact-ai-host-0.3.0-x86_64.tar.gz",
        "impact-ai-host-0.3.0-aarch64.tar.gz",
    ):
        assert f"ok   SHA-256 of {name}" in result.stdout, name
    (tmp_path / "plain").mkdir()
    plain, calls = verify_release(tmp_path / "plain", values)
    assert plain.returncode == 0 and not [call for call in calls if call.startswith("gh release download")]


def test_verify_release_can_check_only_the_files_of_the_github_release(tmp_path):
    result, calls = verify_release(tmp_path, verify_values(tmp_path, java=False), VERIFY_RELEASE_FILES="only")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "== verified the files of v0.3.0" in result.stdout
    assert [call.split()[0] for call in calls] == ["gh", "cosign"], "no chart is pulled and no image is checked"


def test_verify_release_stops_at_a_reporter_binary_that_is_not_the_one_the_release_lists(tmp_path):
    result, _ = verify_release(
        tmp_path, verify_values(tmp_path, java=False), VERIFY_RELEASE_FILES="1", TAMPER="darwin-arm64"
    )
    assert result.returncode != 0
    assert "FAIL SHA-256 of reporter-darwin-arm64" in result.stderr


def test_verify_release_checks_the_dotnet_image_when_the_chart_has_it(tmp_path):
    result, calls = verify_release(tmp_path, verify_values(tmp_path, java=True, dotnet=True))
    assert result.returncode == 0, result.stdout + result.stderr
    image = f"ghcr.io/impact-ai/autoinstrumentation-dotnet@{DOTNET}"
    assert any(call.startswith("cosign verify ") and image in call for call in calls)
    assert any(call.startswith("cosign verify-attestation ") and image in call for call in calls)
    assert any(call.startswith("gh attestation verify ") and image in call for call in calls)


def test_verify_release_skips_a_dotnet_image_a_release_did_not_publish(tmp_path):
    result, calls = verify_release(tmp_path, verify_values(tmp_path, java=True, dotnet=False))
    assert result.returncode == 0, result.stdout + result.stderr
    assert "== no dotnet image in v0.3.0" in result.stdout
    assert not [call for call in calls if "autoinstrumentation-dotnet" in call]


def test_verify_release_checks_the_java_image_when_the_chart_has_it(tmp_path):
    result, calls = verify_release(tmp_path, verify_values(tmp_path, java=True))
    assert result.returncode == 0, result.stdout + result.stderr
    image = f"ghcr.io/impact-ai/autoinstrumentation-java@{JAVA}"
    assert any(call.startswith("cosign verify ") and image in call for call in calls)
    assert any(call.startswith("cosign verify-attestation ") and image in call for call in calls)
    assert any(call.startswith("gh attestation verify ") and image in call for call in calls)


def test_verify_release_still_requires_the_other_images(tmp_path):
    values = verify_values(tmp_path, java=False)
    values.write_text(values.read_text().replace(f"digest: {NODEJS}", 'digest: ""'))
    result, _ = verify_release(tmp_path, values)
    assert result.returncode == 1
    assert "the chart has no digest for nodejs" in result.stderr


class Registry(ThreadingHTTPServer):
    """A registry that answers as ghcr.io does: a request without a token gets a Bearer challenge, and its token service
    gives anyone a token for a public repository and none for a private one. It keeps each request it was sent, with its
    Authorization header, and the names of the packages that are private (the path after the owner)."""

    daemon_threads = True
    token = "for-anyone"  # noqa: S105 - what the fake registry hands out, not a credential

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), RegistryHandler)
        self.requests: list[tuple[str, str | None]] = []
        self.private: set[str] = set()

    @property
    def host(self) -> str:
        return f"127.0.0.1:{self.server_address[1]}"


class RegistryHandler(BaseHTTPRequestHandler):
    server: Registry

    def log_message(self, *_args) -> None:
        pass

    def answer(self, status: int, body: dict, **headers: str) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        for name, value in {"Content-Type": "application/json", **headers}.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802 - the name http.server calls
        url = urllib.parse.urlsplit(self.path)
        authorization = self.headers.get("Authorization")
        self.server.requests.append((self.path, authorization))
        if url.path == "/token":
            scope = urllib.parse.parse_qs(url.query).get("scope", [""])[0]  # repository:<owner>/<package>:pull
            package = scope.split(":")[1].split("/", 1)[-1] if scope.count(":") == 2 else ""
            if authorization or not package or package in self.server.private:
                self.answer(401, {"errors": [{"code": "UNAUTHORIZED", "message": "authentication required"}]})
            else:
                self.answer(200, {"token": self.server.token})
            return
        repository, _, reference = url.path.rpartition("/manifests/")  # /v2/<repository>/manifests/<reference>
        repository = repository.removeprefix("/v2/") if repository.startswith("/v2/") else ""
        if not repository or not reference or "/" in reference:
            self.answer(404, {"errors": [{"code": "NOT_FOUND"}]})
        elif authorization == f"Bearer {self.server.token}" and repository.split("/", 1)[-1] not in self.server.private:
            self.answer(200, {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json"})
        else:
            challenge = (
                f'Bearer realm="http://{self.server.host}/token",service="{self.server.host}",'
                f'scope="repository:{repository}:pull"'
            )
            self.answer(401, {"errors": [{"code": "UNAUTHORIZED"}]}, **{"WWW-Authenticate": challenge})


@pytest.fixture
def registry():
    server = Registry()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server
    server.shutdown()
    server.server_close()


def verify_as_a_customer(
    tmp_path: Path, values: Path, registry: Registry, private: tuple[str, ...] = (), **env: str
) -> tuple[subprocess.CompletedProcess, list[str]]:
    """verify-release.sh with its default, the pull without credentials, against the test's registry, on a machine that
    is signed in to it as the release workflow is after make release: helm and docker hold credentials for the registry
    and GH_TOKEN is set. `private` names the packages only the organisation can pull."""
    registry.private = set(private)
    signed_in = tmp_path / "signed-in"
    (signed_in / "docker").mkdir(parents=True)
    auths = json.dumps({"auths": {registry.host: {"auth": "dXNlcjpwYXNzd29yZA=="}}})  # user:password
    (signed_in / "docker" / "config.json").write_text(auths)
    (signed_in / "registry.json").write_text(auths)
    return verify_release(
        tmp_path,
        values,
        VERIFY_ANONYMOUS_PULL=None,
        REGISTRY=f"{registry.host}/Impact-AI/impact-ai",
        INSECURE_REGISTRY="1",
        GH_TOKEN="signed-in",  # noqa: S106 - a stand-in the script must not pass on
        HELM_REGISTRY_CONFIG=str(signed_in / "registry.json"),
        DOCKER_CONFIG=str(signed_in / "docker"),
        STUB_PRIVATE=" ".join(private),
        **env,
    )


def test_verify_release_pulls_the_chart_and_each_image_without_credentials_and_prints_the_chart_sha256(
    tmp_path, registry
):
    result, calls = verify_as_a_customer(tmp_path, verify_values(tmp_path, java=True, dotnet=True), registry)
    assert result.returncode == 0, result.stdout + result.stderr
    root = f"{registry.host}/impact-ai"
    anonymous = [i for i, call in enumerate(calls) if call.startswith("helm pull ") and call.endswith(" (anonymous)")]
    signed = [i for i, call in enumerate(calls) if call.startswith("helm pull ") and not call.endswith(" (anonymous)")]
    assert len(anonymous) == 1 and f"oci://{root}/charts/impact-ai --version 0.3.0" in calls[anonymous[0]]
    assert anonymous[0] < signed[0] < min(i for i, call in enumerate(calls) if call.startswith("cosign ")), "first"
    # each image the chart carries, by the digest the chart carries, with the token the registry gives anyone
    pulled = [path for path, authorization in registry.requests if authorization == f"Bearer {registry.token}"]
    assert pulled == [
        f"/v2/impact-ai/{name}/manifests/{digest}"
        for name, digest in (
            ("autoinstrumentation-python", PYTHON),
            ("autoinstrumentation-nodejs", NODEJS),
            ("autoinstrumentation-java", JAVA),
            ("autoinstrumentation-dotnet", DOTNET),
            ("kubernetes-reporter", REPORTER),
        )
    ]
    assert not [path for path, authorization in registry.requests if authorization and path.startswith("/token")]
    for digest in (PYTHON, NODEJS, JAVA, DOTNET, REPORTER):
        assert f"ok   {root}/" in result.stdout and f"@{digest}\n" in result.stdout
    sha256 = hashlib.sha256(CHART_PACKAGE).hexdigest()
    assert f"ok   SHA-256 of impact-ai-0.3.0.tgz as anyone pulls it: {sha256}" in result.stdout
    assert "== verified v0.3.0" in result.stdout


def test_verify_release_skips_an_image_the_release_did_not_publish_in_the_pull_without_credentials(tmp_path, registry):
    result, _ = verify_as_a_customer(tmp_path, verify_values(tmp_path, java=False), registry)
    assert result.returncode == 0, result.stdout + result.stderr
    pulled = [path for path, _ in registry.requests if "/manifests/" in path]
    assert pulled and not [path for path in pulled if "java" in path or "dotnet" in path]


def test_verify_release_names_each_package_that_refuses_a_pull_without_credentials_and_the_fix(tmp_path, registry):
    # The chart and the Java image are private: the machine, signed in, still reads the chart to list the images.
    private = ("charts/impact-ai", "autoinstrumentation-java")
    result, calls = verify_as_a_customer(
        tmp_path, verify_values(tmp_path, java=True, dotnet=True), registry, private=private
    )
    assert result.returncode == 1, result.stdout + result.stderr
    root = f"{registry.host}/impact-ai"
    named = result.stderr.split("without signing in:")[1].split("Fix:")[0].split()
    assert named == [f"{root}/charts/impact-ai", f"{root}/autoinstrumentation-java"]
    assert "an owner of the Impact-AI organisation sets each of them to Public in its package settings" in " ".join(
        result.stderr.split()
    )
    assert f"FAIL {root}/autoinstrumentation-java@{JAVA}: the registry gives no token to anyone (HTTP 401" in (
        result.stderr
    )
    assert f"ok   {root}/autoinstrumentation-python@{PYTHON}" in result.stdout
    assert "SHA-256" not in result.stdout, "no SHA-256 of a chart a customer cannot pull"
    assert not [call for call in calls if call.startswith("cosign ")], "the release stops there"


def test_verify_release_pulls_each_image_by_the_tag_when_the_chart_cannot_be_read_at_all(tmp_path, registry):
    # Every package private and no credentials on this machine either: the images are pulled by the release's tag.
    private = (
        "charts/impact-ai",
        "autoinstrumentation-python",
        "autoinstrumentation-nodejs",
        "autoinstrumentation-java",
        "autoinstrumentation-dotnet",
        "kubernetes-reporter",
    )
    result, _ = verify_as_a_customer(
        tmp_path, verify_values(tmp_path, java=True, dotnet=True), registry, private=private, STUB_SIGNED_OUT="1"
    )
    assert result.returncode == 1
    root = f"{registry.host}/impact-ai"
    named = result.stderr.split("without signing in:")[1].split("Fix:")[0].split()
    assert named == [f"{root}/{package}" for package in private]
    assert [path for path, _ in registry.requests if "/manifests/" in path] == [
        f"/v2/impact-ai/{package}/manifests/0.3.0" for package in private[1:]
    ]


def test_the_release_workflow_pulls_the_release_without_credentials_and_release_sh_leaves_it_to_the_workflow(tmp_path):
    # The workflow's step that verifies the release runs make verify-release with the script's default, after the build
    # provenance is recorded; release.sh's own run, before that and in rehearsals on a registry of yours, does not.
    workflow = (ROOT / ".github" / "workflows" / "release.yml").read_text()
    step = workflow.split("- name: Verify the release the way a customer does")[1].split("- name:")[0]
    assert "run: make verify-release" in step and "VERIFY_ANONYMOUS_PULL" not in workflow
    assert "VERIFY_ANONYMOUS_PULL=0" in (ROOT / "scripts" / "release.sh").read_text()
    result, calls, _ = rehearse_release(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "== the release as a customer pulls it" not in result.stdout
    assert len([call for call in calls if call.startswith("helm pull ")]) == 1

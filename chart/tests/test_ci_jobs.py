# SPDX-License-Identifier: Apache-2.0

"""CI runs the end-to-end suite once a day and at a release, each job under ten minutes (scripts/ci_jobs.py).

A pull request, a draft too, and a push to main run `make ci` in its parts. The end-to-end suite, on Kubernetes 1.34
and 1.27, and the overhead measurements run in the daily run on main, when main changed in a way they can see; the
suite runs at a release, on the tagged commit before anything is published; and a pull request asks for them with a
label.
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import ci_jobs  # noqa: E402


def tracked() -> list[str]:
    out = subprocess.run(  # noqa: S603 - fixed command
        ["git", "ls-files", "-z"],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [name for name in out.split("\0") if name]


def outputs_of(tmp_path, argv, environ=None) -> dict[str, str]:
    out = tmp_path / "output"
    assert ci_jobs.main(argv, {**(environ or {}), "GITHUB_OUTPUT": str(out)}) == 0
    return dict(line.split("=", 1) for line in out.read_text().splitlines())


@pytest.mark.parametrize("paths", [["python/src/impact_instrumentation/detect.py", "chart/impact-ai/values.yaml"], []])
def test_a_pull_request_and_a_push_to_main_run_the_test_parts_only_whatever_they_touch(paths):
    for event in ("pull_request", "push"):
        jobs = ci_jobs.select(event, [], paths)
        assert jobs["test"] == ["checks", "python", "nodejs", "nodejs-libraries", "java", "dotnet"], event
        assert (jobs["e2e"], jobs["e2e-oldest"], jobs["overhead"]) == (False, False, False), event


def test_a_release_runs_the_suite_on_both_versions_and_every_cell_and_leaves_overhead_to_make_release(tmp_path):
    jobs = ci_jobs.select("release", [], [])
    assert (jobs["test"], jobs["e2e"], jobs["e2e-oldest"], jobs["overhead"]) == ([], True, True, False)
    # the release workflow calls ci.yml with CI_JOBS_RELEASE=true, for the push of its tag
    called = {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "push", "CI_JOBS_RELEASE": "true"}
    outputs = outputs_of(tmp_path, [], called)
    assert (outputs["test"], outputs["images"], outputs["overhead"]) == ("[]", "true", "false")
    assert json.loads(outputs["cells"]) == ci_jobs.cell_shards("all"), "every cell, before make release pushes anything"
    assert json.loads(outputs["kind"]) == json.loads(outputs["oldest"]) == ci_jobs.kind_shards()
    assert json.loads(outputs["containers"]) == ["python", "nodejs-22", "nodejs-24", "nodejs-26"]


@pytest.mark.parametrize(
    "path",
    [
        "chart/impact-ai/README.md",  # e2e/test_5_uninstall.py reads it
        "chart/impact-ai/values.yaml",
        "e2e/test_1_install.py",
        "python/src/impact_instrumentation/detect.py",
        "python/uv.lock",
        "python/requirements.lock",
        "python/qualification.json",
        "nodejs/trees/node22/package-lock.json",
        "nodejs/tests/image/test_nodejs_matrix.py",
        "reporter/go.mod",
        "testing/apps/requirements-agents.txt",
        "testing/apps/nodejs/Dockerfile",
        "testing/mock/server.py",
        "scripts/e2e.sh",
        "scripts/uninstall-cluster-kit.sh",
        "scripts/ci_jobs.py",
        "Makefile",
        "mise.toml",
        ".github/workflows/ci.yml",
        "a/directory/that/is/new.txt",
    ],
)
def test_the_daily_run_takes_a_day_that_changed_what_the_end_to_end_job_sees(path):
    jobs = ci_jobs.select("schedule", [], ["README.md", path], "example/kit")
    assert (jobs["test"], jobs["e2e"], jobs["e2e-oldest"], jobs["overhead"]) == ([], True, True, True)
    assert path in jobs["why"]["e2e"]


@pytest.mark.parametrize(
    "paths",
    [
        ["README.md", "SUPPORT.md", "SECURITY.md", "AGENTS.md"],
        ["CHANGELOG.md", "docs/install.md", ".github/ISSUE_TEMPLATE/bug.yml", ".github/PULL_REQUEST_TEMPLATE.md"],
        ["LICENSE", "NOTICE", ".trivyignore", ".github/workflows/release.yml"],
        ["java/Dockerfile", "testing/apps/java/Dockerfile"],
        ["chart/tests/test_chart.py", "python/tests/unit/test_lock.py", "nodejs/tests/package-lock.json"],
        ["setup/src/main.js", "setup/package.json", "setup/test/setup.test.js"],
        ["scripts/release.sh", "scripts/verify-release.sh", "scripts/overhead.sh"],
        ["testing/apps/datadog/cells.py", "testing/apps/newrelic_app.py", "testing/fixtures/sources/x.json"],
        [],
    ],
)
def test_the_daily_run_skips_a_day_that_changed_nothing_the_end_to_end_job_sees(paths):
    jobs = ci_jobs.select("schedule", [], paths, "example/kit")
    assert (jobs["test"], jobs["e2e"], jobs["e2e-oldest"], jobs["overhead"]) == ([], False, False, False)


def test_the_daily_run_runs_when_the_days_change_cannot_be_read_and_never_where_releases_are_made():
    assert ci_jobs.select("schedule", [], None, "example/kit")["e2e"] is True
    released = ci_jobs.select("schedule", [], ["python/src/x.py"], ci_jobs.release_repository().upper())
    assert (released["e2e"], released["e2e-oldest"], released["overhead"]) == (False, False, False)


def test_a_failed_or_missed_daily_run_retains_all_changes_since_the_successful_baseline(tmp_path, monkeypatch):
    root = tmp_path / "repository"
    root.mkdir()
    for name in ("scripts/ci_jobs.py", ".github/workflows/ci.yml"):
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text((ROOT / name).read_text())
    monkeypatch.setattr(ci_jobs, "ROOT", root)
    ci_jobs.git("init", "--quiet")
    ci_jobs.git("config", "user.name", "CI fixture")
    ci_jobs.git("config", "user.email", "ci@example.invalid")
    ci_jobs.git("config", "commit.gpgsign", "false")

    def commit(name):
        (root / name).write_text(name)
        ci_jobs.git("add", ".")
        ci_jobs.git("commit", "--quiet", "-m", name)
        return ci_jobs.git("rev-parse", "HEAD").strip()

    base = commit("baseline.txt")
    failed = commit("unverified.py")
    commit("README.md")
    env = {"GITHUB_REPOSITORY": "example/kit", "GH_TOKEN": "fixture-token"}

    def evidence(sha, **changes):
        return {
            "head_sha": sha,
            "head_branch": "main",
            "event": "schedule",
            "status": "completed",
            "conclusion": "success",
            "path": ".github/workflows/ci.yml",
            "head_repository": {"full_name": "example/kit"},
            **changes,
        }

    requests = []

    def fetch(request, **kwargs):
        requests.append((request, kwargs))
        return io.BytesIO(
            json.dumps({"workflow_runs": [evidence(failed, conclusion="failure"), evidence(base)]}).encode()
        )

    assert ci_jobs.daily_base(env, fetch=fetch) == base
    assert ci_jobs.changed(base, "HEAD") == ["README.md", "unverified.py"]
    assert ci_jobs.select("schedule", [], ci_jobs.changed(base, "HEAD"), "example/kit")["e2e"] is True
    assert requests[0][1] == {"timeout": 15}
    assert "status=success" in requests[0][0].full_url
    assert requests[0][0].headers["Authorization"] == "Bearer fixture-token"
    # No future success is invented after a missed run: the same baseline remains, regardless of elapsed days.
    assert ci_jobs.daily_base(env, fetch=fetch) == base
    # A historical success from the time-based planner cannot certify the new coverage contract.
    (root / "scripts/ci_jobs.py").write_text("# previous planner\n")
    assert ci_jobs.daily_base(env, fetch=fetch) is None


@pytest.mark.parametrize(
    "environ", [{}, {"GH_TOKEN": "fixture-token"}, {"GITHUB_REPOSITORY": "../other", "GH_TOKEN": "fixture-token"}]
)
def test_an_unavailable_or_invalid_daily_identity_falls_back_to_the_full_suite(environ):
    def unexpected(*args, **kwargs):
        pytest.fail("an unauthenticated or malformed request was sent")

    assert ci_jobs.daily_base(environ, fetch=unexpected) is None


def test_the_first_daily_run_or_unreadable_baseline_runs_all_suites_and_python_cells(tmp_path, monkeypatch):
    monkeypatch.setattr(ci_jobs, "daily_base", lambda env: None)
    out = outputs_of(tmp_path, ["--event", "schedule"], {"GITHUB_REPOSITORY": "example/kit"})
    assert (out["images"], out["overhead"]) == ("true", "true")
    assert json.loads(out["cells"]) == ci_jobs.cell_shards("all")
    assert len(json.loads(out["kind"])) == len(json.loads(out["oldest"])) == len(ci_jobs.kind_shards())


@pytest.mark.parametrize(
    "report",
    [
        None,
        {},
        {"workflow_runs": None},
        {"workflow_runs": [None]},
        {"workflow_runs": [{"head_repository": "other/kit"}]},
    ],
)
def test_malformed_daily_history_cannot_reduce_coverage(report):
    env = {"GITHUB_REPOSITORY": "example/kit", "GH_TOKEN": "fixture-token"}
    assert ci_jobs.daily_base(env, fetch=lambda *args, **kwargs: io.BytesIO(json.dumps(report).encode())) is None


def test_a_daily_history_failure_cannot_reduce_coverage():
    def unavailable(*args, **kwargs):
        raise OSError("unavailable")

    assert (
        ci_jobs.daily_base({"GITHUB_REPOSITORY": "example/kit", "GH_TOKEN": "fixture-token"}, fetch=unavailable) is None
    )


def test_the_labels_ask_for_the_long_jobs():
    full = ci_jobs.select("pull_request", ["run-full-ci"], ["README.md"])
    assert (full["e2e"], full["e2e-oldest"], full["overhead"]) == (True, True, False)
    benchmark = ci_jobs.select("pull_request", ["benchmark"], ["README.md"])
    assert (benchmark["e2e"], benchmark["e2e-oldest"], benchmark["overhead"]) == (False, False, True)
    other = ci_jobs.select("pull_request", ["dependencies"], ["README.md"])
    assert (other["e2e"], other["e2e-oldest"], other["overhead"]) == (False, False, False)


def test_every_file_left_out_is_still_there():
    files = tracked()
    for pattern, reason in ci_jobs.NOT_E2E:
        assert reason.strip()
        assert any(ci_jobs.matches(pattern, path) for path in files), f"{pattern} matches no file: remove it"


def test_nothing_the_end_to_end_job_builds_deploys_runs_or_reads_is_left_out():
    seen = (
        "e2e/",
        "chart/impact-ai/",
        "python/src/",
        "python/tools/",
        "python/tests/image/",
        "nodejs/src/",
        "nodejs/shims/",
        "nodejs/trees/",
        "nodejs/tools/",
        "nodejs/tests/image/",
        "reporter/",
        "testing/mock/",
        "testing/apps/nodejs/",
    )
    read = {
        "Makefile",
        "mise.toml",
        ".github/workflows/ci.yml",
        "python/Dockerfile",
        "python/pyproject.toml",
        "python/uv.lock",
        "python/requirements.lock",
        "python/qualification.json",
        "nodejs/Dockerfile",
        "nodejs/qualification.json",
        "testing/apps/Dockerfile",
        "testing/apps/requirements.txt",
        "testing/apps/requirements-agents.txt",
        "testing/apps/requirements-langgraph.txt",
        "testing/apps/requirements-oldest.txt",
        "testing/apps/app_asgi.py",
        "testing/apps/app_agents.py",
        "testing/apps/app_ddtrace.py",
        "testing/apps/app_own_otel.py",
        "testing/apps/run_asgi.py",
        "scripts/build-images.sh",
        "scripts/ci_jobs.py",
        "scripts/e2e.sh",
        "scripts/lib.sh",
        "scripts/names.sh",
        "scripts/python-cells.sh",
        "scripts/qualify_python.py",
        "scripts/uninstall-cluster-kit.sh",
    }
    files = tracked()
    assert read <= set(files)
    hidden = sorted(path for path in files if (path in read or path.startswith(seen)) and not ci_jobs.sees(path))
    assert hidden == []


def test_the_kind_shards_run_every_module_of_the_suite_once_in_order():
    shards = ci_jobs.kind_shards()
    named = [module for shard in shards for module in shard["tests"].split()]
    assert sorted(named) == ci_jobs.modules() and len(named) == len(set(named))
    assert all(shard["tests"].split() == sorted(shard["tests"].split()) for shard in shards)
    assert [shard["shard"] for shard in shards] == ["1", "2", "3", "4"]
    # what builds on the cluster another module left stays with it
    together = {
        "e2e/test_8_uninstall.py": "e2e/test_8_auto_cover.py",
        "e2e/test_5_uninstall.py": "e2e/test_1_install.py",
    }
    for module, before in together.items():
        (shard,) = [s["tests"].split() for s in shards if module in s["tests"].split()]
        assert before in shard


def test_a_module_no_shard_names_runs_in_one_more(monkeypatch):
    modules = ci_jobs.modules()
    monkeypatch.setattr(ci_jobs, "modules", lambda: [*modules, "e2e/test_10_new.py"])
    assert ci_jobs.kind_shards()[-1] == {"shard": "5", "tests": "e2e/test_10_new.py"}


def test_the_workflow_reads_matrices_and_flags(tmp_path):
    changed = tmp_path / "changed.txt"
    changed.write_text("python/src/impact_instrumentation/detect.py\n")
    summary = tmp_path / "summary"
    argv = ["--paths", str(changed), "--label", "run-full-ci", "--label", "benchmark"]
    outputs = outputs_of(tmp_path, argv, {"GITHUB_STEP_SUMMARY": str(summary)})
    assert json.loads(outputs["test"]) == ["checks", "python", "nodejs", "nodejs-libraries", "java", "dotnet"]
    assert outputs["images"] == "true"
    assert [shard["shard"] for shard in json.loads(outputs["kind"])] == ["1", "2", "3", "4"]
    assert json.loads(outputs["containers"]) == ["python", "nodejs-22", "nodejs-24", "nodejs-26"]
    assert json.loads(outputs["oldest"]) == json.loads(outputs["kind"])
    assert (outputs["cells"], outputs["overhead"]) == ("[]", "true")
    assert "| overhead | runs | the benchmark label |" in summary.read_text()


def test_a_job_that_does_not_run_gets_an_empty_matrix(tmp_path):
    changed = tmp_path / "changed.txt"
    changed.write_text("README.md\n")
    out = tmp_path / "output"
    assert ci_jobs.main(["--paths", str(changed)], {"GITHUB_OUTPUT": str(out)}) == 0
    outputs = dict(line.split("=", 1) for line in out.read_text().splitlines())
    assert (outputs["images"], outputs["kind"], outputs["containers"], outputs["oldest"]) == ("false", "[]", "[]", "[]")


def test_a_draft_runs_the_test_parts_only_whatever_its_labels(tmp_path):
    labels = ["run-full-ci", "benchmark"]
    jobs = ci_jobs.select("pull_request", labels, ["python/src/impact_instrumentation/detect.py"], draft=True)
    assert jobs["test"] == ["checks", "python", "nodejs", "nodejs-libraries", "java", "dotnet"]
    assert (jobs["e2e"], jobs["e2e-oldest"], jobs["overhead"]) == (False, False, False)
    changed = tmp_path / "changed.txt"
    changed.write_text("python/src/impact_instrumentation/detect.py\n")
    out = tmp_path / "output"
    argv = ["--paths", str(changed), "--draft", "--label", "run-full-ci"]
    assert ci_jobs.main(argv, {"GITHUB_OUTPUT": str(out)}) == 0
    outputs = dict(line.split("=", 1) for line in out.read_text().splitlines())
    assert json.loads(outputs["test"]) == ["checks", "python", "nodejs", "nodejs-libraries", "java", "dotnet"]
    assert (outputs["images"], outputs["kind"], outputs["oldest"], outputs["overhead"]) == (
        "false",
        "[]",
        "[]",
        "false",
    )


def cells_and_images(shards):
    import qualify_python as qualify  # noqa: PLC0415

    return [(qualify.cells(job["cells"].split()), qualify.fixtures(job["cells"].split())) for job in shards]


def test_every_cell_runs_once_in_jobs_of_whole_images_that_fit_the_job():
    """79 fixture images in one job did not fit its 12 minutes (6 December 2026): cells that share an image run in one
    job, no image is built twice, and no job builds more than CELL_FIXTURES."""
    import qualify_python as qualify  # noqa: PLC0415

    shards = ci_jobs.cell_shards("all")
    assert [job["shard"] for job in shards] == [str(number) for number in range(1, len(shards) + 1)]
    found = cells_and_images(shards)
    cells = [cell for job_cells, _ in found for cell in job_cells]
    images = [image for _, job_images in found for image in job_images]
    assert sorted(cells) == sorted(qualify.cells(list(qualify.LIBRARIES))), "every cell, once"
    assert len(images) == len(set(images)) == len(qualify.fixtures(list(qualify.LIBRARIES))), "every image, once"
    assert all(len(job_images) <= ci_jobs.CELL_FIXTURES for _, job_images in found)


def test_a_change_s_cells_keep_their_pythons_and_a_few_run_in_one_job():
    import qualify_python as qualify  # noqa: PLC0415

    selected = "crewai agno@3.12 openai@3.12"
    shards = ci_jobs.cell_shards(selected)
    assert len(shards) == 1
    assert sorted(qualify.cells(shards[0]["cells"].split())) == sorted(qualify.cells(qualify.parse(selected)))
    assert ci_jobs.cell_shards("") == [], "no cell, no job"

# SPDX-License-Identifier: Apache-2.0

"""Each image test finds the images it needs in the CI part that runs it.

`make ci-python` builds the `core-python` group of scripts/lib.sh and runs `make test-image`, whose tests name their
application images in python/tests/image. A test that names an image no group of its part builds fails in CI with
"missing images", and nowhere else, because a workstation has built everything: this reads both and compares them.

The Node.js tests run in two parts, `make ci-nodejs` and `make ci-nodejs-libraries`, each of which builds only
the fixture directories (testing/apps/nodejs/versions) its tests run in, to fit the twelve minutes of its job.
"""

from __future__ import annotations

import ast
import os
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import ci_jobs  # noqa: E402

IMAGE_TESTS = ROOT / "python" / "tests" / "image"
PREFIX = "localhost/impact-instrumentation"
# `make test-image` selects -m "image and not tracers and not agents"; these marks belong to other targets
OTHER_TARGETS = {"tracers", "agents", "langsmith", "cells", "gateways", "lambda_rie"}


def marks(node: ast.AST) -> set[str]:
    """The pytest marks a decorator list or a `pytestmark` assignment names."""
    found = set()
    for child in ast.walk(node):
        if isinstance(child, ast.Attribute) and isinstance(child.value, ast.Attribute) and child.value.attr == "mark":
            found.add(child.attr)
    return found


def literal(node: ast.AST) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def images_named_in(tree: ast.AST) -> set[str]:
    """The fixture images `app_image("3.12", "kind")` and `f"{APP_PREFIX}:3.12-alpine"` name, as references."""
    found = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "app_image":
            args = [literal(a) for a in node.args]
            if args and all(a is not None for a in args) and len(args) <= 2:
                python, kind = args[0], (args[1] if len(args) == 2 else "")
                found.add(f"{PREFIX}/fixture-app{'-' + kind if kind else ''}:{python}")
        elif isinstance(node, ast.JoinedStr):
            parts = [v.value for v in node.values]
            if (
                len(parts) == 2
                and isinstance(parts[0], ast.FormattedValue)
                and getattr(parts[0].value, "id", "") == "APP_PREFIX"
            ):
                found.add(f"{PREFIX}/fixture-app{literal(parts[1])}")
    return found


def needed_by_test_image() -> dict[str, str]:
    """image -> the test that needs it, for the tests `make test-image` runs."""
    needed: dict[str, str] = {}
    for path in sorted(IMAGE_TESTS.glob("test_*.py")):
        tree = ast.parse(path.read_text())
        module_marks = set()
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == "pytestmark" for t in node.targets):
                module_marks = marks(node)
        helpers = [n for n in tree.body if isinstance(n, ast.FunctionDef) and not n.name.startswith("test_")]
        tests = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name.startswith("test_")]
        selected = [
            t
            for t in tests
            if "image" in (module_marks | marks(ast.Module(body=t.decorator_list, type_ignores=[])))
            and not (OTHER_TARGETS & (module_marks | marks(ast.Module(body=t.decorator_list, type_ignores=[]))))
        ]
        if not selected:
            continue
        for node in [*selected, *helpers]:
            for image in images_named_in(node):
                needed.setdefault(image, f"{path.name}::{getattr(node, 'name', '')}")
    return needed


def built_by(group: str, tmp_path: Path) -> set[str]:
    """The images `scripts/build-images.sh <group>` builds, read from the `-t` of the builds a stand-in engine saw."""
    log = tmp_path / "built"
    engine = tmp_path / "engine"
    engine.write_text(
        '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do if [ "$1" = -t ]; then echo "$2" >>"$BUILT_LOG"; fi; shift; done\n'
    )
    engine.chmod(engine.stat().st_mode | stat.S_IXUSR)
    env = {**os.environ, "CONTAINER": str(engine), "BUILT_LOG": str(log), "TAG": "dev"}
    subprocess.run(  # noqa: S603 - the repository's own script, with a stand-in engine that builds nothing
        ["bash", "scripts/build-images.sh", group],  # noqa: S607
        cwd=ROOT,
        env=env,
        check=True,
        capture_output=True,
    )
    return set(log.read_text().split())


def test_every_image_make_test_image_needs_is_built_by_make_ci_python(tmp_path):
    needed = needed_by_test_image()
    assert f"{PREFIX}/fixture-app-google-adk:3.12" in needed and f"{PREFIX}/fixture-app:3.12" in needed, needed
    built = built_by("core-python", tmp_path)
    missing = {image: test for image, test in needed.items() if image not in built}
    assert not missing, f"`make ci-python` does not build what these tests need (image: test): {missing}"


# --- the Node.js parts -----------------------------------------------------------------------------------------

NODEJS_TESTS = ROOT / "nodejs" / "tests" / "image"
FIXTURE_DIRS = {path.name for path in (ROOT / "testing" / "apps" / "nodejs" / "versions").iterdir() if path.is_dir()}
LIBRARY_TEST_FILES = {"test_nodejs_libraries.py", "test_nodejs_routes.py"}
# the tests no Node.js part of `make ci` runs: the matrix (the end-to-end job) and LangSmith's (`make test-langsmith`)
NOT_IN_A_PART = {"test_nodejs_matrix.py", "test_nodejs_langsmith.py"}
NODES = ("22", "24", "26")


def fixture_dirs_named_in(path: Path) -> set[str]:
    """The directories of the Node.js fixtures a test file names: a string that is one, or `/apps/<one>`."""
    found = set()
    for node in ast.walk(ast.parse(path.read_text())):
        value = literal(node)
        if value is None:
            continue
        name = value.removeprefix("/apps/").split("/")[0].split(":")[0]
        if name in FIXTURE_DIRS and (name == value or value.startswith("/apps/")):
            found.add(name)
    return found


def nodejs_builds(group: str, tmp_path: Path) -> dict[str, dict[str, str]]:
    """image -> its build arguments, for the builds of `scripts/build-images.sh <group>` a stand-in engine saw."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    log = tmp_path / "builds"
    engine = tmp_path / "engine"
    # one write a build, as the builds run in parallel: each argument, then @@, each followed by a unit separator
    engine.write_text('#!/usr/bin/env bash\nprintf \'%s\\037\' "$@" @@ >>"$BUILT_LOG"\n')
    engine.chmod(engine.stat().st_mode | stat.S_IXUSR)
    env = {**os.environ, "CONTAINER": str(engine), "BUILT_LOG": str(log), "TAG": "dev"}
    subprocess.run(  # noqa: S603 - the repository's own script, with a stand-in engine that builds nothing
        ["bash", "scripts/build-images.sh", group],  # noqa: S607
        cwd=ROOT,
        env=env,
        check=True,
        capture_output=True,
    )
    builds = {}
    for record in log.read_text().split("@@\037"):
        words = record.split("\037")
        if "-t" not in words:
            continue
        builds[words[words.index("-t") + 1]] = dict(
            word.split("=", 1) for before, word in zip(words, words[1:], strict=False) if before == "--build-arg"
        )
    return builds


def apps_of(builds: dict[str, dict[str, str]], node: str) -> set[str]:
    return set(builds[f"{PREFIX}/fixture-node:{node}"].get("APPS", "").split())


def part_files(libraries: bool) -> list[Path]:
    return [
        path
        for path in sorted(NODEJS_TESTS.glob("test_nodejs_*.py"))
        if path.name not in NOT_IN_A_PART and (path.name in LIBRARY_TEST_FILES) == libraries
    ]


def test_each_nodejs_part_builds_the_images_and_fixture_directories_its_tests_run_in(tmp_path):
    for group, libraries in (("nodejs-core", False), ("nodejs-libraries", True)):
        builds = nodejs_builds(group, tmp_path / group)
        assert {f"{PREFIX}/nodejs:dev", f"{PREFIX}/mock:dev"} <= set(builds), group
        assert {f"{PREFIX}/fixture-node:{node}" for node in NODES} <= set(builds), group
        needed = set().union(*(fixture_dirs_named_in(path) for path in part_files(libraries)))
        assert needed, group
        for node in NODES:
            installed = apps_of(builds, node)
            assert installed <= FIXTURE_DIRS, (group, node, installed - FIXTURE_DIRS)
        # Node 24 is the Node every test runs on; the fixtures that run on every Node are named in the tests' parameters
        assert needed <= apps_of(builds, "24"), (group, needed - apps_of(builds, "24"))
        if libraries:
            on_every_node = {"langchain-1", "openai-agents-0", "mcp-1", "mastra-1"}
            assert on_every_node <= apps_of(builds, "22") and on_every_node <= apps_of(builds, "26")
        else:
            # the core tests run on every Node, in every fixture they name
            assert needed <= apps_of(builds, "22") and needed <= apps_of(builds, "26")


def test_the_nodejs_parts_leave_out_the_versions_only_the_matrix_runs():
    """The old versions and the libraries' older majors are the matrix's (the end-to-end job), not `make ci`'s."""
    core = (ROOT / "scripts" / "lib.sh").read_text()
    for variant in sorted(FIXTURE_DIRS):
        if variant.endswith("-old"):
            assert not any(variant in fixture_dirs_named_in(path) for path in part_files(False) + part_files(True))
    assert 'local nodejs_core_apps="' in core and 'local nodejs_libraries_apps="' in core


def test_the_core_and_the_library_tests_together_are_every_nodejs_test_make_ci_ran_before(tmp_path):
    def collected(target: str | None) -> set[str]:
        if target is None:
            command = ["pytest", "-c", "python/pyproject.toml", "--rootdir", "."]
            command += ["nodejs/tests/image", "-m", "nodejs and not matrix"]
        else:
            out = subprocess.run(  # noqa: S603
                ["make", "--no-print-directory", "-n", target],  # noqa: S607
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            # under `make test-chart` the dry run also prints make's own directory notices
            command = shlex.split([line for line in out.splitlines() if " pytest " in line][-1])
            command = command[command.index("pytest") :]
        # the same selection, from this interpreter, only collected
        words = [sys.executable, "-m", *command[:1], "--collect-only", "-q", "-p", "no:cacheprovider", *command[1:]]
        words = [w for w in words if w not in ("-v", "-n", "3")]
        found = subprocess.run(  # noqa: S603
            words, cwd=ROOT, capture_output=True, text=True, check=True
        ).stdout.splitlines()
        return {line for line in found if "::" in line}

    everything, core, libraries = collected(None), collected("test-nodejs-core"), collected("test-nodejs-libraries")
    assert core and libraries and not core & libraries
    assert core | libraries == everything
    assert {line.split("::")[0].rsplit("/", 1)[-1] for line in libraries} == LIBRARY_TEST_FILES
    assert {line.split("::")[0].rsplit("/", 1)[-1] for line in core}.isdisjoint(LIBRARY_TEST_FILES)


def test_make_ci_runs_every_part_and_every_part_builds_what_it_names():
    makefile = (ROOT / "Makefile").read_text()
    ci = re.search(r"^ci:(.*?)##", makefile, re.MULTILINE).group(1).split()
    assert ci == [f"ci-{part}" for part in ci_jobs.TEST_PARTS]
    for part, groups in (
        ("nodejs", ("images-nodejs-core", "test-nodejs-core")),
        ("nodejs-libraries", ("images-nodejs-libraries", "test-nodejs-libraries")),
    ):
        line = re.search(rf"^ci-{part}:(.*?)##", makefile, re.MULTILINE).group(1).split()
        assert set(groups) <= set(line), part

# SPDX-License-Identifier: Apache-2.0
"""The fixture image (testing/apps/nodejs/Dockerfile) gives each fixture directory the sources the matrix and the local
runner (nodejs/tests/image/matrix_cells.py) say it has: one table, two readers."""

from __future__ import annotations

import fnmatch
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "nodejs" / "tests" / "image"))
sys.path.insert(0, str(ROOT / "python" / "tests" / "image"))

import matrix_cells  # noqa: E402

DOCKERFILE = (ROOT / "testing" / "apps" / "nodejs" / "Dockerfile").read_text()
SOURCES = ROOT / "testing" / "apps" / "nodejs" / "src"
VERSIONS = ROOT / "testing" / "apps" / "nodejs" / "versions"
ARM = re.compile(r"^\s*([\w*|-]+)\) cp (.+?) \"\$dir\" ;; \\$", re.MULTILINE)


def arms() -> list[tuple[list[str], tuple[str, ...]]]:
    return [
        (pattern.split("|"), tuple(Path(file).name for file in files.split()))
        for pattern, files in ARM.findall(DOCKERFILE)
    ]


def built_with(directory: str) -> tuple[str, ...]:
    """What the Dockerfile's `case` copies beside a directory: the first arm that matches, as the shell takes it."""
    for patterns, files in arms():
        if any(fnmatch.fnmatch(directory, pattern) for pattern in patterns):
            return files
    return ()


def test_every_fixture_of_the_matrix_gets_in_the_image_the_sources_the_local_runner_gives_it():
    known = [*matrix_cells.VARIANTS, *matrix_cells.OTHER_SOURCES]
    assert known
    for directory in known:
        assert (VERSIONS / directory).is_dir(), f"{directory} has no fixture directory"
        assert built_with(directory) == matrix_cells.sources_of(directory), directory


def test_every_source_a_fixture_is_given_exists():
    for directory in [*matrix_cells.VARIANTS, *matrix_cells.OTHER_SOURCES]:
        for source in matrix_cells.sources_of(directory):
            assert (SOURCES / source).is_file(), f"{directory}: {source}"


def test_every_fixture_directory_belongs_to_a_cell_or_a_named_test_workload():
    known = {*matrix_cells.VARIANTS, *matrix_cells.OTHER_SOURCES}
    assert {path.name for path in VERSIONS.iterdir() if path.is_dir()} == known


def test_the_oldest_fixture_of_a_series_has_the_cell_of_its_newest():
    """`<name>-old` is the same workload as `<name>`, at the oldest release the image traces: one cell of the
    qualification."""
    for name, variant in matrix_cells.VARIANTS.items():
        if name.endswith("-old"):
            assert variant is matrix_cells.VARIANTS[name.removesuffix("-old")], name

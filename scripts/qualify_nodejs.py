#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Write nodejs/qualification.json from the cells the Node.js matrix measured.

    python3 scripts/qualify_nodejs.py build/qualification nodejs/qualification.json

`make qualify` runs the matrix (nodejs/tests/image/test_nodejs_matrix.py) with QUALIFY_DIR set, which makes every cell
write its answer to a file of its own there instead of comparing it with the committed table, and then runs this. The
file is sorted, so that a change of one cell shows as a small diff.

A major version of a library can have more than one fixture (the oldest and the newest release the image traces of it):
their answers are one cell, carrying the newest version, and it traces only where every one of them does. Standard
library only.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

SCHEMA = "impact.nodejs.qualification.v1"
FIELDS = {"node", "tree", "module", "library", "major", "version", "started", "traced"}


def key(cell: dict) -> tuple:
    return (cell["node"], cell["module"], cell["library"], cell["major"])


def assemble(directory: Path) -> dict:
    cells = [json.loads(path.read_text()) for path in sorted(directory.glob("*.json"))]
    if not cells:
        raise SystemExit(f"no cells in {directory}: run the matrix first (make qualify)")
    for cell in cells:
        if set(cell) != FIELDS:
            raise SystemExit(f"a cell with the fields {sorted(cell)}, expected {sorted(FIELDS)}: {cell}")
    return {"schema": SCHEMA, "cells": sorted(merge(cells), key=key)}


def version_key(version: str) -> tuple:
    return tuple(int(part) if part.isdigit() else 0 for part in version.replace("-", ".").split("."))


def merge(cells: list[dict]) -> list[dict]:
    """One cell for every Node, module system, library and major version: the newest version's, traced only if all
    were."""
    grouped: dict[tuple, list[dict]] = {}
    for cell in cells:
        grouped.setdefault(key(cell), []).append(cell)
    merged = []
    for place, group in grouped.items():
        versions = [cell["version"] for cell in group]
        if len(versions) != len(set(versions)):
            raise SystemExit(f"two cells for the same Node, module system, library and version: {place} {versions}")
        trees = {cell["tree"] for cell in group if cell["tree"]}  # a workload that never reported has none
        if len(trees) > 1:
            raise SystemExit(f"cells of one major version with different payload trees: {place}")
        newest = max(group, key=lambda cell: version_key(cell["version"]))
        merged.append(
            {
                **newest,
                "tree": next(iter(trees), None),
                "started": all(cell["started"] for cell in group),
                "traced": all(cell["traced"] for cell in group),
            }
        )
    return merged


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    table = assemble(Path(argv[0]))
    Path(argv[1]).write_text(json.dumps(table, indent=2) + "\n")
    traced = sum(1 for cell in table["cells"] if cell["traced"])
    print(f"{argv[1]}: {len(table['cells'])} cells, {traced} traced", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

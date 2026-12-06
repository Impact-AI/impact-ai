# SPDX-License-Identifier: Apache-2.0

"""The qualification matrix of the Node.js image: Node 22, 24 and 26, as CommonJS and as ES modules, with the SDKs of
OpenAI (4 to 7), Anthropic (from 0.134), Amazon Bedrock Runtime and Agent Runtime, LangChain.js and LangGraph.js, the
Vercel AI SDK 7, the OpenAI Agents SDK, Google's Gen AI SDK and Agent Development Kit and Mistral's, each in the
oldest and
the newest series the image traces, against the mock providers.

Every cell runs a fixture workload with the payload injected and asks: did the workload start, and did each model call
arrive as the spans it makes, with its content? (nodejs/tests/image/matrix_cells.py says which and measures it; the
local
runner scripts/qualify_nodejs_local.py asks the same of the same fixtures without containers.)
nodejs/qualification.json holds the answers. This test holds them to it: when a cell changes (a new version of a
library,
a different Node) it fails and says to run `make qualify`, which runs the matrix again and writes the file. A major
version
with a fixture for its oldest and one for its newest release is one cell of the file, carrying the newest version, and
traced only where both are. ES modules run with IMPACT_NODEJS_ESM=on here, so that the matrix finds what works; whether
the preload uses the answers is the next test's business.
"""

from __future__ import annotations

import functools
import json
import os
from pathlib import Path

import pytest
from matrix_cells import MODULES, VARIANTS, measure

from nodejs_support import (
    IMAGE,
    NODES,
    QUALIFICATION,
    app_image,
    require_images,
    run,
)

CELLS = [(node, module, variant) for node in NODES for module in MODULES for variant in VARIANTS]
WRITE_TO = os.environ.get("QUALIFY_DIR")


def version_key(version: str) -> tuple:
    return tuple(int(part) if part.isdigit() else 0 for part in version.replace("-", ".").split("."))


@functools.cache
def installed(node: str, variant: str) -> str:
    package = VARIANTS[variant].package
    out = run(
        "run",
        "--rm",
        "--entrypoint",
        "node",
        app_image(node),
        "-p",
        f"require('/apps/{variant}/node_modules/{package}/package.json').version",
    ).stdout
    return out.strip()


def shape(cell: dict) -> dict:
    """What a cell says. The tree is the one the setup report names, which reaches the mock before the application
    breaks only on some Node.js releases (a workload that breaks while it loads, as OpenAI's SDK 4 does as an ES
    module):
    of a cell that is not traced it is not part of the answer."""
    return cell if cell["traced"] else {**cell, "tree": None}


def key(cell: dict) -> tuple:
    return (cell["node"], cell["module"], cell["library"], cell["major"])


@pytest.mark.nodejs
@pytest.mark.matrix
@pytest.mark.parametrize(("node", "module", "variant"), CELLS, ids=[f"node{n}-{m}-{v}" for n, m, v in CELLS])
def test_the_cell_is_what_the_qualification_says(start_app, mock, node, module, variant):
    require_images(IMAGE, app_image(node))

    def start(command, directory, env):
        return start_app(node, command, directory=directory, env=env)

    result = measure(start, mock, node, module, variant, installed(node, variant))
    if WRITE_TO:
        Path(WRITE_TO).mkdir(parents=True, exist_ok=True)
        (Path(WRITE_TO) / f"node{node}-{module}-{variant}.json").write_text(json.dumps(result, indent=2) + "\n")
        return
    committed = {key(c): c for c in json.loads(QUALIFICATION.read_text())["cells"]}
    assert key(result) in committed, f"no cell for {key(result)} in nodejs/qualification.json: run `make qualify`"
    cell = committed[key(result)]
    if result["version"] == cell["version"]:
        assert shape(result) == shape(cell), (
            f"the cell changed: run `make qualify`\n  now:       {result}\n  committed: {cell}"
        )
        return
    # the oldest release of a major version: the cell carries the newest, and traces only where this one does too
    assert version_key(result["version"]) < version_key(cell["version"]), (result, cell)
    assert {k: v for k, v in shape(result).items() if k not in {"version", "started", "traced"}} == {
        k: v for k, v in shape(cell).items() if k not in {"version", "started", "traced"}
    }
    assert result["started"] >= cell["started"] and result["traced"] >= cell["traced"], (
        f"the cell changed: run `make qualify`\n  now:       {result}\n  committed: {cell}"
    )


@pytest.mark.nodejs
@pytest.mark.matrix
def test_the_qualification_holds_every_cell_of_the_matrix_and_nothing_else():
    table = json.loads(QUALIFICATION.read_text())
    assert table["schema"] == "impact.nodejs.qualification.v1"
    expected = {(int(n), m, VARIANTS[v].library, int(installed(n, v).split(".")[0])) for n, m, v in CELLS}
    assert {key(c) for c in table["cells"]} == expected
    assert table["cells"] == sorted(table["cells"], key=key), "written sorted, so that a change shows as a small diff"


@pytest.mark.nodejs
@pytest.mark.matrix
def test_commonjs_is_traced_everywhere_the_matrix_ran():
    """The first claim of Node.js coverage: an uninstrumented Node.js workload, Node 22.15 or later, CommonJS, with a
    library
    of the matrix: covered."""
    table = json.loads(QUALIFICATION.read_text())
    failing = [c for c in table["cells"] if c["module"] == "cjs" and not (c["started"] and c["traced"])]
    assert failing == []

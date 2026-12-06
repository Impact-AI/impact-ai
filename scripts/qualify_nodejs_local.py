#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Run the Node.js qualification matrix without containers, on Node.js binaries of the machine.

    python3 scripts/qualify_nodejs_local.py prepare [--work DIR]
    python3 scripts/qualify_nodejs_local.py cells --node 22=/path/to/node --node 24=... --node 26=... [--out DIR]
    python3 scripts/qualify_nodejs_local.py overhead --node 22=/path/to/node [--variant express]
    python3 scripts/qualify_nodejs.py build/qualification nodejs/qualification.json

It answers the question `make qualify` answers, with what a developer's machine has: the payload is assembled from
nodejs/ with nodejs/tools/assemble_payload.mjs exactly as the image's build does, every fixture of
testing/apps/nodejs/versions is installed from its lock file (`npm ci --ignore-scripts`) and given the sources the image
builder gives it, the mock server runs as a process, and each cell starts its workload with the preload required, as the
Operator would. The cells are measured by nodejs/tests/image/matrix_cells.py, the code the container matrix runs, and
written in the files qualify_nodejs.py reads. What it cannot show is the image itself (its layout, its user, its
architecture): `make test-nodejs` and `make test-nodejs-matrix` run those. Standard library only; it needs `npm`, the
Node.js binaries named on the command line, and network access to the npm registry for `prepare`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import signal
import statistics
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "nodejs" / "tests" / "image"))
sys.path.insert(0, str(ROOT / "python" / "tests" / "image"))

import matrix_cells  # noqa: E402
from local_native import Machine, NativeApp, NativeMock, parse_binaries  # noqa: E402

import nodejs_support  # noqa: E402

VERSIONS = ROOT / "testing" / "apps" / "nodejs" / "versions"
SOURCES = ROOT / "testing" / "apps" / "nodejs" / "src"
DEFAULT_WORK = ROOT / "build" / "qualify-local"
NPM = ["npm", "ci", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"]


def run(command: list[str], cwd: Path, what: str) -> None:
    result = subprocess.run(command, cwd=cwd, capture_output=True, text=True, check=False)  # noqa: S603
    if result.returncode != 0:
        raise SystemExit(f"{what} failed ({result.returncode}):\n{result.stdout}\n{result.stderr}")


def prepare_payload(work: Path, node: str) -> Path:
    """The payload as the image's build makes it: the trees installed from their lock file, then assembled."""
    build = work / "payload-build"
    shutil.rmtree(build, ignore_errors=True)
    shutil.copytree(ROOT / "nodejs" / "shims", build / "shims")
    shutil.copytree(ROOT / "nodejs" / "trees", build / "trees", ignore=shutil.ignore_patterns("node_modules"))
    for tree in sorted((build / "trees").iterdir()):
        run([*NPM[:4], "--install-links", *NPM[4:]], tree, f"npm ci in {tree.name}")
    out = work / "payload"
    shutil.rmtree(out, ignore_errors=True)
    run(
        [
            node,
            str(ROOT / "nodejs" / "tools" / "assemble_payload.mjs"),
            "--trees",
            str(build / "trees"),
            "--src",
            str(ROOT / "nodejs" / "src"),
            "--out",
            str(out),
            "--version",
            "0.0.0+local",
            "--license",
            str(ROOT / "LICENSE"),
            "--qualification",
            str(ROOT / "nodejs" / "qualification.json"),
        ],
        ROOT,
        "assemble_payload.mjs",
    )
    return out / "autoinstrumentation"


def prepare_fixture(work: Path, name: str) -> str:
    target = work / "apps" / name
    lock = (VERSIONS / name / "package-lock.json").read_bytes()
    stamp = target / "node_modules" / ".qualify-lock"
    if not (stamp.exists() and stamp.read_bytes() == lock):
        shutil.rmtree(target, ignore_errors=True)
        target.mkdir(parents=True)
        for file in ("package.json", "package-lock.json"):
            shutil.copy(VERSIONS / name / file, target / file)
        run(NPM, target, f"npm ci in {name}")
        stamp.write_bytes(lock)
    for source in matrix_cells.sources_of(name):
        shutil.copy(SOURCES / source, target / source)
    return name


def prepare(work: Path, node: str) -> Path:
    work.mkdir(parents=True, exist_ok=True)
    payload = prepare_payload(work, node)
    names = sorted(path.name for path in VERSIONS.iterdir() if path.is_dir())
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        for name in pool.map(lambda item: prepare_fixture(work, item), names):
            print(f"fixture {name}", file=sys.stderr)
    return payload


def one_cell(machine: Machine, out: Path, node: str, module: str, variant: str) -> dict:
    mock = NativeMock()
    started: list[NativeApp] = []

    def start(command: list[str], directory: str, env: dict[str, str]) -> NativeApp:
        app = machine.start(node, command, directory, mock, env)
        started.append(app)
        return app

    try:
        version = machine.installed(variant, matrix_cells.VARIANTS[variant].package)
        cell = matrix_cells.measure(start, mock, node, module, variant, version)
    finally:
        for app in started:
            app.stop()
        mock.stop()
    out.mkdir(parents=True, exist_ok=True)
    (out / f"node{node}-{module}-{variant}.json").write_text(json.dumps(cell, indent=2) + "\n")
    return cell


# What the budget of AGENTS.md counts: +1.5 ms of CPU per model call, +40 MiB and +2 s to start.
BUDGET = {"start_s": 2.0, "memory_mib": 40.0, "cpu_ms": 1.5}
SETTLE = SOURCES / "settle.cjs"
TICKS = os.sysconf("SC_CLK_TCK")


def process_figures(pid: int) -> tuple[float, float]:
    """(the resident memory in MiB, the CPU the process has used in seconds)."""
    status = Path(f"/proc/{pid}/status").read_text()
    resident = next(int(line.split()[1]) for line in status.splitlines() if line.startswith("VmRSS:"))
    stat = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return resident / 1024.0, (int(stat[11]) + int(stat[12])) / TICKS


def settled_memory(pid: int, timeout: float = 30.0) -> float:
    """The resident memory once the process has collected all its garbage (SIGUSR2, as the container harness does)."""
    os.kill(pid, signal.SIGUSR2)
    time.sleep(1.0)
    last = process_figures(pid)[0]
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        time.sleep(0.25)
        now = process_figures(pid)[0]
        if abs(now - last) <= 0.25:
            return now
        last = now
    raise AssertionError(f"the memory of {pid} was still moving {timeout:.0f} s after the collection")


def one_side(machine: Machine, node: str, module: str, variant: str, injected: bool, calls: int) -> dict:
    """One workload, started and asked `calls` times: seconds to the first answer of its probe, the memory after a
    collection and the CPU of a call."""
    spec = matrix_cells.VARIANTS.get(variant)
    script = spec.script if spec else variant
    handler = spec.calls[0].handler if spec else "openai"
    mock = NativeMock()
    app = machine.start(
        node,
        ["node", f"{script}.{'mjs' if module == 'esm' else 'cjs'}"],
        f"/apps/{variant}",
        mock,
        {"IMPACT_NODEJS_ESM": "on"} if injected else {},
        inject=injected,
        node_options=f"--expose-gc --require {SETTLE}",
    )
    started = time.monotonic()
    try:
        deadline = started + 120
        while True:
            try:
                if nodejs_support.http("GET", f"{app.url}/healthz", timeout=2)[0] == 200:
                    break
            except OSError:
                pass
            if time.monotonic() > deadline or app.process.poll() is not None:
                raise AssertionError(f"{variant} did not start\n{app.logs()[-1500:]}")
            time.sleep(0.02)
        start = time.monotonic() - started
        for _ in range(calls // 4):
            nodejs_support.ask(app, handler)
        before = process_figures(app.process.pid)[1]
        for _ in range(calls):
            nodejs_support.ask(app, handler)
        cpu = (process_figures(app.process.pid)[1] - before) / calls * 1000.0
        return {"start_s": start, "memory_mib": settled_memory(app.process.pid), "cpu_ms": cpu}
    finally:
        app.stop()
        mock.stop()


def overhead(args: argparse.Namespace) -> int:
    """The budget of AGENTS.md, measured on this machine: pairs of the same workload, plain and injected, one after the
    other, the median of the differences. A quiet machine and a few rounds make it steady; the container harness
    (make overhead) is the measurement that counts."""
    machine = Machine(args.work, parse_nodes(args.node))
    node = next(iter(machine.nodes))
    rows = []
    for variant in args.variant or ["express"]:
        for module in [args.module] if args.module else ["cjs", "esm"]:
            script = matrix_cells.VARIANTS[variant].script if variant in matrix_cells.VARIANTS else variant
            if not (machine.work / "apps" / variant / f"{script}.{'mjs' if module == 'esm' else 'cjs'}").exists():
                continue
            differences = []
            for _ in range(args.rounds):
                plain = one_side(machine, node, module, variant, False, args.calls)
                injected = one_side(machine, node, module, variant, True, args.calls)
                differences.append(
                    {key: injected[key] - plain[key] for key in BUDGET} | {"plain_start": plain["start_s"]}
                )
            median = {key: statistics.median(d[key] for d in differences) for key in [*BUDGET, "plain_start"]}
            over = [key for key in BUDGET if median[key] > BUDGET[key]]
            rows.append((variant, module, median, over))
            print(
                f"node{node} {module} {variant:<16} start {median['start_s']:+6.2f} s"
                f" (plain {median['plain_start']:.2f})"
                f"  memory {median['memory_mib']:+6.1f} MiB  cpu {median['cpu_ms']:+6.2f} ms/call"
                f"  {'OVER ' + ','.join(over) if over else 'within the budget'}",
                flush=True,
            )
    return 1 if any(row[3] for row in rows) else 0


def parse_nodes(values: list[str]) -> dict[str, str]:
    return parse_binaries(",".join(values))


def cells(args: argparse.Namespace) -> int:
    machine = Machine(args.work, parse_nodes(args.node))
    selected = args.variant or list(matrix_cells.VARIANTS)
    todo = [(n, m, v) for n in machine.nodes for m in matrix_cells.MODULES for v in selected]
    if args.module:
        todo = [item for item in todo if item[1] == args.module]
    started = time.monotonic()
    failed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = {pool.submit(one_cell, machine, args.out, *item): item for item in todo}
        for future in concurrent.futures.as_completed(futures):
            node, module, variant = futures[future]
            cell = future.result()
            ok = cell["started"] and cell["traced"]
            failed += 0 if ok else 1
            print(
                f"node{node:<3}{module:<4}{variant:<18}{cell['version']:<10}{'traced' if ok else 'NOT TRACED'}",
                flush=True,
            )
    print(f"{len(todo)} cells, {failed} not traced, {time.monotonic() - started:.0f} s", file=sys.stderr)
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["prepare", "cells", "overhead"])
    parser.add_argument("--work", type=Path, default=DEFAULT_WORK)
    parser.add_argument("--node", action="append", default=[], help="MAJOR=PATH of a Node.js binary (repeatable)")
    parser.add_argument("--out", type=Path, default=ROOT / "build" / "qualification")
    parser.add_argument("--variant", action="append", help="only this fixture directory (repeatable)")
    parser.add_argument("--module", choices=matrix_cells.MODULES)
    parser.add_argument("--jobs", type=int, default=6)
    parser.add_argument("--rounds", type=int, default=5, help="overhead: pairs of plain and injected runs")
    parser.add_argument(
        "--calls", type=int, default=100, help="overhead: calls measured for CPU (a quarter of them first)"
    )
    args = parser.parse_args(argv)
    if args.action == "prepare":
        nodes = parse_nodes(args.node)
        if not nodes:
            raise SystemExit("prepare needs one --node MAJOR=PATH to assemble the payload with")
        print(prepare(args.work, next(iter(nodes.values()))))
        return 0
    if args.action == "overhead":
        return overhead(args)
    return cells(args)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

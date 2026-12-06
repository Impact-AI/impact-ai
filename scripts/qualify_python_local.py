#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""The cells of the Python qualification without a container engine: each cell runs natively, in a virtual environment
of its own, with the package injected the way the Operator injects it.

    uv run --project python --frozen python scripts/qualify_python_local.py [options] SELECTION ...

SELECTION is what `scripts/qualify_python.py select` prints and `CELL_LIBRARIES` takes: a library (every Python), a
`library@python`, or `all`; a variant name (`pydantic-ai-slim-2`, see `qualify_python.py libraries` and VARIANTS) with
`--variant` runs that one cell. A cell is the same as in `python/tests/image/test_python_cells.py`: the fixture workload
of `testing/apps` is started under uvicorn with the payload on PYTHONPATH and the Operator's environment, calls the mock
providers (`testing/mock/server.py`, started here), and the cell asks whether it started and served, whether each model
call arrived as one span with provider, model and tokens, where its content arrived and, for an agent framework, whether
its agent and tool steps arrived; and what the process's global tracer provider is afterwards. It prints the cell as
JSON; `--out DIRECTORY` writes it as `QUALIFY_DIR` does (`qualify_python.py assemble` makes python/qualification.json of
those files) and `--check` compares each cell with the committed file as the container test does.

    --payload DIRECTORY   where the payload is assembled (python/tools/assemble_payload.py, once; `--rebuild` assembles
                          it again). The package's own files are copied into it from python/src on every run, so a
                          change to the package is measured at once.
    --cache DIRECTORY     the virtual environments, one per fixture and Python, made from the fixture's pins with uv and
                          reused while the pins are the same (default: a directory of its own in the temporary one)
    -j N                  cells at a time (default 4)
    --python 3.12,3.13    Pythons to run (default: the matrix's, 3.11 to 3.14); uv needs to find or fetch each

What this does not reproduce: the fixture images' operating system and their non-root user, the musl payload and
the Operator itself. The container test is the one CI runs; this one is for developing a cell (it reproduces an existing
cell exactly, which is how it was checked). Needs network access for uv and PyPI on the first run of a fixture.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "scripts"), str(ROOT / "python" / "tests" / "image")]

import test_python_cells as cells  # noqa: E402  - the container test's own reading of a cell, so the two agree

import qualify_python as q  # noqa: E402
from conftest import OPERATOR_ENV  # noqa: E402
from containers import attributes  # noqa: E402

APPS = ROOT / "testing" / "apps"
SRC = ROOT / "python" / "src"
GENERATED = {"_registry.py", "_qualification.py", "_version.py"}  # written by the payload's build, not in the source


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def http(method: str, url: str, body: dict | None = None, timeout: float = 30):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json"})  # noqa: S310
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310
            raw = response.read()
            try:
                return response.status, json.loads(raw)
            except ValueError:
                return response.status, raw
    except urllib.error.HTTPError as error:
        return error.code, error.read()
    except (OSError, urllib.error.URLError) as error:
        return 0, str(error)


class Mock:
    """The mock server (testing/mock/server.py) as a process of its own, with the reading side of containers.Mock."""

    def __init__(self) -> None:
        self.port = free_port()
        self.process = subprocess.Popen(  # noqa: S603
            [sys.executable, str(ROOT / "testing" / "mock" / "server.py"), "--port", str(self.port)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.url = f"http://127.0.0.1:{self.port}"
        for _ in range(100):
            if http("GET", self.url + "/healthz")[0] == 200:
                return
            time.sleep(0.1)
        raise SystemExit("the mock did not start")

    def reset(self) -> None:
        http("POST", self.url + "/_reset", {})

    def requests(self, path: str | None = None) -> list[dict]:
        return http("GET", f"{self.url}/_requests{'?path=' + path if path else ''}")[1]

    def spans(self) -> list[dict]:
        out = []
        for record in self.requests("/v1/traces"):
            for resource_spans in (record.get("json") or {}).get("resourceSpans", []):
                resource = attributes(resource_spans["resource"]["attributes"])
                for scope_spans in resource_spans["scopeSpans"]:
                    for span in scope_spans["spans"]:
                        attrs = attributes(span.get("attributes", []))
                        out.append(
                            {
                                **span,
                                "attrs": attrs,
                                "resource": resource,
                                "scope": scope_spans.get("scope", {}).get("name"),
                            }
                        )
        return out

    def close(self) -> None:
        self.process.terminate()
        self.process.wait(10)


def payload_root(directory: Path, *, rebuild: bool) -> Path:
    """The payload's directory (glibc, this machine's architecture), assembled on first use, with the package's own
    files copied in from python/src so that the cell measures the source tree."""
    tree = directory / "autoinstrumentation"
    if rebuild or not tree.is_dir():
        shutil.rmtree(directory, ignore_errors=True)
        arch = "arm64" if platform.machine() in ("aarch64", "arm64") else "amd64"
        subprocess.run(  # noqa: S603
            [
                sys.executable,
                str(ROOT / "python" / "tools" / "assemble_payload.py"),
                "--lock",
                str(ROOT / "python" / "requirements.lock"),
                "--src",
                str(SRC),
                "--out",
                str(directory),
                "--arch",
                arch,
                "--variants",
                "glibc",
                "--license",
                str(ROOT / "LICENSE"),
                "--notice",
                str(ROOT / "NOTICE"),
                "--qualification",
                str(ROOT / "python" / "qualification.json"),
            ],  # fmt: skip
            check=True,
        )
    package = tree / "impact_instrumentation"
    for source in (SRC / "impact_instrumentation").iterdir():
        if source.is_file() and source.name not in GENERATED and source.suffix in (".py", ".json"):
            shutil.copy2(source, package / source.name)
    shutil.copy2(SRC / "sitecustomize.py", tree / q.SITECUSTOMIZE / "sitecustomize.py")
    return tree


def venv(cache: Path, fixture: str, python: str) -> Path:
    """The virtual environment of a fixture on a Python, made from its pins and kept while they do not change."""
    pins = APPS / q.requirements(fixture)
    directory = cache / f"{fixture or 'app'}-{python}"
    stamp = directory / ".pins"
    text = pins.read_text()
    if not (stamp.exists() and stamp.read_text() == text):
        subprocess.run(  # noqa: S603
            ["uv", "venv", "--quiet", "--clear", "--python", python, str(directory)],  # noqa: S607
            check=True,
        )
        subprocess.run(  # noqa: S603
            ["uv", "pip", "install", "--quiet", "--python", str(directory / "bin" / "python"), "-r", str(pins)],  # noqa: S607
            check=True,
        )
        stamp.write_text(text)
    return directory


def measure(mock: Mock, tree: Path, cache: Path, python: str, name: str, logs: Path) -> tuple[dict, dict]:
    """One cell, as test_python_cells.measure makes it: (the cell, what the workload says of its process)."""
    variant = q.VARIANTS[name]
    environment = venv(cache, variant.fixture, python)
    result = {
        "python": python,
        "library": variant.library,
        "major": None,
        "version": None,
        "setting": variant.setting,
        "started": False,
        "traced": False,
        "content": None,
        "steps": False if variant.agent else None,
    }
    process: dict = {"provider": "unread"}
    mock.reset()
    port = free_port()
    env = {key: value for key, value in os.environ.items() if not key.startswith(("OTEL_", "PYTHONPATH"))}
    path = f"{tree / q.SITECUSTOMIZE}:{tree}"
    env.update(
        {
            "STUB_URL": mock.url,
            "PYTHONUNBUFFERED": "1",
            "AWS_ACCESS_KEY_ID": "AKIDSTUB",
            "AWS_SECRET_ACCESS_KEY": "stub",
            "AWS_DEFAULT_REGION": "us-east-1",
            "IMPACT_QUALIFICATION_MATRIX": "1",
            **OPERATOR_ENV,
            "PYTHONPATH": path,
            "IMPACT_OTLP_ENDPOINT": mock.url,
            "IMPACT_STATE_DIR": str(logs / f"state-{name}-{python}"),
        }
    )
    Path(env["IMPACT_STATE_DIR"]).mkdir(parents=True, exist_ok=True)
    log = (logs / f"{name}-{python}.log").open("w")
    app = subprocess.Popen(  # noqa: S603
        [str(environment / "bin" / "uvicorn"), f"{variant.app}:app", "--host", "127.0.0.1", "--port", str(port)],
        cwd=APPS,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(240):
            if http("GET", base + "/healthz")[0] == 200 or app.poll() is not None:
                break
            time.sleep(0.5)
        answers = [http("POST", base + route, {"prompt": cells.PROMPT}, timeout=90) for route in variant.requests]
        result["started"] = all(answer == (200, {"answer": cells.ANSWER}) for answer in answers)
        if result["started"]:
            calls = cells.model_calls(mock, variant.calls)
            result["traced"] = len(calls) == variant.calls and all(cells.complete(span) for span in calls)
            result["content"] = cells.content(calls)
            if variant.agent:
                result["steps"] = cells.steps(mock, calls, variant.steps_of == "tool")
            process = http("GET", base + "/otel/global-tracer-provider")[1]
    except AssertionError:
        pass  # the spans did not come: the cell says so
    finally:
        app.terminate()
        try:
            app.wait(10)
        except subprocess.TimeoutExpired:
            app.kill()
        log.close()
    found = subprocess.run(  # noqa: S603
        [str(environment / "bin" / "python"), "-I", "-c", cells.VERSION, variant.library],
        capture_output=True,
        text=True,
        check=False,
    )
    result["version"] = found.stdout.strip() or None
    result["major"] = q.series(result["version"])
    return result, process


def run_cell(args, tree: Path, cache: Path, logs: Path, python: str, name: str) -> dict:
    mock = Mock()
    try:
        result, process = measure(mock, tree, cache, python, name, logs)
    finally:
        mock.close()
    variant = q.VARIANTS[name]
    result["_process"] = process
    result["_expected_global"] = variant.global_provider
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("selection", nargs="+")
    parser.add_argument("--variant", action="store_true", help="the selection names variants, not libraries")
    parser.add_argument("--payload", type=Path)
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--python", default=",".join(q.PYTHONS))
    parser.add_argument("-j", type=int, default=4)
    args = parser.parse_args()

    scratch = Path(os.environ.get("IMPACT_CELLS_DIR") or Path(tempfile.gettempdir()) / "impact-python-cells")
    payload = args.payload or scratch / "payload"
    cache = args.cache or scratch / "venvs"
    logs = scratch / "logs"
    for directory in (cache, logs):
        directory.mkdir(parents=True, exist_ok=True)
    pythons = args.python.split(",")
    if args.variant:
        wanted = [(python, name) for name in args.selection for python in pythons]
        unknown = [name for name in args.selection if name not in q.VARIANTS]
        if unknown:
            raise SystemExit(f"no such variant: {unknown}; the matrix has {sorted(q.VARIANTS)}")
    else:
        chosen = q.parse(" ".join(args.selection)) if args.selection != ["all"] else list(q.LIBRARIES)
        wanted = [(python, name) for python, name in q.cells(chosen) if python in pythons]
    tree = payload_root(payload, rebuild=args.rebuild)
    # The environments first, one at a time per fixture (uv shares its cache), then the cells in parallel.
    for fixture, python in sorted({(q.VARIANTS[name].fixture, python) for python, name in wanted}):
        venv(cache, fixture, python)
    committed = {q.key(c): c for c in json.loads(q.TABLE.read_text())["cells"]} if args.check else {}
    failures = 0
    with ThreadPoolExecutor(max_workers=args.j) as pool:
        futures = [
            (python, name, pool.submit(run_cell, args, tree, cache, logs, python, name)) for python, name in wanted
        ]
        for python, name, future in futures:
            result = future.result()
            process, expected = result.pop("_process"), result.pop("_expected_global")
            problems = []
            if result["started"]:
                provider = process.get("provider") if isinstance(process, dict) else process
                if expected and provider != "GlobalProvider":
                    problems.append(f"the global tracer provider is {provider}, expected GlobalProvider")
                if not expected and provider not in (None, "ProxyTracerProvider"):
                    problems.append(f"the global tracer provider is {provider}")
            if args.check and q.key(result) in committed and committed[q.key(result)] != result:
                problems.append(f"differs from the committed cell {committed[q.key(result)]}")
            if args.check and q.key(result) not in committed:
                problems.append("has no committed cell")
            ok = result["started"] and result["traced"] and result["steps"] is not False and not problems
            failures += 0 if ok else 1
            print(f"{'ok  ' if ok else 'FAIL'} {python} {name} {json.dumps(result)} {'; '.join(problems)}", flush=True)
            if args.out:
                args.out.mkdir(parents=True, exist_ok=True)
                (args.out / f"python{python}-{name}.json").write_text(json.dumps(result, indent=2) + "\n")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

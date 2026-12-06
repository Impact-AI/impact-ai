# SPDX-License-Identifier: Apache-2.0

"""The overhead of the injected .NET workload, measured on a machine with a .NET and no container engine.

The same method as python/tests/overhead (one round: the workload without injection and the same workload injected, side
by side,
each pinned to a core of its own; start is the time to the first answer on /healthz; CPU per call is the processes' CPU
time over
the measured calls, the injected side's export included; memory is the working set at the end), with /proc in place of
the cgroup.
The budget is the one of gate.py for .NET. Run with the uv environment of python/:

    uv run --project python --frozen python dotnet/tests/native/overhead.py --dotnet DIR --agent DIR --app DLL [--rounds
    3]
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "python" / "tests" / "overhead"))

import native

from gate import gates_for

TICKS = os.sysconf("SC_CLK_TCK")
KIT = {
    "OTEL_DOTNET_AUTO_TRACES_ADDITIONAL_SOURCES": (
        "Experimental.Microsoft.Extensions.AI,Microsoft.SemanticKernel.Diagnostics,OpenAI.*"
    ),
    "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT": "true",
    "SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS": "true",
    "SEMANTICKERNEL_EXPERIMENTAL_GENAI_ENABLE_OTEL_DIAGNOSTICS_SENSITIVE": "true",
    "OPENAI_EXPERIMENTAL_ENABLE_OPEN_TELEMETRY": "true",
    "OTEL_DOTNET_AUTO_TRACES_INSTRUMENTATION_ENABLED": "false",
    "OTEL_DOTNET_AUTO_TRACES_ASPNETCORE_INSTRUMENTATION_ENABLED": "true",
    "OTEL_DOTNET_AUTO_TRACES_HTTPCLIENT_INSTRUMENTATION_ENABLED": "true",
    "OTEL_DOTNET_AUTO_METRICS_ENABLED": "false",
    "OTEL_DOTNET_AUTO_LOGS_ENABLED": "false",
    "OTEL_METRICS_EXPORTER": "none",
    "OTEL_LOGS_EXPORTER": "none",
}


def cpu_seconds(pid: int) -> float:
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / TICKS  # utime + stime


def working_set_mib(pid: int) -> float:
    """Anonymous and file-backed pages in use (the resident set), in MiB."""
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) / 1024
    raise RuntimeError("no VmRSS")


def start(args, mock, *, injected: bool, cpu: int | None) -> tuple[native.App, float]:
    env = {"STUB_URL": mock.url}
    if injected:
        agent = Path(args.agent)
        spec = {
            **KIT,
            "IMPACT_OTLP_ENDPOINT": mock.url,
            "DOTNET_STARTUP_HOOKS": str(agent / "impact" / "Impact.StartupHook.dll"),
        }
        env = native.injected_env(agent, env, spec)
    started = time.monotonic()
    app = native.App(Path(args.dotnet), Path(args.app), env, cpu=cpu)
    app.wait_ready()
    return app, time.monotonic() - started


def drive(app: native.App, calls: int, path: str) -> None:
    for _ in range(calls):
        status, _ = native.http("POST", f"{app.url}{path}", {})
        if status != 200:
            raise AssertionError(f"HTTP {status}\n{app.logs()[-2000:]}")


def llm_spans(mock: native.Mock) -> int:
    return sum(1 for s in mock.spans() if "gen_ai.operation.name" in s["attrs"])


def round_(args) -> dict:
    cpus = sorted(os.sched_getaffinity(0))
    plain_cpu, injected_cpu = (cpus[len(cpus) // 4], cpus[-1]) if len(cpus) >= 4 else (None, None)
    plain_mock, injected_mock = native.Mock(), native.Mock()
    apps = []
    try:
        plain, plain_start = start(args, plain_mock, injected=False, cpu=plain_cpu)
        apps.append(plain)
        injected, injected_start = start(args, injected_mock, injected=True, cpu=injected_cpu)
        apps.append(injected)
        for app in apps:
            drive(app, args.warmup, args.path)
        deadline = time.monotonic() + 20
        while llm_spans(injected_mock) < args.warmup and time.monotonic() < deadline:
            time.sleep(0.5)
        before = {id(a): cpu_seconds(a.process.pid) for a in apps}
        for app in apps:
            drive(app, args.calls, args.path)
        deadline = time.monotonic() + 20
        while llm_spans(injected_mock) < args.warmup + args.calls and time.monotonic() < deadline:
            time.sleep(0.5)
        time.sleep(0.5)
        after = {id(a): cpu_seconds(a.process.pid) for a in apps}
        spans = llm_spans(injected_mock)
        assert spans >= args.warmup + args.calls, f"{spans} model-call spans arrived"
        assert llm_spans(plain_mock) == 0
        side = lambda app, start_s: {  # noqa: E731
            "cpu_ms_per_call": (after[id(app)] - before[id(app)]) * 1000 / args.calls,
            "memory_mib": working_set_mib(app.process.pid),
            "start_s": start_s,
        }
        return {"plain": side(plain, plain_start), "injected": side(injected, injected_start)}
    finally:
        for app in apps:
            app.stop()
        plain_mock.stop()
        injected_mock.stop()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dotnet", required=True, help="the dotnet muxer")
    parser.add_argument("--agent", required=True, help="the unpacked image's /autoinstrumentation")
    parser.add_argument("--app", required=True, help="the fixture's Chat.dll")
    parser.add_argument("--path", default="/chat")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--warmup", type=int, default=100)
    parser.add_argument("--calls", type=int, default=300)
    parser.add_argument("--label", default="dotnet")
    args = parser.parse_args()
    rounds = [round_(args) for _ in range(args.rounds)]
    gates = gates_for("dotnet")
    median = {m: statistics.median(r["injected"][m] - r["plain"][m] for r in rounds) for m in gates}
    verdict = {m: ("ok" if median[m] <= gates[m][0] else "OVER") for m in gates}
    print(
        json.dumps(
            {
                "label": args.label,
                "rounds": rounds,
                "median": median,
                "budget": {m: g[0] for m, g in gates.items()},
                "verdict": verdict,
            },
            indent=2,
        )
    )
    return 0 if all(v == "ok" for v in verdict.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())

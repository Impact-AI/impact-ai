# SPDX-License-Identifier: Apache-2.0

"""Run a .NET fixture natively, as the Operator's injection runs it, and read what it sent (no container engine needed).

The container tests in dotnet/tests/image are the proofs CI runs. This is the same injection on a machine that has a
.NET
(a muxer, with the runtimes the cells name) and the upstream agent unpacked in the Operator's layout, plus the mock
(testing/mock/server.py) run as a process; see dotnet/tests/native/README.md.
"""

from __future__ import annotations

import base64
import gzip
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
UPSTREAM_PROFILER = "{918728DD-259F-4A6A-AC2B-B85E1B658318}"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http(method: str, url: str, body: dict | None = None, timeout: float = 30):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(  # noqa: S310 - loopback
        url, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - loopback
            raw = response.read()
            return response.status, json.loads(raw) if raw[:1] in (b"{", b"[") else raw.decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


class Mock:
    """testing/mock/server.py as a process on a loopback port: the model provider stub and the kit's endpoint."""

    def __init__(self) -> None:
        self.port = free_port()
        self.process = subprocess.Popen(  # noqa: S603
            [
                sys.executable,
                str(ROOT / "testing" / "mock" / "server.py"),
                "--host",
                "127.0.0.1",
                "--port",
                str(self.port),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.url = f"http://127.0.0.1:{self.port}"

        def up() -> bool:
            try:
                return http("GET", f"{self.url}/healthz")[0] == 200
            except OSError:
                return False

        wait_until(up, 20, "the mock to start")

    def stop(self) -> None:
        self.process.terminate()
        self.process.wait(10)

    def reset(self) -> None:
        http("POST", f"{self.url}/_reset", {})

    def requests(self, path: str | None = None) -> list[dict]:
        status, body = http("GET", f"{self.url}/_requests" + (f"?path={path}" if path else ""))
        assert status == 200
        return body

    def spans(self) -> list[dict]:
        """Spans exported over OTLP/HTTP protobuf (identity or gzip), with attributes as Python values."""
        from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

        def anyvalue(value):
            kind = value.WhichOneof("value")
            if kind == "array_value":
                return [anyvalue(v) for v in value.array_value.values]
            if kind == "kvlist_value":
                return {v.key: anyvalue(v.value) for v in value.kvlist_value.values}
            return getattr(value, kind) if kind else None

        out = []
        for record in self.requests("/v1/traces"):
            if record.get("json"):
                continue
            raw = base64.b64decode(record["body_b64"])
            if record["headers"].get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            request = ExportTraceServiceRequest()
            request.ParseFromString(raw)
            for resource_spans in request.resource_spans:
                resource = {a.key: anyvalue(a.value) for a in resource_spans.resource.attributes}
                for scope_spans in resource_spans.scope_spans:
                    for span in scope_spans.spans:
                        out.append(
                            {
                                "name": span.name,
                                "kind": span.kind,
                                "scope": scope_spans.scope.name,
                                "trace_id": span.trace_id.hex(),
                                "span_id": span.span_id.hex(),
                                "parent_span_id": span.parent_span_id.hex(),
                                "attrs": {a.key: anyvalue(a.value) for a in span.attributes},
                                "events": [e.name for e in span.events],
                                "resource": resource,
                            }
                        )
        return out


def wait_until(check, timeout: float, message: str):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.3)
    raise TimeoutError(message)


def injected_env(
    agent: Path, own: dict[str, str], instrumentation: dict[str, str], *, runtime: str = "linux-x64"
) -> dict:
    """The application's environment after the Operator's .NET injection (see dotnet/tests/image/dotnet_support.py)."""
    profiler = f"{agent}/{'linux-musl' if 'musl' in runtime else 'linux'}/OpenTelemetry.AutoInstrumentation.Native.so"
    env = dict(own)
    for key, value in instrumentation.items():
        env.setdefault(key, value)
    for key, value, concat in [
        ("CORECLR_ENABLE_PROFILING", "1", False),
        ("CORECLR_PROFILER", UPSTREAM_PROFILER, False),
        ("CORECLR_PROFILER_PATH", profiler, False),
        ("DOTNET_STARTUP_HOOKS", f"{agent}/net/OpenTelemetry.AutoInstrumentation.StartupHook.dll", True),
        ("DOTNET_ADDITIONAL_DEPS", f"{agent}/AdditionalDeps", True),
        ("OTEL_DOTNET_AUTO_HOME", str(agent), False),
        ("DOTNET_SHARED_STORE", f"{agent}/store", True),
    ]:
        if key not in env:
            env[key] = value
        elif concat:
            env[key] = f"{env[key]}:{value}"
    env.setdefault("OTEL_SERVICE_NAME", "support-assistant")
    return env


class App:
    """A fixture workload started with `dotnet <dll>`."""

    def __init__(self, dotnet: Path, dll: Path, env: dict[str, str], cpu: int | None = None) -> None:
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        base = {
            k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "LD_PRELOAD", "DOTNET_SYSTEM_NET_DISABLEIPV6")
        }
        base.update({"DOTNET_ROOT": str(dotnet.parent), "PORT": str(self.port), **env})
        self.log = Path(f"/tmp/native-app-{self.port}.log")  # noqa: S108 - scratch, removed by stop()
        command = [str(dotnet), str(dll)]
        if cpu is not None:
            command = ["taskset", "-c", str(cpu), *command]  # a core of its own, as the container harness pins one
        self.process = subprocess.Popen(  # noqa: S603
            command, env=base, cwd=dll.parent, stdout=self.log.open("wb"), stderr=subprocess.STDOUT
        )

    def logs(self) -> str:
        return self.log.read_text(errors="replace")

    def wait_ready(self, timeout: float = 90) -> None:
        def ready():
            if self.process.poll() is not None:
                raise RuntimeError(f"the app exited {self.process.returncode}\n{self.logs()[-3000:]}")
            try:
                return http("GET", f"{self.url}/healthz", timeout=3)[0] == 200
            except OSError:
                return False

        wait_until(ready, timeout, "the app to answer")

    def stop(self) -> None:
        self.process.terminate()
        try:
            self.process.wait(10)
        except subprocess.TimeoutExpired:
            self.process.kill()
        self.log.unlink(missing_ok=True)

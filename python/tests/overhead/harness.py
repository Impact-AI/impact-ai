# SPDX-License-Identifier: Apache-2.0

"""Measure the overhead of the injected instrumentation on the real images, in containers.

One round, for one combination of runtime and server:

  1. The init container's copy of the payload into a fresh volume is timed (the Operator does this before every
     injected pod). It is published beside the start time and not judged: on a workstation it is mostly the container
     engine starting a container, and pulling the image, which a cluster does on the node, is no part of it.
  2. The workload without injection and the same workload with it are started side by side, a Python one each pinned to
     a core of its own where the engine allows it (a Node.js one is left on all the cores, see cpus_for), each with a
     mock provider (and, for the injected one, the mock is also the gateway). Start is measured from `run` to the first
     answer on the probe.
  3. Both answer 100 calls (warm-up), then the cgroup's CPU time is read, both answer 300 more, the injected side's
     spans are waited for (the exporter's batch delay is the production default), and the cgroup is read again. CPU per
     call is the difference over 300 calls; memory is the working set at the end (memory.current less the inactive file
     cache, which is what Kubernetes counts). A Node.js process is first asked to collect its garbage, on both sides
     alike (see settle): the working set of a garbage-collected heap is mostly what it has not yet let go of. So is
     CrewAI's Python workload, whose allocator keeps what its threads freed. A .NET workload's 300 calls are counted
     only once neither side's JIT compiler ran in them, 300 more at a time until then (see quiet_window): what the
     compiler does once is not a cost per call.

The cgroup is read from inside each container (`exec`), so that Docker and Podman, rootful and rootless, are all the
same.
"""

from __future__ import annotations

import http.client
import importlib.util
import os
import sys
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import gate
from combos import Combo

ROOT = Path(__file__).resolve().parents[3]
IMAGE_TESTS = ROOT / "python" / "tests" / "image"
sys.path.insert(0, str(IMAGE_TESTS))

from containers import Container, Mock, Network, run  # noqa: E402


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# The environments the Operator injects, as the image tests keep them (one place for each language).
python_env = _load("overhead_python_env", IMAGE_TESTS / "conftest.py")
node_env = _load("overhead_node_env", ROOT / "nodejs" / "tests" / "image" / "nodejs_support.py")
java_env = _load("overhead_java_env", ROOT / "java" / "tests" / "image" / "java_support.py")
dotnet_env = _load("overhead_dotnet_env", ROOT / "dotnet" / "tests" / "image" / "dotnet_support.py")

WARMUP = int(os.environ.get("OVERHEAD_WARMUP", "100"))
CALLS = int(os.environ.get("OVERHEAD_CALLS", "300"))
FLUSH_TIMEOUT = 20.0  # the exporter's batch delay is 5 s
SETTLE_WAIT = 1.0  # seconds a process is given to collect its garbage before the memory is read
SETTLE_STEP = 0.25  # seconds between two readings of the memory while it settles
SETTLE_QUIET = 256 * 1024  # bytes: a reading within this of the one before it is the same reading
SETTLE_TIMEOUT = 30.0  # seconds after which a memory that is still moving is an error
SETTLE_PASS_QUIET = 1024 * 1024  # bytes: a collection that gives back less than this on every side is the last
SETTLE_PASSES = 3  # collections asked for at most
JIT_QUIET_MS = 0.1  # ms per model call a side's JIT compiler may spend in a window that is counted
JIT_WINDOWS = 10  # windows after which a round whose JIT compiler is still compiling is no measurement
JIT_ROUND_ATTEMPTS = 3  # times a round that is no measurement is measured again from scratch, the last an error
MIB = 1048576.0

# A measured window: the cgroup of each side before and after it (read_cgroup), and the model calls it made.
Window = tuple[dict[str, tuple[int, int]], dict[str, tuple[int, int]], int]


class Setup:
    """What a combination needs of the kit's images, and how the Operator injects it."""

    def __init__(self, combo: Combo):
        self.combo = combo
        self.init_mount = None  # where the init container mounts the volume, where it is not where the workload does
        if combo.runtime == "python":
            self.kit = python_env.IMAGE
            self.workload = python_env.app_image(combo.version, combo.fixture)
            self.mount = python_env.MOUNT
            self.source = "/autoinstrumentation/."
            self.injection = {
                key: value for key, value in python_env.OPERATOR_ENV.items() if key != "OTEL_BSP_SCHEDULE_DELAY"
            }
        elif combo.runtime == "java":
            # The Operator's init container copies the agent to <init mount>/javaagent.jar, and the workload mounts the
            # same
            # volume at its own path and loads the agent from there (-javaagent in JAVA_TOOL_OPTIONS).
            self.kit = java_env.IMAGE
            self.workload = java_env.genai_image(combo.version, "4")
            self.init_mount = java_env.INIT_MOUNT
            self.mount = java_env.MOUNT
            self.source = "/javaagent.jar"
            self.injection = {
                **{
                    k: v
                    for k, v in java_env.OPERATOR_ENV.items()
                    if k not in ("OTEL_BSP_SCHEDULE_DELAY", "OTEL_BLRP_SCHEDULE_DELAY")
                },
                "JAVA_TOOL_OPTIONS": java_env.JAVA_TOOL_OPTIONS.strip(),
            }
        elif combo.runtime == "dotnet":
            # The Operator's .NET injection with the chart's Instrumentation env (dotnet_support.kit_env, operator_env),
            # at
            # the exporter's production batch delay and without the agent's console log of the proofs.
            self.kit = dotnet_env.IMAGE
            self.workload = dotnet_env.app_image(combo.version, "glibc")
            self.mount = dotnet_env.HOME
            self.source = "/autoinstrumentation/."
            self.injection = {}
        else:
            self.kit = node_env.IMAGE
            self.workload = node_env.app_image(combo.version)
            self.mount = node_env.MOUNT
            self.source = "/autoinstrumentation/."
            self.injection = {
                key: value for key, value in node_env.OPERATOR_ENV.items() if key != "OTEL_BSP_SCHEDULE_DELAY"
            }
            self.injection["NODE_OPTIONS"] = f"--require {node_env.PRELOAD}"
        self.mock_image = python_env.MOCK_IMAGE

    def injected_env(self, endpoint: str) -> dict[str, str]:
        """What the Operator adds to the injected workload, with the kit's endpoint."""
        if self.combo.runtime == "dotnet":
            spec = {
                key: value
                for key, value in dotnet_env.kit_env(endpoint).items()
                if key not in ("OTEL_BSP_SCHEDULE_DELAY", "OTEL_DOTNET_AUTO_LOGGER", "OTEL_LOG_LEVEL")
            }
            injected = dotnet_env.operator_env({"STUB_URL": endpoint}, spec)
            assert injected is not None
            return {key: value for key, value in injected.items() if key != "STUB_URL"}
        return {**self.injection, "IMPACT_OTLP_ENDPOINT": endpoint}

    def images(self) -> list[str]:
        return [self.kit, self.workload, self.mock_image]


def pinning_available(image: str) -> bool:
    """Whether the engine lets a container be pinned to a core (a rootless engine without the cpuset controller does
    not)."""
    cpus = sorted(os.sched_getaffinity(0))
    result = run("run", "--rm", "--cpuset-cpus", str(cpus[0]), "--entrypoint", "true", image, check=False)
    return result.returncode == 0


def pick_cpus() -> tuple[int, int] | None:
    """Two cores that are not hyperthreads of one another, from those the process may use."""
    cpus = sorted(os.sched_getaffinity(0))
    if len(cpus) < 4:
        return None

    def siblings(cpu: int) -> set[int]:
        try:
            text = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list").read_text().strip()
        except OSError:
            return {cpu}
        found: set[int] = set()
        for part in text.split(","):
            low, _, high = part.partition("-")
            found.update(range(int(low), int(high or low) + 1))
        return found

    first = cpus[len(cpus) // 4]
    for candidate in reversed(cpus):
        if candidate != first and candidate not in siblings(first):
            return first, candidate
    return None


def cpus_for(combo: Combo, *, pinning: bool) -> tuple[int, int] | None:
    """The two cores a combination's two sides are pinned to, or None for neither.

    A Python workload is pinned, one core per side, so that the sides do not share one and the CPU time per call is
    quiet. A Node.js workload is not: V8 runs its garbage collector in threads beside the main one, on a single pinned
    core they starve, and the heap grows before they catch up. The memory of the two sides then differs by whatever the
    collector was doing when it was read: between 14 and 49 MiB with one core each on one machine, and between -12 and
    +22 with the cores free, where the collector keeps up as it does in a cluster.
    """
    if not pinning or combo.runtime == "node":
        return None
    return pick_cpus()


def read_cgroup(container: Container) -> tuple[int, int]:
    """(CPU time in microseconds, working set in bytes) of the container's cgroup, read from inside it."""
    script = (
        "if [ -f /sys/fs/cgroup/cpu.stat ]; then "
        "awk '$1==\"usage_usec\"{print $2}' /sys/fs/cgroup/cpu.stat; cat /sys/fs/cgroup/memory.current; "
        "awk '$1==\"inactive_file\"{print $2}' /sys/fs/cgroup/memory.stat; "
        "else echo $(( $(cat /sys/fs/cgroup/cpuacct/cpuacct.usage) / 1000 )); "
        "cat /sys/fs/cgroup/memory/memory.usage_in_bytes; "
        "awk '$1==\"total_inactive_file\"{print $2}' /sys/fs/cgroup/memory/memory.stat; fi"
    )
    out = run("exec", container.name, "sh", "-c", script).stdout.split()
    usage, current, inactive = int(out[0]), int(out[1]), int(out[2]) if len(out) > 2 else 0
    return usage, max(current - inactive, 0)


def settle(containers: Sequence[Container], signal: str) -> dict[str, int]:
    """The working set, in bytes, of each container once its process has collected all its garbage.

    The working set of a garbage-collected heap is mostly what the process has not yet let go of, and V8 lets go of
    little until it is short of memory. Its young generation grows by doubling while enough survives a scavenge (to 32
    MiB on Node 22, to 64 or 128 MiB on Node 24 and 26) and does not shrink on its own, so after a few hundred calls
    the working set shows how far that growth has got, not what the process needs. Two identical plain workloads
    differ by -22 to +23 MiB (Node 22), and the injected one, which is further along, reads +33 to +46 MiB above the
    plain one on Node 24 and 26. With ten times the calls both have grown to the same size and the difference is +6 to
    +11 MiB on Node 22, 24 and 26, within 3 MiB of what it is after a collection: that is the kit's. What the kit
    costs is what a process holds when nothing waits to be freed: its live heap, its code and its buffers. So both
    sides are asked, at the same moment and the same way, to collect as V8 does when memory is short (`signal`:
    testing/apps/nodejs/src/settle.cjs), and the memory is read when it has stopped falling. The reading before the
    collection is kept beside it (Side.memory_unsettled_mib): published, not judged.

    CrewAI's Python workload is read the same way, for a reason of the same kind: each request builds a crew in a
    thread of its own, and glibc keeps what each thread's arena freed. Over 300 calls the process grew by 23 to 78 MiB
    without the kit and by 27 to 44 with it; on the signal it collects its garbage and trims its allocator
    (testing/apps/app_crewai.py). A process may free more after a collection than in it: the exporter of the injected
    side let go of 15 to 30 MiB more by the time a second collection came, 2 to 3 s later (the side without the kit,
    3 to 4). So the collection is asked for again until one gives back less than SETTLE_PASS_QUIET on every side,
    SETTLE_PASSES times at most; after two, the sides read 219 to 224 and 228 to 232 MiB, with the kit's CrewAI steps,
    without them and with OpenInference's package alike. What an exporter holds between two exports under load is in
    the reading before the collection, which the record keeps.
    """
    settled: dict[str, int] = {}
    for _ in range(SETTLE_PASSES):
        reading = settle_once(containers, signal)
        if settled and all(abs(reading[name] - settled[name]) <= SETTLE_PASS_QUIET for name in reading):
            return reading
        settled = reading
    return settled


def settle_once(containers: Sequence[Container], signal: str) -> dict[str, int]:
    """The working set, in bytes, of each container once the memory has stopped falling after one collection."""
    for container in containers:
        run("kill", "--signal", signal, container.name)
    time.sleep(SETTLE_WAIT)
    deadline = time.monotonic() + SETTLE_TIMEOUT
    last = {c.name: read_cgroup(c)[1] for c in containers}
    while time.monotonic() < deadline:
        time.sleep(SETTLE_STEP)
        now = {c.name: read_cgroup(c)[1] for c in containers}
        if all(abs(now[name] - last[name]) <= SETTLE_QUIET for name in now):
            return now
        last = now
    names = ", ".join(last)
    raise AssertionError(f"the memory of {names} was still moving {SETTLE_TIMEOUT:.0f} s after the collection")


class StillCompiling(AssertionError):
    """A round whose JIT compiler was still compiling after JIT_WINDOWS windows: no measurement."""


def jit_ms(container: Container) -> float:
    """The time the workload's runtime has spent compiling code so far, in milliseconds, on all its threads: the .NET
    fixture's GET /jit, System.Runtime.JitInfo.GetCompilationTime."""
    connection = http.client.HTTPConnection("127.0.0.1", container.port, timeout=10)
    try:
        connection.request("GET", "/jit")
        response = connection.getresponse()
        body = response.read()
    finally:
        connection.close()
    if response.status != 200:
        raise AssertionError(f"{container.name}: GET /jit answered HTTP {response.status} {body[:200]!r}")
    return float(body)


def quiet_window(
    sides: Sequence[Container],
    window: Callable[[], Window],
    *,
    jit: bool,
    combo: str,
    label: Callable[[Container], str] = lambda container: container.name,
) -> tuple[Window, dict[str, float], int]:
    """The window of a round that is counted, each side's JIT compile time in it per model call, and how many windows
    were measured: the first, or for a workload whose runtime compiles as it goes (jit), the first in which neither
    side's compiler spent more than JIT_QUIET_MS per model call.

    .NET compiles a method again, optimised, once it has been called 30 times, on a thread of its own, after a delay
    that every newly compiled method extends and that is ten times as long on a single core (one side's, where the
    sides are pinned). That is done once, and it was what .NET 10's windows measured: 1.6 to 3.1 s of compiling in a
    window of 300 calls, on either side. With a core for each side the injected one read from 0.8 ms per call below
    the side without injection to 4.6 ms above it, and below it in 17 of 18 rounds on two cores; once both had
    compiled, the sides differed by less than 0.25 ms per call. Both sides now run without that delay
    (combos.DOTNET_ENV), so that the recompiling is done in the warm-up, and this rule is what shows it was. A workload
    still compiling after JIT_WINDOWS windows is no measurement (StillCompiling): .NET 10 sometimes compiles in bursts
    for longer than that, on either side, the one without injection too (0.61 and 0.91 ms per model call in a tenth
    window), so such a round is measured again from scratch (measure), and only the last of JIT_ROUND_ATTEMPTS is an
    error.
    """
    compiling: dict[str, float] = {}
    labels = {c.name: label(c) for c in sides}
    for measured in range(1, (JIT_WINDOWS if jit else 1) + 1):
        compiled = {c.name: jit_ms(c) for c in sides} if jit else {}
        counted = window()
        if not jit:
            return counted, {}, measured
        compiling = {c.name: (jit_ms(c) - compiled[c.name]) / counted[2] for c in sides}
        if all(ms <= JIT_QUIET_MS for ms in compiling.values()):
            return counted, compiling, measured
    spent = ", ".join(f"{labels[name]} {ms:.2f}" for name, ms in compiling.items())
    raise StillCompiling(
        f"{combo}: the JIT compiler was still compiling after {JIT_WINDOWS} windows of {CALLS} calls "
        f"(ms per model call in the last: {spent})"
    )


def wait_for_probe(container: Container, timeout: float = 120.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            connection = http.client.HTTPConnection("127.0.0.1", container.port, timeout=2)
            connection.request("GET", "/healthz")
            response = connection.getresponse()
            response.read()
            connection.close()
            if response.status == 200:
                return
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(0.025)
    raise AssertionError(f"{container.name} did not answer its probe in {timeout:.0f} s\n{container.logs()[-2000:]}")


def drive(container: Container, calls: int, routes: Sequence[str]) -> None:
    """`calls` model calls through the workload, one after another on one connection, taking its routes in turn."""
    connection = http.client.HTTPConnection("127.0.0.1", container.port, timeout=60)
    body = b'{"prompt": "hi there"}'
    headers = {"Content-Type": "application/json"}
    try:
        for call in range(calls):
            connection.request("POST", routes[call % len(routes)], body, headers)
            response = connection.getresponse()
            payload = response.read()
            if response.status != 200:
                raise AssertionError(
                    f"{container.name}: HTTP {response.status} {payload[:200]!r}\n{container.logs()[-2000:]}"
                )
    finally:
        connection.close()


def exported_spans(mock: Mock) -> list[dict]:
    """The spans that arrived: the Python and Node.js kits send OTLP/JSON, the Java and .NET agents OTLP/HTTP protobuf
    (identity or gzip), whose attributes are read by name."""
    import gzip

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

    from containers import anyvalue

    spans = list(mock.spans())
    for record in mock.requests("/v1/traces"):
        if record.get("json"):
            continue
        raw = Mock.body(record)
        if record["headers"].get("Content-Encoding") == "gzip":
            raw = gzip.decompress(raw)
        request = ExportTraceServiceRequest()
        request.ParseFromString(raw)
        for resource_spans in request.resource_spans:
            for scope_spans in resource_spans.scope_spans:
                for span in scope_spans.spans:
                    spans.append({"name": span.name, "attrs": {a.key: anyvalue(a.value) for a in span.attributes}})
    return spans


def model_calls_of(before: int, after: int, calls: int, combo: str) -> int:
    """The model requests a workload made in its measured calls, from what its mock had served before and after:
    at least one per call."""
    made = after - before
    if made < calls:
        raise AssertionError(f"{combo}: {made} model requests for {calls} calls")
    return made


def llm_spans(mock: Mock) -> int:
    return sum(
        1
        for span in exported_spans(mock)
        if span["name"] != "impact.setup" and any(key.startswith(("gen_ai.", "llm.")) for key in span["attrs"])
    )


def wait_for_spans(mock: Mock, expected: int) -> None:
    """Until `expected` model-call spans have arrived (the exporter's batch delay is 5 s), and a moment longer."""
    deadline = time.monotonic() + FLUSH_TIMEOUT
    while llm_spans(mock) < expected and time.monotonic() < deadline:
        time.sleep(0.5)
    time.sleep(0.5)


class Session:
    """Containers and volumes of a measurement, removed when it ends."""

    def __init__(self, combo: Combo):
        self.combo = combo
        self.setup = Setup(combo)
        self.network = Network.create()
        self.volumes: list[str] = []
        self.containers: list[Container] = []
        self.pinned = pinning_available(self.setup.mock_image)
        self.cpus = cpus_for(combo, pinning=self.pinned)

    def close(self) -> None:
        for container in self.containers:
            container.stop()
        for volume in self.volumes:
            run("volume", "rm", "-f", volume, check=False)
        self.network.remove()

    def mock(self) -> Mock:
        container = Container.start(
            self.setup.mock_image, network=self.network, publish=8080, name=f"kit-test-mock-{uuid.uuid4().hex[:6]}"
        )
        self.containers.append(container)
        return Mock(container)

    def copy_payload(self) -> tuple[str, float]:
        """The init container's copy into a fresh volume, as the Operator makes it: the volume and how long the copy
        took."""
        volume = f"kit-test-overhead-{uuid.uuid4().hex[:8]}"
        self.volumes.append(volume)
        run("volume", "create", volume)
        # A new volume belongs to root and is not writable by the image's user; a Kubernetes emptyDir is (mode 1777).
        mount = self.setup.init_mount or self.setup.mount
        run("run", "--rm", "--user", "0", "-v", f"{volume}:{mount}", self.setup.kit, "chmod", "1777", mount)
        started = time.monotonic()
        run("run", "--rm", "-v", f"{volume}:{mount}", self.setup.kit, "cp", "-r", self.setup.source, mount)
        return volume, time.monotonic() - started

    def start_side(self, mock: Mock, *, injected: bool, volume: str | None, cpu: int | None) -> tuple[Container, float]:
        env = {"STUB_URL": mock.internal_url, **dict(self.combo.env)}
        if injected:
            env.update(self.setup.injected_env(mock.internal_url))
        extra = ["--cpuset-cpus", str(cpu)] if cpu is not None else []
        if self.combo.directory:
            extra += ["-w", self.combo.directory]
        started = time.monotonic()
        container = Container.start(
            self.setup.workload,
            network=self.network,
            command=list(self.combo.command),
            env=env,
            volumes={volume: self.setup.mount} if injected and volume else None,
            publish=8000,
            user="10001:10001",  # not root, and not the user that copied the files
            extra_args=extra,
        )
        self.containers.append(container)
        wait_for_probe(container)
        return container, time.monotonic() - started

    def one_round(self) -> gate.Round:
        """One paired round; what it started is stopped and removed when it ends, whether it was measured or not."""
        first, first_volume = len(self.containers), len(self.volumes)
        try:
            return self.measure_round()
        finally:
            for container in self.containers[first:]:
                container.stop()
            for volume in self.volumes[first_volume:]:
                run("volume", "rm", "-f", volume, check=False)
            del self.containers[first:], self.volumes[first_volume:]

    def measure_round(self) -> gate.Round:
        plain_mock, injected_mock = self.mock(), self.mock()
        volume, copy_seconds = self.copy_payload()
        cpus = self.cpus or (None, None)
        with ThreadPoolExecutor(max_workers=2) as pool:
            plain_future = pool.submit(self.start_side, plain_mock, injected=False, volume=None, cpu=cpus[0])
            injected_future = pool.submit(self.start_side, injected_mock, injected=True, volume=volume, cpu=cpus[1])
            (plain, plain_start), (injected, injected_start) = plain_future.result(), injected_future.result()

            warmup = self.combo.warmup or WARMUP
            self.both(pool, plain, injected, warmup, self.combo.routes)
            # the warm-up's spans are exported before the window opens, so that their export is not counted in it
            wait_for_spans(injected_mock, warmup)
            sent = warmup

            def window() -> Window:
                nonlocal sent
                served = len(plain_mock.requests())
                before = {c.name: read_cgroup(c) for c in (plain, injected)}
                self.both(pool, plain, injected, CALLS, self.combo.routes)
                sent += CALLS
                # the injected side's spans go out in the exporter's batches: wait until all of them have, so that
                # their CPU is in
                wait_for_spans(injected_mock, sent)
                after = {c.name: read_cgroup(c) for c in (plain, injected)}
                # The budget is per model call, and a call of an agent workload makes more than one (a round of its
                # loop: the model asks for a tool, then answers): the side without injection sends nothing but its
                # model requests, so its mock counts them.
                return before, after, model_calls_of(served, len(plain_mock.requests()), CALLS, self.combo.id)

            (before, after, model_calls), compiling, windows = quiet_window(
                (plain, injected),
                window,
                jit=self.combo.quiet_jit,
                combo=self.combo.id,
                label=lambda container: "injected" if container is injected else "plain",
            )
            settled = settle((plain, injected), self.combo.settle) if self.combo.settle else {}
        assert llm_spans(injected_mock) >= sent, (
            f"{self.combo.id}: {llm_spans(injected_mock)} of {sent} model-call spans arrived\n{injected.logs()[-2000:]}"
        )
        assert llm_spans(plain_mock) == 0, "the workload without injection sent spans"

        def side(container: Container, start: float, init: float = 0.0) -> gate.Side:
            cpu = (after[container.name][0] - before[container.name][0]) / 1000.0 / model_calls
            unsettled = after[container.name][1]
            return gate.Side(
                cpu_ms_per_call=cpu,
                memory_mib=settled.get(container.name, unsettled) / MIB,
                start_s=start,
                init_s=init,
                memory_unsettled_mib=unsettled / MIB if settled else None,
                jit_ms_per_call=compiling.get(container.name),
            )

        measured = gate.Round(
            plain=side(plain, plain_start), injected=side(injected, injected_start, copy_seconds), windows=windows
        )
        return measured

    @staticmethod
    def both(
        pool: ThreadPoolExecutor, plain: Container, injected: Container, calls: int, routes: Sequence[str]
    ) -> None:
        errors: list[BaseException] = []

        def work(container: Container) -> None:
            try:
                drive(container, calls, routes)
            except BaseException as error:  # noqa: BLE001 - re-raised below, on the caller's thread
                errors.append(error)

        threads = [threading.Thread(target=work, args=(c,)) for c in (plain, injected)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        if errors:
            raise errors[0]


def measure(combo: Combo, rounds: int) -> tuple[list[gate.Round], dict]:
    """`rounds` paired rounds of one combination: the rounds, and what was true of the machine they ran on."""
    session = Session(combo)
    try:
        measured, discarded = [], 0
        for _ in range(rounds):
            for attempt in range(1, JIT_ROUND_ATTEMPTS + 1):
                try:
                    measured.append(session.one_round())
                    break
                except StillCompiling:
                    if attempt == JIT_ROUND_ATTEMPTS:
                        raise
                    discarded += 1
        machine = {"pinned": session.cpus is not None, "cpus": list(session.cpus) if session.cpus else None}
        if combo.quiet_jit:
            machine["rounds_still_compiling"] = discarded  # measured again: published, not judged
        return measured, machine
    finally:
        session.close()

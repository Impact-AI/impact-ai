# SPDX-License-Identifier: Apache-2.0

"""The Node.js image tests without containers: the payload, the fixtures and the mock server as processes of this
machine.

scripts/qualify_nodejs_local.py prepares a work directory (the payload assembled with nodejs/tools/assemble_payload.mjs
and every fixture of testing/apps/nodejs/versions installed from its lock file) and names the Node.js binaries to run.
The tests that ask for the fixtures `start_app` and `mock` of this module instead of conftest.py's run on them, with the
same assertions: a test module opts in with `from local_native import LOCAL, mock, start_app` under `if LOCAL:`, and
IMPACT_NODEJS_LOCAL (the work directory) and IMPACT_NODEJS_BINARIES (`22=/path/to/node,24=...`) switch it on. What it
cannot show is the image itself (its layout, its user, its architecture): the container tests run those. Standard
library and pytest only.
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "python" / "tests" / "image"))

import nodejs_support  # noqa: E402
from containers import Mock  # noqa: E402

WORK = os.environ.get("IMPACT_NODEJS_LOCAL")
LOCAL = bool(WORK)


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class NativeMock(Mock):
    """The mock server (testing/mock/server.py) as a process: the container's `Mock` asks the same questions of it."""

    def __init__(self):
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
        self.container = None
        nodejs_support.wait_until(
            lambda: nodejs_support.http("GET", f"{self.url}/healthz")[0] == 200, message="the mock server to start"
        )

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def internal_url(self) -> str:
        return self.url

    def stop(self) -> None:
        self.process.terminate()
        self.process.wait()


class NativeApp:
    """A fixture workload as a process, with the log it writes."""

    def __init__(self, command: list[str], cwd: Path, env: dict[str, str], port: int):
        self.port = port
        self.state = Path(env["IMPACT_STATE_DIR"])
        self.log = self.state / "app.log"
        self.stream = self.log.open("wb")
        self.process = subprocess.Popen(command, cwd=cwd, env=env, stdout=self.stream, stderr=subprocess.STDOUT)  # noqa: S603
        self.extra: dict = {}

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def internal_url(self) -> str:
        return self.url

    def logs(self) -> str:
        return self.log.read_text(errors="replace")

    def stop(self) -> None:
        self.process.kill()
        self.process.wait()
        self.stream.close()
        shutil.rmtree(self.state, ignore_errors=True)


class Machine:
    """The work directory a run uses and the Node.js binaries it runs on."""

    def __init__(self, work: Path, nodes: dict[str, str]):
        self.work = work
        self.nodes = nodes
        self.payload = work / "payload" / "autoinstrumentation" / "autoinstrumentation.js"
        if not self.payload.exists():
            raise SystemExit(f"no payload in {work}: run `scripts/qualify_nodejs_local.py prepare` first")

    def environment(self, node: str, mock: NativeMock, port: int, extra: dict[str, str], inject: bool = True) -> dict:
        path = f"{Path(self.nodes[node]).parent}:{os.environ['PATH']}"
        env = {"PATH": path, "HOME": os.environ.get("HOME", "/tmp")}  # noqa: S108
        # The setup report is claimed once per container with a marker file: a directory of its own per process is
        # the container.
        state = self.work / "state" / str(port)
        state.mkdir(parents=True, exist_ok=True)
        env.update({"STUB_URL": mock.url, "PORT": str(port), "IMPACT_STATE_DIR": str(state)})
        if inject:
            env.update(nodejs_support.OPERATOR_ENV)
            env.update({"IMPACT_OTLP_ENDPOINT": mock.url, "NODE_OPTIONS": f"--require {self.payload}"})
        env.update(extra)
        return env

    def start(
        self,
        node: str,
        command: list[str],
        directory: str,
        mock: NativeMock,
        env: dict[str, str] | None = None,
        inject: bool = True,
        node_options: str = "",
    ) -> NativeApp:
        """`command` is what the container would run (`node app.cjs`), `directory` the fixture's directory in the image
        (`/apps/<name>`)."""
        port = free_port()
        environment = self.environment(node, mock, port, env or {}, inject)
        if node_options:
            environment["NODE_OPTIONS"] = f"{node_options} {environment.get('NODE_OPTIONS', '')}".strip()
        cwd = self.work / "apps" / directory.removeprefix("/apps/")
        return NativeApp([self.nodes[node], *command[1:]], cwd, environment, port)

    def installed(self, variant: str, package: str) -> str:
        import json

        return json.loads((self.work / "apps" / variant / "node_modules" / package / "package.json").read_text())[
            "version"
        ]


def parse_binaries(text: str) -> dict[str, str]:
    nodes = {}
    for item in filter(None, text.split(",")):
        major, _, binary = item.partition("=")
        if not binary or not Path(binary).exists():
            raise SystemExit(f"a Node.js binary as MAJOR=PATH that exists: {item}")
        reported = subprocess.run(  # noqa: S603
            [binary, "-p", "process.versions.node"], capture_output=True, text=True, check=True
        ).stdout
        if reported.split(".")[0] != major:
            raise SystemExit(f"{binary} is Node.js {reported.strip()}, not {major}")
        nodes[major] = binary
    return nodes


def machine_from_environment() -> Machine:
    return Machine(Path(WORK or ""), parse_binaries(os.environ.get("IMPACT_NODEJS_BINARIES", "")))


@pytest.fixture
def mock():
    server = NativeMock()
    yield server
    server.stop()


@pytest.fixture
def start_app(mock):
    """The conftest.py fixture of the same name, on this machine. What needs a container (mounts, another image, extra
    arguments to the container CLI) skips the test."""
    machine = machine_from_environment()
    started: list[NativeApp] = []

    def start(
        node: str,
        command: list[str],
        *,
        directory: str = "/apps/express",
        env: dict[str, str] | None = None,
        inject: bool = True,
        gateway: str | None = None,
        node_options: str = "",
        publish: int | None = 8000,
        wait: bool = False,
        **container_only,
    ):
        if node not in machine.nodes:
            pytest.skip(f"no Node.js {node} binary given")
        if any(container_only.get(name) for name in ("mounts", "image", "extra_args")):
            pytest.skip("this test needs a container")
        app = machine.start(node, command, directory, mock, env, inject, node_options)
        started.append(app)
        return app

    yield start
    for app in started:
        app.stop()

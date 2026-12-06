# SPDX-License-Identifier: Apache-2.0

"""The host package of the virtual-machine target (scripts/build_host_package.py and vm/): what the archive holds, what
the installer does and does not do, the launcher, and the collector service's start script against a real collector
(IMPACT_OTELCOL_TARBALL names the pinned release archive, else the tests that need it are skipped) and a real Node.js
package payload (needs npm).
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import yaml
from collector_support import Ingest, free_port_pair_is_free, post_span

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "lambda"))
sys.path.insert(0, str(ROOT / "scripts"))
spec = importlib.util.spec_from_file_location("build_host_package", ROOT / "scripts" / "build_host_package.py")
build = importlib.util.module_from_spec(spec)
sys.modules["build_host_package"] = build
spec.loader.exec_module(build)

TARBALL = os.environ.get("IMPACT_OTELCOL_TARBALL")
needs_tarball = pytest.mark.skipif(not TARBALL, reason="IMPACT_OTELCOL_TARBALL names no collector archive")
needs_npm = pytest.mark.skipif(shutil.which("npm") is None or shutil.which("node") is None, reason="needs node and npm")
KEY = "host-test-key"


def test_the_collector_the_package_carries_is_the_version_the_chart_runs():
    values = yaml.safe_load((ROOT / "chart" / "impact-ai" / "values.yaml").read_text())["images"]["collector"]
    assert build.COLLECTOR["version"] == values["tag"]
    assert set(build.COLLECTOR["sha256"]) == {"amd64", "arm64"}


def test_an_archive_that_is_not_the_pinned_release_is_refused(tmp_path):
    bogus = tmp_path / "otelcol.tar.gz"
    bogus.write_bytes(b"not the release")
    with pytest.raises(SystemExit, match="want 5db7cf88"):
        build.collector_binary("amd64", bogus, tmp_path)


@pytest.fixture(scope="session")
def payloads(tmp_path_factory):
    """Small stand-ins for the two payloads: the launcher and the installer only need their shape."""
    root = tmp_path_factory.mktemp("payloads")
    python = root / "python"
    package = python / "autoinstrumentation" / "opentelemetry" / "instrumentation" / "auto_instrumentation"
    package.mkdir(parents=True)
    (package / "sitecustomize.py").write_text("")
    (python / "licenses" / "python").mkdir(parents=True)
    (python / "licenses" / "python" / "index.json").write_text("[]")
    node = root / "nodejs"
    (node / "autoinstrumentation").mkdir(parents=True)
    (node / "autoinstrumentation" / "autoinstrumentation.js").write_text("")
    (node / "licenses" / "nodejs").mkdir(parents=True)
    (node / "licenses" / "nodejs" / "index.json").write_text("[]")
    return python, node


@pytest.fixture(scope="session")
def package(tmp_path_factory, payloads):
    """The host package built from a stand-in collector and reporter, unpacked."""
    scratch = tmp_path_factory.mktemp("package")
    collector = scratch / "otelcol"
    collector.write_text("#!/bin/sh\necho collector\n")
    reporter = scratch / "reporter"
    reporter.write_text('#!/bin/sh\n[ "$1" = fetch-key ] && echo "$FAKE_KEY"\n')
    tree = scratch / "tree"
    build.stage(
        tree,
        arch="amd64",
        version="1.2.3",
        collector=collector,
        reporter=reporter,
        python=payloads[0],
        nodejs=payloads[1],
    )
    archive = scratch / "host.tar.gz"
    build.write_archive(tree, archive, "impact-ai-host-1.2.3-x86_64")
    assert build.check(archive, "impact-ai-host-1.2.3-x86_64", ["python", "nodejs"]) == []
    unpacked = scratch / "unpacked"
    with tarfile.open(archive) as found:
        found.extractall(unpacked, filter="data")  # noqa: S202 - our own archive
    return archive, unpacked / "impact-ai-host-1.2.3-x86_64"


def test_the_archive_is_the_same_for_the_same_inputs(package, tmp_path):
    archive, _ = package
    tree = tmp_path / "again"
    shutil.copytree(archive.parent / "tree", tree)
    (tree / "VERSION").touch()  # a new time on a file changes nothing
    build.write_archive(tree, tmp_path / "again.tar.gz", "impact-ai-host-1.2.3-x86_64")
    assert (
        hashlib.sha256((tmp_path / "again.tar.gz").read_bytes()).digest()
        == hashlib.sha256(archive.read_bytes()).digest()
    )


def test_an_incomplete_archive_fails_the_check(package, tmp_path):
    tree = tmp_path / "tree"
    shutil.copytree(package[1], tree)
    (tree / "bin" / "otelcol").unlink()
    (tree / "libexec" / "impact-ai-collector").chmod(0o644)
    build.write_archive(tree, tmp_path / "bad.tar.gz", "p")
    assert build.check(tmp_path / "bad.tar.gz", "p", ["python"]) == [
        "no bin/otelcol",
        "libexec/impact-ai-collector is not executable",
    ]


def install(package_dir: Path, root: Path, *args: str, check=True):
    return subprocess.run(  # noqa: S603 - the installer under test
        ["/bin/sh", str(package_dir / "install.sh"), "--root", str(root), "--no-start", *args],
        capture_output=True, text=True, check=check,
    )  # fmt: skip


def test_the_installer_puts_the_package_in_place_and_keeps_the_key_out_of_every_readable_file(package, tmp_path):
    _, directory = package
    key = tmp_path / "key"
    key.write_text(KEY)
    install(directory, tmp_path / "root", "--ingest-endpoint", "https://ingest.example.com", "--key-file", str(key))
    opt, etc = tmp_path / "root" / "opt" / "impact-ai", tmp_path / "root" / "etc" / "impact-ai"
    for name in ("bin/otelcol", "bin/impact-reporter", "bin/impact-ai-run", "libexec/impact-ai-collector"):
        assert os.access(opt / name, os.X_OK), name
    assert (opt / "share" / "collector.yaml").read_text() == (ROOT / "collector" / "config.yaml").read_text()
    assert (opt / "payload" / "nodejs" / "autoinstrumentation.js").exists()
    assert stat.S_IMODE((etc / "ingest-key").stat().st_mode) == 0o600
    environment = (etc / "collector.env").read_text()
    assert "IMPACT_INGEST_ENDPOINT=https://ingest.example.com" in environment and KEY not in environment
    unit = (tmp_path / "root" / "etc" / "systemd" / "system" / "impact-ai-collector.service").read_text()
    assert "LoadCredential=ingest-key:/etc/impact-ai/ingest-key" in unit
    assert "ExecStart=/opt/impact-ai/libexec/impact-ai-collector" in unit and "NoNewPrivileges=yes" in unit
    assert KEY not in unit and "MemoryHigh=64M" in unit
    for path in (opt / "libexec" / "impact-ai-collector", opt / "share" / "collector.yaml"):
        assert not stat.S_IMODE(path.stat().st_mode) & 0o022  # nobody but root writes what the service runs


def test_a_second_run_replaces_the_files_and_keeps_the_key(package, tmp_path):
    _, directory = package
    key = tmp_path / "key"
    key.write_text(KEY)
    root = tmp_path / "root"
    install(directory, root, "--ingest-endpoint", "https://ingest.example.com", "--key-file", str(key))
    (root / "opt" / "impact-ai" / "bin" / "otelcol").write_text("changed")
    install(directory, root)
    assert (root / "etc" / "impact-ai" / "ingest-key").read_text() == KEY
    assert (
        "IMPACT_INGEST_ENDPOINT=https://ingest.example.com"
        in (root / "etc" / "impact-ai" / "collector.env").read_text()
    )
    assert (root / "opt" / "impact-ai" / "bin" / "otelcol").read_text().startswith("#!/bin/sh")


def test_the_key_can_stay_in_the_customers_own_secret(package, tmp_path):
    _, directory = package
    root = tmp_path / "root"
    install(
        directory,
        root,
        "--ingest-endpoint",
        "https://ingest.example.com",
        "--key-secret",
        "impact-ai/ingest",
        "--region",
        "eu-west-1",
    )
    environment = (root / "etc" / "impact-ai" / "collector.env").read_text()
    assert "IMPACT_KEY_SECRET=impact-ai/ingest" in environment and "AWS_REGION=eu-west-1" in environment
    assert not (root / "etc" / "impact-ai" / "ingest-key").exists()
    assert "LoadCredential" not in (root / "etc" / "systemd" / "system" / "impact-ai-collector.service").read_text()


@pytest.mark.parametrize(
    "arguments, message",
    [
        (["--ingest-endpoint", "http://ingest.example.com", "--key-file", "KEY"], "https origin"),
        (["--ingest-endpoint", "https://ingest.example.com"], "give the key"),
        (
            [
                "--ingest-endpoint",
                "https://ingest.example.com",
                "--key-file",
                "KEY",
                "--key-secret",
                "a",
                "--region",
                "eu-west-1",
            ],
            "not both",
        ),
        (["--ingest-endpoint", "https://ingest.example.com", "--key-secret", "a"], "needs --region"),
        (["--ingest-endpoint", "https://x.example.com;rm", "--key-file", "KEY"], "unexpected characters"),
        (["--bogus"], "unknown option"),
    ],
)
def test_the_installer_refuses_what_it_cannot_do_safely_and_changes_nothing(package, tmp_path, arguments, message):
    _, directory = package
    key = tmp_path / "key"
    key.write_text(KEY)
    arguments = [str(key) if a == "KEY" else a for a in arguments]
    result = install(directory, tmp_path / "root", *arguments, check=False)
    assert result.returncode == 2 and message in result.stderr
    assert not (tmp_path / "root").exists()


def test_uninstall_removes_what_the_installer_made_and_nothing_else(package, tmp_path):
    _, directory = package
    key = tmp_path / "key"
    key.write_text(KEY)
    root = tmp_path / "root"
    (root / "etc" / "other").mkdir(parents=True)
    install(directory, root, "--ingest-endpoint", "https://ingest.example.com", "--key-file", str(key))
    install(directory, root, "--uninstall")
    assert not (root / "opt" / "impact-ai").exists() and not (root / "etc" / "impact-ai").exists()
    assert not (root / "etc" / "systemd" / "system" / "impact-ai-collector.service").exists()
    assert (root / "etc" / "other").exists()


# --- the launcher -------------------------------------------------------------------------------------------


def run_in(package_dir: Path, tmp_path: Path, *args: str, env: dict | None = None) -> dict[str, str]:
    root = tmp_path / "root"
    if not root.exists():
        key = tmp_path / "key"
        key.write_text(KEY)
        install(package_dir, root, "--ingest-endpoint", "https://ingest.example.com", "--key-file", str(key))
    environment = {"PATH": os.environ["PATH"], "IMPACT_AI_PREFIX": str(root / "opt" / "impact-ai"), **(env or {})}
    out = subprocess.run(  # noqa: S603
        [str(root / "opt" / "impact-ai" / "bin" / "impact-ai-run"), *args],
        env=environment,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)


def test_the_launcher_sets_a_pythons_start_the_export_address_and_the_service_name(package, tmp_path):
    prefix = tmp_path / "root" / "opt" / "impact-ai" / "payload" / "python"
    seen = (
        run_in(package[1], tmp_path, "--service-name", "ranker", "--", "env", "--language", "python") if False else None
    )
    seen = run_in(package[1], tmp_path, "--service-name", "ranker", "--language", "python", "--", "env")
    assert seen["PYTHONPATH"] == f"{prefix}/opentelemetry/instrumentation/auto_instrumentation:{prefix}"
    assert seen["IMPACT_OTLP_ENDPOINT"] == "http://127.0.0.1:4318"
    assert seen["OTEL_RESOURCE_ATTRIBUTES"] == "service.name=ranker"


def test_the_launcher_keeps_what_the_service_already_sets(package, tmp_path):
    env = {
        "PYTHONPATH": "/app/vendor",
        "NODE_OPTIONS": "--max-old-space-size=256",
        "OTEL_RESOURCE_ATTRIBUTES": "team=ai",
    }
    seen = run_in(package[1], tmp_path, "--service-name", "ranker", "--language", "python", "--", "env", env=env)
    assert (
        seen["PYTHONPATH"].endswith(":/app/vendor")
        and seen["OTEL_RESOURCE_ATTRIBUTES"] == "team=ai,service.name=ranker"
    )
    node = run_in(package[1], tmp_path, "--language", "node", "--", "env", env=env)
    assert node["NODE_OPTIONS"].startswith("--max-old-space-size=256 --require ")
    assert node["NODE_OPTIONS"].endswith("/payload/nodejs/autoinstrumentation.js")


def test_a_command_the_launcher_does_not_know_runs_as_it_was(package, tmp_path):
    seen = run_in(package[1], tmp_path, "--", "env")
    assert not {"PYTHONPATH", "NODE_OPTIONS", "IMPACT_OTLP_ENDPOINT"} & seen.keys()


def test_a_package_that_is_gone_does_not_stop_the_service(package, tmp_path):
    shutil.rmtree(tmp_path / "gone", ignore_errors=True)
    seen = run_in(
        package[1], tmp_path, "--language", "python", "--", "env", env={"IMPACT_AI_PREFIX": str(tmp_path / "gone")}
    )
    assert "PYTHONPATH" not in seen


# --- the collector service's start, against a real collector ------------------------------------------------


class Imds(ThreadingHTTPServer):
    def __init__(self):
        class Handler(BaseHTTPRequestHandler):
            def do_PUT(self):  # noqa: N802
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"token")

            def do_GET(self):  # noqa: N802
                if self.headers.get("X-aws-ec2-metadata-token") != "token":
                    self.send_response(401)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(
                    b'{"instanceId" : "i-0123456789abcdef0", "accountId" : "123456789012", "region" : "eu-west-1"}'
                )

            def log_message(self, *args):
                pass

        super().__init__(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()


@pytest.fixture
def real_package(tmp_path_factory, payloads):
    scratch = tmp_path_factory.mktemp("real")
    binary = build.collector_binary("amd64", Path(TARBALL), scratch)
    reporter = scratch / "impact-reporter"
    reporter.write_text('#!/bin/sh\n[ "$1" = fetch-key ] && echo "$FAKE_KEY"\n')
    reporter.chmod(0o755)
    tree = scratch / "tree"
    build.stage(
        tree, arch="amd64", version="1.2.3", collector=binary, reporter=reporter, python=payloads[0], nodejs=payloads[1]
    )
    return tree


def start_service(tree: Path, tmp_path: Path, ingest: Ingest, extra_env: dict, *install_args: str):
    root = tmp_path / "root"
    install(tree, root, "--ingest-endpoint", "https://ingest.example.com", *install_args)
    # What systemd does with the unit's EnvironmentFile.
    from_file = dict(
        line.split("=", 1)
        for line in (root / "etc" / "impact-ai" / "collector.env").read_text().splitlines()
        if line and not line.startswith("#")
    )
    environment = {
        "PATH": os.environ["PATH"],
        **from_file,
        "IMPACT_AI_PREFIX": str(root / "opt" / "impact-ai"),
        **extra_env,
    }
    # The installer wrote an https address: the test's ingest speaks plain HTTP.
    environment["IMPACT_INGEST_ENDPOINT"] = ingest.url
    return subprocess.Popen(  # noqa: S603
        [str(root / "opt" / "impact-ai" / "libexec" / "impact-ai-collector")],
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )


def wait_listening(process):
    import socket

    for _ in range(100):
        if process.poll() is not None:
            raise AssertionError(process.stdout.read())
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", 4318)) == 0:
                return
        time.sleep(0.1)
    raise AssertionError("the collector did not listen")


def stop(process):
    process.terminate()
    try:
        process.wait(10)
    except subprocess.TimeoutExpired:
        process.kill()


@needs_tarball
@pytest.mark.skipif(not free_port_pair_is_free(), reason="ports 4318 and 13133 are in use")
@pytest.mark.parametrize("mode", ["credential", "secret"])
def test_the_service_reads_the_key_finds_the_machine_and_the_collector_adds_both(real_package, tmp_path, mode):
    imds, ingest = Imds(), Ingest()
    imds_url = f"http://127.0.0.1:{imds.server_address[1]}"
    key = tmp_path / "key"
    key.write_text(KEY)
    credentials = tmp_path / "credentials"
    credentials.mkdir()
    (credentials / "ingest-key").write_text(KEY)
    if mode == "credential":
        process = start_service(
            real_package,
            tmp_path,
            ingest,
            {"CREDENTIALS_DIRECTORY": str(credentials), "IMPACT_IMDS": imds_url},
            "--key-file",
            str(key),
        )
    else:
        process = start_service(
            real_package,
            tmp_path,
            ingest,
            {"FAKE_KEY": KEY, "IMPACT_IMDS": imds_url},
            "--key-secret",
            "impact-ai/ingest",
            "--region",
            "eu-west-1",
        )
    try:
        wait_listening(process)
        post_span()
        deadline = time.time() + 10
        while time.time() < deadline and not ingest.resources():
            time.sleep(0.2)
    finally:
        stop(process)
        imds.shutdown()
        ingest.close()
    (resource,) = ingest.resources()
    assert resource["host.id"] == "i-0123456789abcdef0" and resource["cloud.account.id"] == "123456789012"
    assert resource["cloud.platform"] == "aws_ec2" and resource["cloud.provider"] == "aws"
    assert resource["cloud.region"] == "the-applications-own"
    assert {k.lower(): v for k, v in ingest.requests[0][1].items()}["authorization"] == "Bearer " + KEY


@needs_tarball
def test_without_a_key_the_service_does_not_start_and_says_why(real_package, tmp_path):
    ingest = Ingest()
    try:
        process = start_service(
            real_package,
            tmp_path,
            ingest,
            {"IMPACT_PLACEMENT": "none"},
            "--key-secret",
            "impact-ai/ingest",
            "--region",
            "eu-west-1",
        )
        output, _ = process.communicate(timeout=20)
    finally:
        ingest.close()
    assert process.returncode == 1 and "no ingest key" in output


@needs_tarball
@needs_npm
@pytest.mark.skipif(not free_port_pair_is_free(), reason="ports 4318 and 13133 are in use")
def test_a_node_service_started_through_the_launcher_reaches_ingest_through_the_collector(tmp_path_factory, tmp_path):
    """The whole path on one machine: the real Node.js payload, the launcher, the collector service and an ingest."""
    scratch = tmp_path_factory.mktemp("whole")
    sys.path.insert(0, str(ROOT / "lambda"))
    import build_nodejs_layer as nodejs_layer

    node = nodejs_layer.assemble(scratch / "nodejs", version="1.2.3", scratch=scratch)
    collector = build.collector_binary("amd64", Path(TARBALL), scratch)
    reporter = scratch / "impact-reporter"
    reporter.write_text("#!/bin/sh\n")
    reporter.chmod(0o755)
    tree = scratch / "tree"
    build.stage(tree, arch="amd64", version="1.2.3", collector=collector, reporter=reporter, python=None, nodejs=node)
    app = scratch / "app"
    (app / "node_modules" / "@anthropic-ai" / "sdk").mkdir(parents=True)
    (app / "node_modules" / "@anthropic-ai" / "sdk" / "package.json").write_text(
        '{"name":"@anthropic-ai/sdk","version":"0.134.0"}'
    )
    api = tree / "payload" / "nodejs" / "node22" / "node_modules" / "@opentelemetry" / "api"
    (app / "app.js").write_text(
        f"const api = require({json.dumps(str(api))});\n"
        "api.trace.getTracer('fakeai').startSpan('chat fake-model').end();\n"
    )
    ingest = Ingest()
    key = tmp_path / "key"
    key.write_text(KEY)
    credentials = tmp_path / "credentials"
    credentials.mkdir()
    (credentials / "ingest-key").write_text(KEY)
    process = start_service(
        tree,
        tmp_path,
        ingest,
        {"CREDENTIALS_DIRECTORY": str(credentials), "IMPACT_PLACEMENT": "none", "IMPACT_CLOUD_REGION": "eu-west-1"},
        "--key-file",
        str(key),
    )
    try:
        wait_listening(process)
        launcher = tmp_path / "root" / "opt" / "impact-ai" / "bin" / "impact-ai-run"
        subprocess.run(  # noqa: S603
            [str(launcher), "--service-name", "ranker", "--", shutil.which("node"), str(app / "app.js")],
            env={"PATH": os.environ["PATH"], "IMPACT_AI_PREFIX": str(tmp_path / "root" / "opt" / "impact-ai"),
                 "IMPACT_STATE_DIR": str(tmp_path)},
            cwd=app, check=True, timeout=60,
        )  # fmt: skip
        deadline = time.time() + 15
        while time.time() < deadline and len(ingest.resources()) < 2:
            time.sleep(0.2)
    finally:
        stop(process)
        ingest.close()
    resources = ingest.resources()
    assert resources, "no span reached ingest"
    assert all(r["service.name"] == "ranker" and r["cloud.region"] == "eu-west-1" for r in resources)

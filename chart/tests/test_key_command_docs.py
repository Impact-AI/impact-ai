# SPDX-License-Identifier: Apache-2.0

"""The command impact.ai shows for the key of the AWS targets, as the three pages of the kit give it: one block, the
same in each, that downloads the reporter for the machine from the kit's GitHub release, checks it against SHA256SUMS
and runs `reporter exchange-aws`. The block runs here against a local stand-in for the release."""

from __future__ import annotations

import hashlib
import http.server
import os
import re
import subprocess
import textwrap
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PAGES = ("aws-lambda.md", "aws-ecs.md", "virtual-machines.md")
MARK = "<!-- key command:"
SYSTEMS = ("linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64")
BASE = "https://github.com/Impact-AI/impact-ai/releases/download/v$version"


def block(page: str) -> str:
    """The fenced block after the marker, left as the page shows it (a page may indent it inside a list)."""
    text = (ROOT / "docs" / page).read_text()
    after = text[text.index(MARK) :]
    found = re.search(r"^( *)```sh\n(.*?)^\1```$", after, re.MULTILINE | re.DOTALL)
    assert found, f"docs/{page} has no block after the key command marker"
    return textwrap.dedent(found.group(0)).split("\n", 1)[1].rsplit("\n", 1)[0] + "\n"


def test_the_three_pages_show_one_and_the_same_command():
    blocks = {page: block(page) for page in PAGES}
    assert len(set(blocks.values())) == 1, "the key command differs between the pages"
    text = blocks[PAGES[0]]
    assert "exchange-aws --ingest-endpoint https://<ingest> --product-id <product>" in text
    assert "--secret-name" in text and "--region" in text and "IMPACT_INSTALL_TOKEN=" in text
    assert BASE in text


def test_the_files_the_command_downloads_are_the_names_the_release_attaches():
    release = (ROOT / "scripts" / "github-release.sh").read_text()
    for system in SYSTEMS:
        assert f"reporter-{system}" in release
    assert "file=reporter-$os-$arch" in block(PAGES[0])


class Release:
    """A stand-in for the GitHub release: the four binaries (each a script that says it ran) and SHA256SUMS."""

    def __init__(self, directory: Path, tamper: bool = False):
        self.directory = directory
        lines = []
        for system in SYSTEMS:
            body = f'#!/bin/sh\necho "ran {system}: $*"\necho "token ${{IMPACT_INSTALL_TOKEN:+set}}"\n'
            lines.append(f"{hashlib.sha256(body.encode()).hexdigest()}  reporter-{system}")
            (directory / f"reporter-{system}").write_text(body + ("# changed\n" if tamper else ""))
        (directory / "SHA256SUMS").write_text("\n".join(lines) + "\n")
        handler = lambda *a, **k: http.server.SimpleHTTPRequestHandler(*a, directory=str(directory), **k)  # noqa: E731
        handler.log_message = lambda *a: None
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def run_command(release: Release, tmp_path: Path) -> subprocess.CompletedProcess:
    text = block(PAGES[0])
    text = text.replace(BASE, release.url).replace("<kit version>", "0.4.0")
    text = text.replace("<install token>", "impactinstall_test").replace("<ingest>", "ingest.example.com")
    text = text.replace("<product>", "prod_1").replace("<region>", "eu-west-1")
    return subprocess.run(  # noqa: S603 - the page's own command against a local server
        ["bash", "-c", text],  # noqa: S607
        capture_output=True, text=True, check=False, cwd=tmp_path,
        env={"PATH": os.environ["PATH"], "TMPDIR": str(tmp_path)},
    )  # fmt: skip


@pytest.fixture
def release(tmp_path):
    directory = tmp_path / "release"
    directory.mkdir()
    made = Release(directory)
    yield made
    made.close()


def test_the_command_downloads_the_binary_for_the_machine_checks_it_and_runs_exchange_aws(release, tmp_path):
    result = run_command(release, tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "OK" in result.stderr + result.stdout, "the checksum was checked"
    line = next(line for line in result.stdout.splitlines() if line.startswith("ran "))
    assert " exchange-aws --ingest-endpoint https://ingest.example.com --product-id prod_1 " in line + " "
    assert "--secret-name impact-ai/ingest --region eu-west-1" in line
    assert "token set" in result.stdout
    assert "impactinstall_test" not in result.stdout + result.stderr, (
        "the token is in the environment, not in the arguments"
    )


def test_a_binary_that_is_not_the_one_the_release_lists_is_never_run(tmp_path):
    directory = tmp_path / "tampered"
    directory.mkdir()
    release = Release(directory, tamper=True)
    try:
        result = run_command(release, tmp_path)
    finally:
        release.close()
    assert result.returncode != 0
    assert "ran " not in result.stdout, "the reporter did not run"
    assert "FAILED" in result.stdout + result.stderr

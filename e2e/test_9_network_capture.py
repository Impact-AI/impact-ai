# SPDX-License-Identifier: Apache-2.0

"""Network capture, on a cluster of its own: a Go program with no tracing calls a model provider, and its calls
arrive.

The capture DaemonSet is the one privileged part of the kit, so it runs in a shard of its own and only on a
node whose kernel can run it (5.8 or later, with BTF). kind's node is a container on the runner's kernel, so
the runner's kernel is the one that counts. Proved here, with the mock as the model provider and as impact.ai:

* off in every install: the install that follows the suite's own (no `networkCapture` value) has no DaemonSet;
* turned on for one workload of two: spans of the chosen Go program arrive with provider, model, tokens,
  placement and the source `obi`, route `capture` and level `calls_only`, and none arrives for the other
  program, which calls the same provider at the same pace;
* only model calls arrive (no plain HTTP, server or database span), and no content, no URL and no query:
  nothing of the calls but what the documentation says leaves;
* payload capture is a separate choice and marks what it keeps as seen on the network;
* turned off, and on uninstall, the DaemonSet, its role and its binding are gone; the Go programs were never
  restarted or changed.
"""

from __future__ import annotations

import os
import platform
from pathlib import Path

import pytest

from kube import MANIFESTS, exists, get, helm, install, kubectl, rollout, wait_until

NAMESPACE = "impact-ai"
CAPTURE = "capture-go"
CHOSEN = (
    "--set",
    "networkCapture.enabled=true",
    "--set",
    f"networkCapture.workloads[0].namespace={CAPTURE}",
    "--set",
    "networkCapture.workloads[0].name=go-caller",
)
DAEMONSET = "impact-ai-network-capture"
ROLE = "impact-ai-kit-network-capture"
CONTENT_KEYS = ("gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions")
# What the filter lets through of a span, besides gen_ai.* (reporter/internal/capture).
ALLOWED = {
    "server.address", "server.port", "http.request.method", "http.response.status_code", "error.type",
    "openai.api.type", "impact.capture.content",
}  # fmt: skip


def kernel_can_run_obi() -> str | None:
    """Why this machine's kernel cannot run OBI, or None. kind's node shares it."""
    release = platform.release()
    major, minor = (int(part) for part in release.split(".")[:2])
    if (major, minor) < (5, 8):
        return f"kernel {release} is older than 5.8"
    if not Path("/sys/kernel/btf/vmlinux").exists():
        return f"kernel {release} does not expose BTF (/sys/kernel/btf/vmlinux)"
    if not Path("/sys/kernel/tracing").is_dir():
        return "/sys/kernel/tracing is not a directory on this machine"
    return None


@pytest.fixture(scope="module", autouse=True)
def an_ebpf_node():
    why = kernel_can_run_obi()
    if why:
        # CI runs this module to prove network capture: a runner that cannot is a failure, not a quiet skip.
        if os.environ.get("CI"):
            pytest.fail(f"this runner cannot run network capture: {why}")
        pytest.skip(f"network capture needs an eBPF-capable kernel: {why}")


def captured(world, since: int = 0) -> list[dict]:
    return [s for s in world.mock.spans(since=since) if s["resource"].get("impact.source.route") == "capture"]


def of(spans: list[dict], deployment: str) -> list[dict]:
    return [s for s in spans if s["resource"].get("k8s.deployment.name") == deployment]


def test_it_is_off_in_an_install_that_does_not_ask(world):
    install()
    assert not exists("-n", NAMESPACE, "daemonset", DAEMONSET)
    assert not exists("clusterrole", ROLE)


def test_a_chosen_go_program_arrives_and_the_other_does_not(world):
    kubectl("apply", "-f", str(MANIFESTS / "go-callers.yaml"))
    rollout("deployment/go-caller", CAPTURE)
    rollout("deployment/other-caller", CAPTURE)
    pods_before = {p["metadata"]["uid"] for p in get("-n", CAPTURE, "pods")["items"]}

    install(extra=CHOSEN)
    rollout(f"daemonset/{DAEMONSET}", NAMESPACE, timeout=300)
    since = world.mock.last_seq()

    spans = wait_until(
        lambda: of(captured(world, since), "go-caller") or None, timeout=240, message="a captured call of go-caller"
    )
    span = spans[0]
    assert span["attrs"]["gen_ai.provider.name"] == "openai"
    assert span["attrs"]["gen_ai.operation.name"] == "chat"
    assert span["attrs"]["gen_ai.request.model"] == "gpt-4o-mini"
    assert span["attrs"]["gen_ai.usage.input_tokens"] == 7 and span["attrs"]["gen_ai.usage.output_tokens"] == 5
    resource = span["resource"]
    assert resource["k8s.namespace.name"] == CAPTURE
    assert resource["impact.source.id"] == "obi" and resource["impact.source.decoder"] == "obi-genai/1"
    assert resource["impact.capture.fidelity"] == "calls_only"
    assert resource["k8s.cluster.uid"] == world.cluster_uid  # the gateway put its own cluster on it

    # More calls go by, of both programs; only the chosen one is ever seen, and only as model calls without content.
    other_calls = kubectl("-n", CAPTURE, "logs", "deploy/other-caller").stdout
    assert "status 200" in other_calls  # it does call the provider, at the same pace
    wait_until(lambda: len(of(captured(world, since), "go-caller")) >= 5 or None, timeout=120, message="five calls")
    everything = captured(world, since)
    assert of(everything, "other-caller") == []
    assert {s["resource"].get("k8s.deployment.name") for s in everything} == {"go-caller"}
    for s in everything:
        assert s["attrs"].get("gen_ai.operation.name") and s["attrs"].get("gen_ai.provider.name")
        assert not [k for k in s["attrs"] if k in CONTENT_KEYS]
        assert not [k for k in s["attrs"] if not (k.startswith("gen_ai.") or k in ALLOWED)], s["attrs"]
        assert "impact.capture.content" not in s["attrs"]
    # the workloads were never touched: the same pods since before network capture, and nothing injected
    assert {p["metadata"]["uid"] for p in get("-n", CAPTURE, "pods")["items"]} == pods_before
    for p in get("-n", CAPTURE, "pods")["items"]:
        assert [c["name"] for c in p["spec"]["containers"]] == ["app"] and not p["spec"].get("initContainers")


def test_the_pods_are_what_the_documentation_says():
    pod = get("-n", NAMESPACE, "pods", "-l", "app.kubernetes.io/name=network-capture")["items"][0]
    spec = pod["spec"]
    assert spec["hostPID"] is True
    obi = next(c for c in spec["containers"] if c["name"] == "obi")["securityContext"]
    assert obi["capabilities"]["add"] == [
        "BPF",
        "PERFMON",
        "NET_RAW",
        "SYS_PTRACE",
        "CHECKPOINT_RESTORE",
        "DAC_READ_SEARCH",
    ]
    assert not obi.get("privileged")
    assert all(s.get("ready") for s in pod["status"]["containerStatuses"])


def test_payload_capture_is_a_separate_choice_and_is_marked(world):
    install(extra=(*CHOSEN, "--set", "networkCapture.payloadCapture=true"))
    rollout(f"daemonset/{DAEMONSET}", NAMESPACE, timeout=300)
    since = world.mock.last_seq()

    def marked():
        return [s for s in of(captured(world, since), "go-caller") if "impact.capture.content" in s["attrs"]]

    # A call OBI read without its payload is marked not_captured (capture.go); the test waits for one read in full.
    spans = wait_until(
        lambda: [s for s in marked() if s["attrs"]["impact.capture.content"] == "seen_on_network"] or None,
        timeout=240,
        message=lambda: f"a captured call with content; the marked calls so far: {[s['attrs'] for s in marked()][:3]}",
    )
    span = spans[0]
    assert span["attrs"]["impact.capture.content"] == "seen_on_network"
    assert "hello from the go caller" in str(span["attrs"].get("gen_ai.input.messages"))
    assert "Hello from the stub." in str(span["attrs"].get("gen_ai.output.messages"))
    assert not [s for s in captured(world, since) if "url.full" in s["attrs"] or "url.query" in s["attrs"]]


def test_turned_off_it_leaves_nothing(world):
    install(extra=("--set", "networkCapture.enabled=false"))
    wait_until(
        lambda: not exists("-n", NAMESPACE, "daemonset", DAEMONSET) or None, timeout=120, message="the DaemonSet gone"
    )
    assert not exists("clusterrole", ROLE) and not exists("clusterrolebinding", ROLE)
    assert not exists("-n", NAMESPACE, "configmap", DAEMONSET) and not exists(
        "-n", NAMESPACE, "serviceaccount", DAEMONSET
    )


def test_uninstall_removes_it_with_the_kit(world):
    install(extra=CHOSEN)
    rollout(f"daemonset/{DAEMONSET}", NAMESPACE, timeout=300)
    result = helm("uninstall", "impact-ai", "--namespace", NAMESPACE, "--wait", "--timeout", "5m", check=False)
    assert result.returncode == 0, result.stderr
    assert not exists("clusterrole", ROLE) and not exists("clusterrolebinding", ROLE)
    assert not exists("-n", NAMESPACE, "daemonset", DAEMONSET)

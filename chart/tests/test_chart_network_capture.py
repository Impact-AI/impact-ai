# SPDX-License-Identifier: Apache-2.0

"""Network capture is opt-in, names its workloads, and asks for exactly the privileges its documentation states.

The one privileged part of the kit: a DaemonSet of two containers, OBI (the eBPF reader) and the capture
filter (the reporter image) that decides what may reach the gateway. docs/network-capture.md says what the
pods are allowed to do; the tests below hold the chart to it, so that a new privilege has to change both.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import yaml
from test_chart import CHART, DIGEST, find, helm, kinds, render

ROOT = CHART.parents[1]
DOC = (ROOT / "docs" / "network-capture.md").read_text()
ON = (
    "networkCapture.enabled=true",
    "networkCapture.workloads[0].namespace=shop",
    "networkCapture.workloads[0].name=assistant",
)
CAPABILITIES = ["BPF", "PERFMON", "NET_RAW", "SYS_PTRACE", "CHECKPOINT_RESTORE", "DAC_READ_SEARCH"]


@pytest.fixture(scope="module")
def on() -> list:
    return render(*ON)


def daemonset(documents: list) -> dict:
    return find(documents, "DaemonSet", "impact-ai-network-capture")


def container(documents: list, name: str) -> dict:
    (found,) = [c for c in daemonset(documents)["spec"]["template"]["spec"]["containers"] if c["name"] == name]
    return found


def env(c: dict) -> dict:
    return {e["name"]: e.get("value") for e in c["env"]}


def test_it_is_off_in_every_install():
    default = render()
    assert not [d for d in default if "network-capture" in d["metadata"]["name"]]
    assert "DaemonSet" not in kinds(default)
    # (the webhook certificate is made at every render, so the objects are compared by what they are)
    named = lambda documents: sorted((d["kind"], d["metadata"]["name"]) for d in documents)  # noqa: E731
    assert named(render("networkCapture.enabled=false", *ON[1:])) == named(default)
    values = yaml.safe_load((CHART / "values.yaml").read_text())
    assert values["networkCapture"]["enabled"] is False
    assert values["networkCapture"]["payloadCapture"] is False
    assert values["networkCapture"]["privileged"] is False


def test_it_needs_named_workloads_and_never_a_pattern():
    named = ("networkCapture.workloads[0].namespace=shop", "networkCapture.workloads[0].name=a")
    for sets, message in (
        (("networkCapture.enabled=true",), "networkCapture.workloads is empty"),
        (("networkCapture.enabled=true", "networkCapture.workloads[0].name=a"), "missing property 'namespace'"),
        (("networkCapture.enabled=true", "networkCapture.workloads[0].namespace=shop"), "missing property 'name'"),
        (
            (
                "networkCapture.enabled=true",
                "networkCapture.workloads[0].namespace=*",
                "networkCapture.workloads[0].name=a",
            ),
            "namespace",
        ),
        (
            (
                "networkCapture.enabled=true",
                "networkCapture.workloads[0].namespace=shop",
                "networkCapture.workloads[0].name=a*",
            ),
            "name",
        ),
        (
            (
                "networkCapture.enabled=true",
                "networkCapture.workloads[0].namespace=shop",
                "networkCapture.workloads[0].name=A_b",
            ),
            "name",
        ),
        (("networkCapture.enabled=true", *named, "networkCapture.workloads[0].kind=Pod"), "kind"),
    ):
        command = ["template", "impact-ai", str(CHART), "-f", str(CHART / "ci" / "values.yaml")]
        result = helm(*command, *[x for s in sets for x in ("--set", s)], check=False)
        assert result.returncode != 0 and message in result.stderr, (sets, result.stderr[-300:])


def test_the_buffer_is_bounded_by_what_obi_allows():
    for size in ("1023", "262145"):
        result = helm(
            "template",
            "impact-ai",
            str(CHART),
            "-f",
            str(CHART / "ci" / "values.yaml"),
            "--set",
            f"networkCapture.bufferBytes={size}",
            *[x for s in ON for x in ("--set", s)],
            check=False,
        )
        assert result.returncode != 0, size


def test_obi_attaches_to_the_chosen_workloads_only(on):
    config = yaml.safe_load(find(on, "ConfigMap", "impact-ai-network-capture")["data"]["obi.yaml"])
    assert config == {"discovery": {"instrument": [{"k8s_namespace": "shop", "k8s_deployment_name": "assistant"}]}}
    other = render(
        "networkCapture.enabled=true",
        "networkCapture.workloads[0].namespace=a",
        "networkCapture.workloads[0].name=b",
        "networkCapture.workloads[0].kind=StatefulSet",
        "networkCapture.workloads[1].namespace=c",
        "networkCapture.workloads[1].name=d",
        "networkCapture.workloads[1].kind=CronJob",
    )
    config = yaml.safe_load(find(other, "ConfigMap", "impact-ai-network-capture")["data"]["obi.yaml"])
    assert config["discovery"]["instrument"] == [
        {"k8s_namespace": "a", "k8s_statefulset_name": "b"},
        {"k8s_namespace": "c", "k8s_cronjob_name": "d"},
    ]
    args = container(other, "filter")["args"]
    assert "--workloads=a/b,c/d" in args


def test_the_privileges_are_the_ones_the_documentation_states(on):
    spec = daemonset(on)["spec"]["template"]["spec"]
    assert spec["hostPID"] is True and not spec.get("hostNetwork")
    obi = container(on, "obi")["securityContext"]
    assert not obi.get("privileged")
    assert obi["capabilities"]["drop"] == ["ALL"]
    assert obi["capabilities"]["add"] == CAPABILITIES
    assert "SYS_ADMIN" not in json.dumps(on)  # never: it would let OBI write into the memory of the workload
    assert obi["readOnlyRootFilesystem"] is True and obi["allowPrivilegeEscalation"] is False
    for capability in CAPABILITIES:
        assert f"`{capability}`" in DOC
    assert "`SYS_ADMIN` is never added" in DOC
    # the host paths: read-only use of two, and nothing else of the node
    host = {v["name"]: v["hostPath"]["path"] for v in spec["volumes"] if "hostPath" in v}
    assert host == {"cgroup": "/sys/fs/cgroup", "tracefs": "/sys/kernel/tracing"}
    for path in host.values():
        assert f"`{path}`" in DOC


def test_older_kernels_and_privileged_nodes_are_each_one_value(on):
    older = render(*ON, "networkCapture.kernelBefore511=true")
    assert container(older, "obi")["securityContext"]["capabilities"]["add"] == [*CAPABILITIES, "SYS_RESOURCE"]
    privileged = render(*ON, "networkCapture.privileged=true")
    assert container(privileged, "obi")["securityContext"] == {"privileged": True}


def test_the_filter_is_unprivileged_holds_no_key_and_no_token(on):
    spec = daemonset(on)["spec"]["template"]["spec"]
    filt = container(on, "filter")
    context = filt["securityContext"]
    assert context["runAsNonRoot"] is True and context["capabilities"]["drop"] == ["ALL"]
    assert context["readOnlyRootFilesystem"] is True and context["allowPrivilegeEscalation"] is False
    assert DIGEST.search(filt["image"])
    assert filt["args"][0] == "capture" and "--listen=127.0.0.1:4318" in filt["args"]
    assert "env" not in filt and "envFrom" not in filt  # no ingest key, no Secret
    assert "--content" not in filt["args"]
    # The pod mounts no token by itself; OBI's container alone gets one, by a projected volume.
    assert spec["automountServiceAccountToken"] is False
    mounts = {c["name"]: [m["mountPath"] for m in c["volumeMounts"]] for c in spec["containers"] if "volumeMounts" in c}
    assert "/var/run/secrets/kubernetes.io/serviceaccount" in mounts["obi"]
    assert "volumeMounts" not in filt
    assert not [v for v in spec["volumes"] if "secret" in v]
    assert find(on, "ServiceAccount", "impact-ai-network-capture")["automountServiceAccountToken"] is False


def test_the_filter_sends_to_the_gateway_and_never_to_impact_ai(on):
    args = container(on, "filter")["args"]
    assert "--forward-endpoint=http://impact-ai-gateway.impact-ai.svc:4318" in args
    assert not [a for a in args if "ingest.example" in a]


def test_obi_exports_traces_json_to_the_filter_and_nowhere_else(on):
    e = env(container(on, "obi"))
    assert e["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] == "http://127.0.0.1:4318/v1/traces"
    assert e["OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"] == "http/json"
    # Only the traces endpoint: the general one would switch the metrics export on as well.
    assert "OTEL_EXPORTER_OTLP_ENDPOINT" not in e and "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT" not in e
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in e
    assert not [v for v in e.values() if v and re.search(r"https?://(?!127\.0\.0\.1)", v)]


def test_the_workload_is_never_changed(on):
    e = env(container(on, "obi"))
    assert e["OTEL_EBPF_BPF_CONTEXT_PROPAGATION"] == "disabled"
    assert e["OTEL_EBPF_ENFORCE_SYS_CAPS"] == "true"


def test_only_model_providers_are_read(on):
    e = env(container(on, "obi"))
    read = {k for k, v in e.items() if k.startswith("OTEL_EBPF_HTTP_") and v == "true"}
    assert read == {
        f"OTEL_EBPF_HTTP_{p}_ENABLED" for p in ("OPENAI", "ANTHROPIC", "GEMINI", "BEDROCK", "OLLAMA", "QWEN")
    } | {"OTEL_EBPF_HTTP_GENAI_EMBEDDING_ENABLED"}
    assert e["OTEL_EBPF_BPF_BUFFER_SIZE_HTTP"] == "262144"


def test_content_is_a_separate_choice():
    on_with_content = render(*ON, "networkCapture.payloadCapture=true")
    assert "--content" in container(on_with_content, "filter")["args"]
    # OBI leaves message content out unless its configuration names it (its attributes.select.traces.include)
    config = yaml.safe_load(find(on_with_content, "ConfigMap", "impact-ai-network-capture")["data"]["obi.yaml"])
    included = config["attributes"]["select"]["traces"]["include"]
    capture = (Path(__file__).resolve().parents[2] / "reporter" / "internal" / "capture" / "capture.go").read_text()
    content_keys = set(re.findall(r'"(gen_ai\.[a-z_.]+)":\s+true', capture.split("var contentKeys")[1].split("}")[0]))
    assert set(included) == content_keys | {"error.type"}, "OBI's list and the filter's content keys must agree"
    without = find(render(*ON), "ConfigMap", "impact-ai-network-capture")["data"]["obi.yaml"]
    assert "attributes" not in yaml.safe_load(without)
    smaller = render(*ON, "networkCapture.bufferBytes=65536")
    assert env(container(smaller, "obi"))["OTEL_EBPF_BPF_BUFFER_SIZE_HTTP"] == "65536"


def test_the_role_reads_pods_and_never_secrets(on):
    role = find(on, "ClusterRole", "impact-ai-kit-network-capture")
    assert role["rules"] == [
        {"apiGroups": [""], "resources": ["pods", "services", "nodes"], "verbs": ["list", "watch"]},
        {"apiGroups": ["apps"], "resources": ["replicasets"], "verbs": ["list", "watch"]},
    ]
    binding = find(on, "ClusterRoleBinding", "impact-ai-kit-network-capture")
    assert binding["subjects"] == [
        {"kind": "ServiceAccount", "name": "impact-ai-network-capture", "namespace": "impact-ai"}
    ]
    # cluster-scoped, so the same name whatever the release is called, and found by the uninstall script's labels
    other = render(*ON, release="other", namespace="elsewhere")
    assert (
        find(other, "ClusterRole", "impact-ai-kit-network-capture")["metadata"]["labels"]["app.kubernetes.io/instance"]
        == "other"
    )


def test_the_image_is_upstream_obi_by_digest_and_follows_a_mirror(on):
    image = container(on, "obi")["image"]
    assert image.startswith("docker.io/otel/ebpf-instrument:v1.0.0@sha256:") and DIGEST.search(image)
    mirrored = render(*ON, "global.imageRegistry=mirror.example.test")
    assert container(mirrored, "obi")["image"].startswith("mirror.example.test/otel/ebpf-instrument:v1.0.0@sha256:")
    assert container(mirrored, "filter")["image"].startswith("mirror.example.test/impact-ai/kubernetes-reporter:")


def test_placement_follows_the_kit_and_can_be_narrowed(on):
    spec = daemonset(on)["spec"]["template"]["spec"]
    assert spec["nodeSelector"] == {"kubernetes.io/os": "linux"}
    narrowed = render(*ON, "nodeSelector.pool=general", "networkCapture.nodeSelector.gpu=yes")
    assert daemonset(narrowed)["spec"]["template"]["spec"]["nodeSelector"] == {
        "kubernetes.io/os": "linux",
        "pool": "general",
        "gpu": "yes",
    }


def test_a_new_choice_restarts_the_pods(on):
    first = daemonset(on)["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
    second = daemonset(
        render(*ON, "networkCapture.workloads[1].namespace=shop", "networkCapture.workloads[1].name=other")
    )
    assert second["spec"]["template"]["metadata"]["annotations"]["checksum/config"] != first


def test_what_the_page_says_about_the_values_is_true():
    schema = json.loads((CHART / "values.schema.json").read_text())["properties"]["networkCapture"]["properties"]
    values = yaml.safe_load((CHART / "values.yaml").read_text())["networkCapture"]
    assert schema["bufferBytes"]["maximum"] == values["bufferBytes"] == 262144
    for value in (
        "networkCapture.enabled",
        "networkCapture.payloadCapture",
        "networkCapture.kernelBefore511",
        "networkCapture.privileged",
    ):
        assert value in DOC
    assert (ROOT / "docs" / "network-capture.md").is_file() and Path(ROOT / "CHANGELOG.md").read_text().count(
        "network-capture.md"
    ) >= 1

# SPDX-License-Identifier: Apache-2.0

"""The chart can run the forward-first gateway of workloads switched to Copy to impact.ai, and runs it only when asked.

`reporter forward` relays a switched workload's export to its own backend first, byte for byte on a vendor protocol, and
copies what the backend accepted to the kit's gateway. The chart runs it from the reporter image behind a Service, at
least two replicas with a disruption budget, with the original targets in one Secret and no ingest key and no Kubernetes
permission of its own.
"""

from __future__ import annotations

import base64
import json

import pytest
import yaml
from test_chart import CHART, CI_VALUES, find, helm, kinds, render

ROUTES_OBJECT = "impact-ai-forward-routes"
VALUES = yaml.safe_load((CHART / "values.yaml").read_text())
CREDENTIAL = "planted-token-value"


def route(index: int, name: str, port: int, protocol: str, target: str, **extra: str) -> list[str]:
    """The --set flags of one route."""
    fields = {"name": name, "port": port, "protocol": protocol, "target": target, **extra}
    return [f"forward.routes[{index}].{key}={value}" for key, value in fields.items()]


DATADOG = route(0, "checkout-dd", 8126, "relay", "http://datadog-agent.monitoring.svc:8126", decode="datadog")
TRACELOOP = route(1, "tl", 4318, "otlp-http", "https://otlp.example.test", source="traceloop", base="true")


def forward(*extra: str) -> list:
    return render("forward.enabled=true", *DATADOG, *extra)


def deployment(documents: list) -> dict:
    return find(documents, "Deployment", "impact-ai-forward")


def pod(documents: list) -> dict:
    return deployment(documents)["spec"]["template"]["spec"]


def routes_of(documents: list) -> list:
    return json.loads(base64.b64decode(find(documents, "Secret", ROUTES_OBJECT)["data"]["routes.json"]))["routes"]


def template(sets: list[str], *flags: str):
    command = ["template", "impact-ai", str(CHART), "-f", str(CI_VALUES), *flags]
    for item in sets:
        command += ["--set", item]
    return helm(*command, check=False)


def test_it_is_off_by_default_and_the_default_installs_nothing_of_it():
    assert VALUES["forward"]["enabled"] is False
    assert "impact-ai-forward" not in yaml.dump(render())


def test_it_runs_the_reporter_image_in_forward_mode_beside_the_kits_gateway():
    documents = forward()
    container = pod(documents)["containers"][0]
    reporter = find(documents, "Deployment", "impact-ai-reporter")["spec"]["template"]["spec"]["containers"][0]
    assert container["image"] == reporter["image"] and "@sha256:" in container["image"]
    assert container["args"][0] == "forward"
    assert "--routes-file=/etc/impact-forward/routes.json" in container["args"]
    assert "--copy-endpoint=http://impact-ai-gateway.impact-ai.svc:4318" in container["args"]
    assert "--queue-mib=64" in container["args"]


def test_it_runs_two_replicas_one_at_a_time_with_a_disruption_budget():
    documents = forward()
    assert deployment(documents)["spec"]["replicas"] == 2
    assert deployment(documents)["spec"]["strategy"]["rollingUpdate"] == {"maxUnavailable": 0, "maxSurge": 1}
    budget = find(documents, "PodDisruptionBudget", "impact-ai-forward")
    assert budget["spec"]["minAvailable"] == 1
    assert budget["spec"]["selector"] == deployment(documents)["spec"]["selector"]


@pytest.mark.parametrize("replicas", ["0", "1"])
def test_the_install_refuses_fewer_than_two_replicas(replicas):
    result = template(["forward.enabled=true", *DATADOG, f"forward.replicas={replicas}"])
    assert result.returncode != 0 and "/forward/replicas" in result.stderr  # the schema says so first


def test_the_template_itself_refuses_one_replica_when_the_schema_is_skipped():
    result = template(["forward.enabled=true", *DATADOG, "forward.replicas=1"], "--skip-schema-validation")
    assert result.returncode != 0 and "at least two replicas" in result.stderr


def test_it_never_holds_the_ingest_key_or_a_kubernetes_permission():
    documents = forward("ingest.key=planted-ingest-key")
    spec = pod(documents)
    container = spec["containers"][0]
    assert spec["automountServiceAccountToken"] is False and "serviceAccountName" not in spec
    assert not container.get("env") and "--copy-key-file" not in " ".join(container["args"])
    assert [volume["name"] for volume in spec["volumes"]] == ["routes"]
    assert "planted-ingest-key" not in yaml.dump(deployment(documents))
    assert "planted-ingest-key" not in yaml.dump(find(documents, "Secret", ROUTES_OBJECT))


def test_it_runs_unprivileged_with_a_read_only_filesystem():
    spec = pod(forward())
    assert spec["securityContext"]["runAsNonRoot"] is True and spec["securityContext"]["runAsUser"] == 65532
    context = spec["containers"][0]["securityContext"]
    assert context["readOnlyRootFilesystem"] is True and context["allowPrivilegeEscalation"] is False
    assert context["capabilities"] == {"drop": ["ALL"]}
    assert "privileged" not in context and "hostNetwork" not in spec


def test_the_routes_are_one_secret_the_binary_reads_and_never_a_configmap():
    documents = forward(*TRACELOOP)
    assert routes_of(documents) == [
        {
            "name": "checkout-dd",
            "listen": ":8126",
            "protocol": "relay",
            "target": "http://datadog-agent.monitoring.svc:8126",
            "decode": "datadog",
        },
        {
            "name": "tl",
            "listen": ":4318",
            "protocol": "otlp-http",
            "target": "https://otlp.example.test",
            "source": "traceloop",
            "base": True,
        },
    ]
    assert not [d for d in documents if d["kind"] == "ConfigMap" and "forward" in d["metadata"]["name"]]
    assert pod(documents)["volumes"][0]["secret"]["secretName"] == ROUTES_OBJECT


def test_a_target_with_a_credential_is_in_the_secret_and_nowhere_else_in_the_render():
    target = f"https://otlp.example.test/v1/traces?token={CREDENTIAL}"
    documents = render("forward.enabled=true", *route(0, "tl", 4318, "otlp-http", target, source="traceloop"))
    holders = []
    for document in documents:
        decoded = base64.b64decode(document.get("data", {}).get("routes.json", "")).decode()
        elsewhere = yaml.dump({key: value for key, value in document.items() if key != "data"})
        if CREDENTIAL in decoded + elsewhere:
            holders.append(f"{document['kind']}/{document['metadata']['name']}")
    assert holders == [f"Secret/{ROUTES_OBJECT}"]


def test_the_service_and_the_container_name_every_route_port():
    documents = forward(*TRACELOOP)
    service = find(documents, "Service", "impact-ai-forward")
    assert [(p["name"], p["port"], p["targetPort"]) for p in service["spec"]["ports"]] == [
        ("checkout-dd", 8126, 8126),
        ("tl", 4318, 4318),
    ]
    ports = pod(documents)["containers"][0]["ports"]
    assert [(p["name"], p["containerPort"]) for p in ports] == [("health", 8082), ("route-0", 8126), ("route-1", 4318)]
    assert all(len(p["name"]) <= 15 for p in ports)
    assert service["spec"]["selector"] == deployment(documents)["spec"]["selector"]["matchLabels"]


def test_a_secret_of_your_own_replaces_the_routes_and_is_mounted_unchanged():
    ports = ["forward.ports[0].name=checkout-dd", "forward.ports[0].port=8126"]
    documents = render("forward.enabled=true", "forward.existingSecret=my-routes", *ports)
    assert not [d for d in documents if d["kind"] == "Secret" and d["metadata"]["name"] == ROUTES_OBJECT]
    assert pod(documents)["volumes"][0]["secret"]["secretName"] == "my-routes"
    assert find(documents, "Service", "impact-ai-forward")["spec"]["ports"][0]["port"] == 8126


def test_new_routes_restart_the_pods():
    first = deployment(forward())["spec"]["template"]["metadata"]["annotations"]
    other = deployment(forward("forward.routes[0].port=8127"))["spec"]["template"]["metadata"]["annotations"]
    assert first["checksum/routes"] != other["checksum/routes"]


def refused(*sets: str) -> list[str]:
    return ["forward.enabled=true", *sets]


@pytest.mark.parametrize(
    ("sets", "message"),
    [
        (refused(), "needs the routes"),
        (refused(*DATADOG, "forward.existingSecret=mine"), "use one"),
        (refused("forward.existingSecret=mine"), "needs forward.ports"),
        (refused(*route(0, "a", 80, "relay", "http://x")), "/forward/routes/0/port"),
        (refused(*route(0, "a", 8082, "relay", "http://x")), "health port"),
        (refused(*DATADOG, *route(1, "other", 8126, "relay", "http://x")), "repeats a name or a port"),
        (refused(*route(0, "a", 8126, "grpc", "http://x")), "/forward/routes/0/protocol"),
        (refused(*route(0, "Bad_Name", 8126, "relay", "http://x")), "/forward/routes/0/name"),
    ],
)
def test_a_route_that_cannot_work_is_refused_at_install(sets, message):
    result = template(sets)
    assert result.returncode != 0 and message in result.stderr, result.stderr


def test_the_kit_still_installs_what_it_did_with_the_relay_beside_it():
    assert kinds(forward()) - kinds(render()) == {"PodDisruptionBudget"}
    assert {"Deployment", "Service", "Secret"} <= kinds(forward())

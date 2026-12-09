# SPDX-License-Identifier: Apache-2.0

"""Copy to impact.ai, on the token install of test_8_auto_cover.py: a workload that keeps its own tracer.

impact.ai's list (the mock serves it as impact.cover.v2) names a workload in its copy entries. At its next
rollout the cover
pod points the tracer's address at the kit's gateway, which forwards to the original target first and copies what it
accepted. Proved here, on a kind cluster, for the two tracers the fixtures have: an OpenTelemetry exporter
(`own-otel`) and
Datadog's tracer (`legacy-tracer`), each exporting to the customer's own backend (`theirs`):

* the list restarts nothing; the next rollout points the address at the gateway, and the pod carries the
  marker and label;
* the customer's backend still receives the workload's export, and a copy arrives at impact.ai with its source
  and route;
* the original target is in the one Secret of routes and nowhere in a pod, a log or what impact.ai received;
* the reporter reports the pods that point at the gateway, and the exporter settings by source, never the address;
* Stop copying: the next pod keeps its own target and the gateway still serves the pod that points at it;
* the cover pod's only permission is that one Secret, and the uninstall script names a pod still switched and stops.
"""

from __future__ import annotations

import json

import pytest
from test_8_auto_cover import FAST_POLL, NAMESPACE, restart, settle, wait_for_list, wait_operator_ready

from kube import (
    CHART,
    INTERVAL,
    call_app,
    exists,
    get,
    helm,
    install_with_token,
    kubectl,
    rollout,
    running_pod,
    wait_until,
)

GATEWAY = "http://impact-ai-forward.impact-ai.svc"
ROUTES = "impact-ai-forward-routes"
OWN_OTEL = {"namespace": "shop", "kind": "Deployment", "name": "own-otel", "scope": "all"}
LEGACY = {"namespace": "shop", "kind": "Deployment", "name": "legacy-tracer", "scope": "all"}


def env_of(pod: dict) -> dict:
    return {e["name"]: e.get("value") for e in pod["spec"]["containers"][0].get("env", [])}


def routes(world=None) -> list[dict]:
    out = kubectl("-n", NAMESPACE, "get", "secret", ROUTES, "-o", "jsonpath={.data.routes\\.json}").stdout
    import base64

    return json.loads(base64.b64decode(out))["routes"]


@pytest.fixture(scope="module")
def copying(world):
    """The token install with the gateway and Copy on, and the workloads of the suite."""
    if not exists("-n", NAMESPACE, "deployment", "impact-ai-cover"):
        world.mock.reset()
        world.mock.control(require_key="e2e-ingest-key-" + "0123456789abcdef" * 2)
        install_with_token(world.mock.token(), extra=FAST_POLL)
    helm(
        "upgrade", "impact-ai", str(CHART), "--namespace", NAMESPACE, "--reuse-values", "--wait", "--timeout", "5m",
        "--set", "forward.enabled=true", "--set", "forward.copy.enabled=true", "--set", "cover.enabled=true",
        # the token install keeps the chart's 5-minute report; the checks of what the reporter says need the suite's
        "--set", f"reporter.interval={INTERVAL}",
    )  # fmt: skip
    wait_operator_ready()
    rollout("deployment/impact-ai-forward", NAMESPACE)
    rollout("deployment/impact-ai-cover", NAMESPACE)
    world.deploy_workloads()
    for name in ("own-otel", "legacy-tracer"):
        settle("deployment", name, "shop")
    world.mock.set_cover([], copy=[])
    yield world
    world.mock.set_cover([], copy=[])


def pod_of(name: str) -> dict:
    return running_pod("shop", f"app={name}")


def marks(capsys) -> str:
    """What a failing check shows, written to the job's log at once (a job cut off at its time limit prints no
    summary): each switched workload's running pod, its impact.ai annotations and labels, and the names of the rest."""
    out = {}
    for name in ("own-otel", "legacy-tracer"):
        meta = pod_of(name)["metadata"]
        annotations, labels = meta.get("annotations") or {}, meta.get("labels") or {}
        out[name] = {
            "pod": meta.get("name"),
            "impact.ai": {k: v for k, v in {**annotations, **labels}.items() if "impact.ai" in k},
            "other annotations": sorted(k for k in annotations if "impact.ai" not in k),
            "other labels": sorted(k for k in labels if "impact.ai" not in k),
        }
    text = json.dumps(out, sort_keys=True)
    with capsys.disabled():
        print(f"\nCOPY-MARKS {text}", flush=True)
    return text


def shop_workloads(snapshot: dict) -> set[str]:
    return {w["name"] for w in snapshot["workloads"] if w["namespace"] == "shop"}


def test_the_reporter_says_the_kit_copies_and_reports_exporter_settings_by_source(copying):
    # The reporter can send a snapshot with its capabilities before it has seen the workloads the fixture deploys
    # after the upgrade, so the check waits for one that lists both tracers.
    def reported() -> list[dict]:
        found = [s for s in copying.mock.inventories() if s["reporter"].get("capabilities")]
        return [s for s in found if {"own-otel", "legacy-tracer"} <= shop_workloads(s)][-1:]

    def missing() -> str:
        found = [s for s in copying.mock.inventories() if s["reporter"].get("capabilities")]
        listed = sorted(shop_workloads(found[-1])) if found else None
        return f"a snapshot with the kit's capabilities that lists own-otel and legacy-tracer; the last lists {listed}"

    snapshot = wait_until(reported, timeout=120, message=missing)[0]
    assert {"copy", "relay"} <= set(snapshot["reporter"]["capabilities"]["modes"])
    assert "impact.cover.v2" in snapshot["reporter"]["capabilities"]["coverSchemas"]
    workloads = {w["name"]: w for w in snapshot["workloads"] if w["namespace"] == "shop"}
    assert {"variable": "OTEL_EXPORTER_OTLP_ENDPOINT", "source": "literal"} in workloads["own-otel"]["containers"][0][
        "exporters"
    ]
    assert {"variable": "DD_TRACE_AGENT_URL", "source": "literal"} in workloads["legacy-tracer"]["containers"][0][
        "exporters"
    ]
    assert "theirs.impact-mock" not in json.dumps(snapshot), "names only: never the address"


def test_the_list_restarts_nothing_and_the_next_rollout_points_the_exporter_at_the_gateway(copying):
    before = {n: pod_of(n)["metadata"]["uid"] for n in ("own-otel", "legacy-tracer")}
    mark = copying.mock.last_seq()
    copying.mock.set_cover([], copy=[OWN_OTEL, LEGACY])
    wait_for_list(copying, mark)
    assert {n: pod_of(n)["metadata"]["uid"] for n in before} == before
    for name in before:
        restart("deployment", name, "shop")
        settle("deployment", name, "shop")
    otel, datadog = env_of(pod_of("own-otel")), env_of(pod_of("legacy-tracer"))
    assert otel["OTEL_EXPORTER_OTLP_ENDPOINT"].startswith(GATEWAY + ":84")
    assert datadog["DD_TRACE_AGENT_URL"].startswith(GATEWAY + ":84")
    assert otel["OTEL_EXPORTER_OTLP_ENDPOINT"] != datadog["DD_TRACE_AGENT_URL"]
    for name in ("own-otel", "legacy-tracer"):
        pod = pod_of(name)
        assert pod["metadata"]["labels"]["impact.ai/copy-switched"] == "true"
        assert pod["metadata"]["annotations"]["impact.ai/copy"].startswith("c-")
    # the workload object is untouched: nothing for a GitOps tool to fight
    template = get("-n", "shop", "deployment", "own-otel")["spec"]["template"]["spec"]["containers"][0]["env"]
    assert {"name": "OTEL_EXPORTER_OTLP_ENDPOINT", "value": "http://theirs.impact-mock.svc:8080"} in template


def test_the_customers_backend_keeps_receiving_and_a_copy_arrives_at_impact_ai(copying):
    mark_theirs, mark_impact = copying.theirs.last_seq(), copying.mock.last_seq()
    call_app("shop", "own-otel", "openai")
    call_app("shop", "legacy-tracer", "openai")
    wait_until(
        lambda: [s for s in copying.theirs.spans(since=mark_theirs) if s["name"].startswith("POST /chat/openai")],
        timeout=120,
        message="the workload's spans at its own collector, through the gateway",
    )
    wait_until(
        lambda: [r for r in copying.theirs.requests(since=mark_theirs) if r["path"].startswith("/v0.")],
        timeout=120,
        message="the workload's traces at its own Datadog agent, through the gateway",
    )
    copies = wait_until(
        lambda: [
            s
            for s in copying.mock.spans(since=mark_impact)
            if s["resource"].get("impact.source.route") in ("copy", "relay")
        ],
        timeout=120,
        message="a copy at impact.ai",
    )
    assert {s["resource"]["impact.source.route"] for s in copies} <= {"copy", "relay"}
    assert {s["resource"]["impact.source.id"] for s in copies} & {"otlp", "datadog"}


def test_the_original_targets_are_in_the_one_secret_and_nowhere_else(copying):
    found = routes()
    assert {r["target"] for r in found} >= {"http://theirs.impact-mock.svc:8080"}
    assert {r["protocol"] for r in found} >= {"otlp-http", "relay"}
    for name in ("impact-ai-forward", "impact-ai-cover"):
        logs = kubectl("-n", NAMESPACE, "logs", f"deploy/{name}", "--tail=-1").stdout
        assert "theirs.impact-mock" not in logs.replace('theirs.impact-mock.svc:8080"', ""), (
            name
        )  # a host alone may be named
    for item in get("-n", NAMESPACE, "configmaps")["items"]:
        assert "theirs.impact-mock" not in json.dumps(item)


def test_the_reporter_reports_the_pods_that_point_at_the_gateway(copying, capsys):
    def latest() -> dict:
        # the newest snapshot of the reporter that runs the copy path, as the first check of this module reads it
        snapshots = [s for s in copying.mock.inventories() if s["reporter"].get("capabilities")]
        return snapshots[-1] if snapshots else {"workloads": []}

    def counts() -> dict:
        shop = [w for w in latest()["workloads"] if w["namespace"] == "shop"]
        return {w["name"]: (w.get("copy") or {}).get("podsToGateway") for w in shop}

    def explain() -> str:
        every = copying.mock.inventories()
        kinds = ["copy" if s["reporter"].get("capabilities") else "other" for s in every[-4:]]
        shop = {w["name"]: w.get("copy") for w in latest()["workloads"] if w["namespace"] == "shop"}
        text = f"{len(every)} snapshots, the last {kinds}; the newest copy snapshot's shop {shop}; pods {marks(capsys)}"
        with capsys.disabled():
            print(f"\nCOPY-REPORT {text}", flush=True)
        return f"podsToGateway of the switched workloads: {text}"

    wait_until(
        lambda: counts().get("own-otel") == 1 and counts().get("legacy-tracer") == 1, timeout=90, message=explain
    )


def test_the_cover_pods_only_permission_is_the_one_secret(copying):
    me = "system:serviceaccount:impact-ai:impact-ai-cover"
    allowed = lambda *a: kubectl("auth", "can-i", *a, "--as", me, "-n", NAMESPACE, check=False).stdout.strip()  # noqa: E731
    assert allowed("get", f"secret/{ROUTES}") == "yes" and allowed("patch", f"secret/{ROUTES}") == "yes"
    assert allowed("get", "secret/impact-ai-install-key") == "no"
    assert allowed("list", "secrets") == "no" and allowed("create", "secrets") == "no"
    assert allowed("get", "pods", "-n", "shop") == "no"


def test_the_uninstall_script_names_a_pod_still_switched_and_stops(copying, capsys):
    from kube import run

    result = run(["sh", "scripts/uninstall-cluster-kit.sh"], check=False)
    stopped = result.returncode != 0 and "Stop copying" in result.stderr and "shop/" in result.stderr
    assert stopped, f"exit {result.returncode}; stderr {result.stderr[-600:]!r}; pods {marks(capsys)}"
    assert exists("-n", NAMESPACE, "deployment", "impact-ai-forward"), "nothing was removed"


def test_stop_copying_gives_the_next_pod_its_own_target_and_the_gateway_still_serves_the_old_pod(copying):
    old = {n: pod_of(n)["metadata"]["name"] for n in ("own-otel", "legacy-tracer")}
    mark = copying.mock.last_seq()
    copying.mock.set_cover([], copy=[])
    wait_for_list(copying, mark)
    mark_theirs = copying.theirs.last_seq()
    call_app("shop", "own-otel", "openai", pod=old["own-otel"])  # still points at the gateway
    wait_until(
        lambda: copying.theirs.requests(since=mark_theirs), timeout=120, message="the old pod's export, still served"
    )
    for name in old:
        restart("deployment", name, "shop")
        settle("deployment", name, "shop")
    assert env_of(pod_of("own-otel"))["OTEL_EXPORTER_OTLP_ENDPOINT"] == "http://theirs.impact-mock.svc:8080"
    assert env_of(pod_of("legacy-tracer"))["DD_TRACE_AGENT_URL"] == "http://theirs.impact-mock.svc:8080"
    assert "impact.ai/copy-switched" not in pod_of("own-otel")["metadata"]["labels"]

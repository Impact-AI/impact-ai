# SPDX-License-Identifier: Apache-2.0

"""Copy to impact.ai from Cover your AI: the chart gives the cover pod and the gateway the one Secret of
routes and nothing
more, and makes the routes' ports open on the gateway's Service.

An admin's Copy puts a workload on the cover list. At its next rollout the cover pod points the workload's
tracer address
at the gateway, and the gateway forwards to the original target first. The original target can hold a vendor's
token, so it
sits in one Secret of the kit's namespace: the cover pod may `get` and `patch` it, the gateway may `get` it,
and no role names
another Secret. Everything is off by default, and the cover pod keeps no Kubernetes permission unless Copy is on.
"""

from __future__ import annotations

import base64
import json

import pytest
from test_chart import find, helm, render
from test_chart_roles import grants, roles

SECRET = "impact-ai-forward-routes"  # noqa: S105 - the name of a Secret, not a password
COPY = ("forward.enabled=true", "forward.copy.enabled=true", "cover.enabled=true")


def copy(*extra: str) -> list:
    return render(*COPY, *extra)


def container(documents: list, name: str) -> dict:
    return find(documents, "Deployment", name)["spec"]["template"]["spec"]["containers"][0]


def test_copy_is_off_by_default_and_the_cover_pod_has_no_permission():
    documents = render("cover.enabled=true")
    assert not [
        d for d in documents if d["kind"] in ("Role", "RoleBinding") and d["metadata"]["name"] == "impact-ai-cover"
    ]
    spec = find(documents, "Deployment", "impact-ai-cover")["spec"]["template"]["spec"]
    assert spec["automountServiceAccountToken"] is False
    assert "--copy-gateway" not in " ".join(container(documents, "impact-ai-cover")["args"])
    assert "--copy" not in container(documents, "impact-ai-reporter")["args"]


def test_the_cover_pod_may_get_and_patch_the_one_secret_of_routes_and_nothing_else():
    documents = copy()
    role = find(documents, "Role", "impact-ai-cover")
    assert grants(role) == {("", "secrets", "get", (SECRET,)), ("", "secrets", "patch", (SECRET,))}
    binding = find(documents, "RoleBinding", "impact-ai-cover")
    assert binding["subjects"] == [{"kind": "ServiceAccount", "name": "impact-ai-cover", "namespace": "impact-ai"}]
    spec = find(documents, "Deployment", "impact-ai-cover")["spec"]["template"]["spec"]
    assert spec["automountServiceAccountToken"] is True
    assert find(documents, "ServiceAccount", "impact-ai-cover")["automountServiceAccountToken"] is True


def test_the_gateway_may_only_get_that_secret():
    documents = copy()
    assert grants(find(documents, "Role", "impact-ai-forward")) == {("", "secrets", "get", (SECRET,))}
    spec = find(documents, "Deployment", "impact-ai-forward")["spec"]["template"]["spec"]
    assert spec["serviceAccountName"] == "impact-ai-forward" and spec["automountServiceAccountToken"] is True


def test_no_role_of_copy_creates_lists_watches_or_updates_a_secret_or_names_another():
    for role in roles(copy()):
        for group, resource, verb, names in grants(role):
            if resource == "secrets" and role["metadata"]["name"] in ("impact-ai-cover", "impact-ai-forward"):
                assert verb in ("get", "patch") and names == (SECRET,), (role["metadata"]["name"], group, verb, names)


def test_the_secret_starts_without_routes_and_is_made_by_the_chart_so_no_role_creates_it():
    secret = find(copy(), "Secret", SECRET)
    assert json.loads(base64.b64decode(secret["data"]["routes.json"])) == {"routes": []}


def test_the_cover_pod_is_told_the_gateway_the_secret_and_the_ports():
    args = container(copy(), "impact-ai-cover")["args"]
    assert "--copy-gateway=http://impact-ai-forward.impact-ai.svc" in args
    assert f"--copy-routes-secret={SECRET}" in args
    assert "--namespace=impact-ai" in args
    assert "--copy-ports=8400-8431" in args


def test_the_gateway_reads_its_routes_from_the_secret_through_the_api_and_mounts_none():
    documents = copy()
    ct = container(documents, "impact-ai-forward")
    assert f"--routes-secret={SECRET}" in ct["args"] and "--namespace=impact-ai" in ct["args"]
    assert not [a for a in ct["args"] if a.startswith("--routes-file")]
    assert "volumeMounts" not in ct
    assert "volumes" not in find(documents, "Deployment", "impact-ai-forward")["spec"]["template"]["spec"]


def test_the_service_opens_the_pool_of_ports_and_the_ports_can_be_moved():
    ports = find(copy(), "Service", "impact-ai-forward")["spec"]["ports"]
    assert [p["port"] for p in ports] == list(range(8400, 8432))
    assert len({p["name"] for p in ports}) == 32 and all(len(p["name"]) <= 15 for p in ports)
    moved = find(copy("forward.copy.firstPort=9000", "forward.copy.ports=2"), "Service", "impact-ai-forward")
    assert [p["port"] for p in moved["spec"]["ports"]] == [9000, 9001]
    assert (
        "--copy-ports=9000-9001"
        in container(copy("forward.copy.firstPort=9000", "forward.copy.ports=2"), "impact-ai-cover")["args"]
    )


def test_the_reporter_says_the_kit_applies_copy():
    args = container(copy(), "impact-ai-reporter")["args"]
    assert "--copy" in args and "--copy-gateway-replicas=2" in args


@pytest.mark.parametrize(
    ("sets", "message"),
    [
        (("forward.enabled=true", "forward.copy.enabled=true", "cover.enabled=false"), "needs the cover pod"),
        (
            (
                *COPY,
                "forward.routes[0].name=a",
                "forward.routes[0].port=8126",
                "forward.routes[0].protocol=relay",
                "forward.routes[0].target=http://a:1",
            ),
            "makes the routes itself",
        ),
        ((*COPY, "forward.copy.firstPort=8000", "forward.copy.ports=100"), "health port"),
        ((*COPY, "forward.copy.firstPort=65500", "forward.copy.ports=100"), "1024 to 65535"),
        ((*COPY, "forward.replicas=2", "forward.copy.ports=0"), "/forward/copy/ports"),
    ],
)
def test_the_chart_refuses_a_copy_that_cannot_work(sets, message):
    from test_chart import CHART, CI_VALUES

    command = ["template", "impact-ai", str(CHART), "-n", "impact-ai", "-f", str(CI_VALUES)]
    for item in sets:
        command += ["--set", item]
    result = helm(*command, check=False)
    assert result.returncode != 0 and message in result.stderr, result.stderr

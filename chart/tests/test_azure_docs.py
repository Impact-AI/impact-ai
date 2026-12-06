# SPDX-License-Identifier: Apache-2.0

"""The Azure Container Apps example (docs/azure/containerapp.yaml) is in the shape of the Container Apps API and says
the same as the ECS manifest (ecs/pattern.json): the same collector image, the same package, the same start settings,
the key only in the collector's environment and only as a secret reference. It is not applied to Azure."""

from __future__ import annotations

import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
PATTERN = json.loads((ROOT / "ecs" / "pattern.json").read_text())
EXAMPLE = yaml.safe_load((ROOT / "docs" / "azure" / "containerapp.yaml").read_text())["properties"]
TEMPLATE = EXAMPLE["template"]


def env(container) -> dict:
    return {item["name"]: item for item in container["env"]}


def test_the_init_container_copies_the_package_into_an_empty_volume_the_application_mounts():
    (volume,) = TEMPLATE["volumes"]
    assert volume["storageType"] == "EmptyDir"
    (init,) = TEMPLATE["initContainers"]
    python = PATTERN["languages"]["python"]
    assert init["image"].startswith(python["image"] + ":")
    assert init["command"] == ["cp", "-r", python["copy"]["glibc"], PATTERN["mountPath"]]
    app = next(c for c in TEMPLATE["containers"] if c["name"] == "app")
    for container in (init, app):
        assert container["volumeMounts"] == [{"volumeName": volume["name"], "mountPath": PATTERN["mountPath"]}]


def test_the_application_starts_through_the_package_and_exports_to_the_collector_next_to_it():
    app = env(next(c for c in TEMPLATE["containers"] if c["name"] == "app"))
    mount = PATTERN["mountPath"]
    assert app["PYTHONPATH"]["value"] == PATTERN["languages"]["python"]["prepend"]["PYTHONPATH"].format(mount=mount)
    assert app["IMPACT_OTLP_ENDPOINT"]["value"] == PATTERN["export"]["endpoint"]
    assert not any("secretRef" in item or "KEY" in name for name, item in app.items())


def test_only_the_collector_holds_the_key_and_it_is_a_reference_to_a_secret_that_is_a_key_vault_reference():
    collector = next(c for c in TEMPLATE["containers"] if c["name"] == PATTERN["collector"]["name"])
    assert collector["image"] == PATTERN["collector"]["image"]
    assert collector["args"] == [f"--config=env:{PATTERN['collector']['configEnvironmentVariable']}"]
    holders = [c["name"] for c in TEMPLATE["containers"] if any("secretRef" in item for item in c["env"])]
    assert holders == [collector["name"]]
    reference = env(collector)[PATTERN["collector"]["keyEnvironmentVariable"]]["secretRef"]
    (secret,) = EXAMPLE["configuration"]["secrets"]
    assert secret["name"] == reference and "value" not in secret and secret["keyVaultUrl"].startswith("https://")


def test_the_page_names_the_example_and_what_was_not_run():
    page = (ROOT / "docs" / "azure.md").read_text()
    assert "azure/containerapp.yaml" in page and "Nothing\nran on Azure" in page

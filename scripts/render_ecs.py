#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""The change that covers an Amazon ECS service, in the tool a stack uses, from one manifest (ecs/pattern.json).

    scripts/render_ecs.py fragment --format json|terraform|cloudformation --language python|nodejs \\
        --app-container NAME --service NAME --family FAMILY --secret-arn ARN --ingest-endpoint URL --version X.Y.Z \\
        --region R --account-id ID --cluster-arn ARN [--launch-type FARGATE|EC2] [--libc glibc|musl] \\
        [--existing NAME=VALUE ...]
    scripts/render_ecs.py patch task-definition.json  (the same options)

`fragment` prints what a stack adds to its task definition: the volume, two containers, what the application container
gains and the one statement the task execution role needs. `patch` writes a task definition document (the input of
`aws ecs register-task-definition`) with the change made, for a document that is kept as it is.

Every output says the same, because every output is made from the same dictionary (`change`): the Terraform and
CloudFormation forms are that dictionary in their own spelling. Standard library only (the collector's configuration
is read as text).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PATTERN = json.loads((ROOT / "ecs" / "pattern.json").read_text())
SECRET_ARN = re.compile(
    r"^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$"
)
ARN = re.compile(r"^arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:[0-9]{12}:\S+$")
NAME = re.compile(r"^[A-Za-z0-9_-]{1,255}$")


def collector_config() -> str:
    """The kit's collector configuration without its comments: it travels in an environment variable."""
    text = (ROOT / PATTERN["collector"]["configFile"]).read_text()
    return "\n".join(line for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")) + "\n"


def merge(existing: dict[str, str], language: dict, mount: str) -> dict[str, str]:
    """The language's start setting, with the application's own value of it kept."""
    for key in ("prepend", "append"):
        if key in language:
            separator = language[key]["separator"]
            name = next(k for k in language[key] if k != "separator")
            ours = language[key][name].format(mount=mount)
            current = existing.get(name, "")
            if not current:
                return {name: ours}
            return {name: f"{ours}{separator}{current}" if key == "prepend" else f"{current}{separator}{ours}"}
    raise ValueError("a language names how it starts")


def change(args: argparse.Namespace) -> dict:
    """The change as one dictionary, in the spelling of the ECS API (camelCase), which the other forms translate."""
    for label, value, pattern in (
        ("--secret-arn", args.secret_arn, SECRET_ARN),
        ("--cluster-arn", args.cluster_arn, ARN),
        ("--app-container", args.app_container, NAME),
        ("--family", args.family, NAME),
        ("--service", args.service, NAME),
    ):
        if not pattern.match(value or ""):
            raise SystemExit(f"{label}: {value!r} is not what it should be")
    if not re.fullmatch(r"[0-9]{12}", args.account_id):
        raise SystemExit(f"--account-id: {args.account_id!r} is not an account ID")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]+)?", args.ingest_endpoint):
        raise SystemExit("--ingest-endpoint: want an https origin, such as https://ingest.example.com")
    language = PATTERN["languages"][args.language]
    source = language["copy"].get(args.libc)
    if source is None:
        raise SystemExit(f"--libc {args.libc}: the {args.language} image has no such payload")
    mount, volume = PATTERN["mountPath"], PATTERN["volume"]
    existing = dict(item.split("=", 1) for item in args.existing)
    init, collector = PATTERN["init"], PATTERN["collector"]
    image = f"{language['image']}:{args.version}"
    if args.digest:
        image += f"@{args.digest}"
    launch = args.launch_type.lower()
    placement = {
        "IMPACT_CLOUD_PROVIDER": "aws",
        "IMPACT_CLOUD_PLATFORM": "aws_ecs",
        "IMPACT_CLOUD_ACCOUNT_ID": args.account_id,
        "IMPACT_CLOUD_REGION": args.region,
        "IMPACT_AWS_ECS_CLUSTER_ARN": args.cluster_arn,
        "IMPACT_AWS_ECS_TASK_FAMILY": args.family,
        "IMPACT_AWS_ECS_LAUNCH_TYPE": launch,
    }
    environment = {
        PATTERN["export"]["environmentVariable"]: PATTERN["export"]["endpoint"],
        "OTEL_RESOURCE_ATTRIBUTES": f"service.name={args.service}",
        **merge(existing, language, mount),
    }
    if "OTEL_RESOURCE_ATTRIBUTES" in existing:  # the application's own resource attributes stay, ours is added
        environment["OTEL_RESOURCE_ATTRIBUTES"] = f"{existing['OTEL_RESOURCE_ATTRIBUTES']},service.name={args.service}"
    return {
        "volume": {"name": volume},
        "containers": [
            {
                "name": init["name"],
                "image": image,
                "essential": False,
                "user": init["user"],
                "command": ["cp", "-r", source, mount],
                "readonlyRootFilesystem": True,
                "linuxParameters": {"capabilities": {"drop": ["ALL"]}},
                "mountPoints": [{"sourceVolume": volume, "containerPath": mount, "readOnly": False}],
            },
            {
                "name": collector["name"],
                "image": collector["image"],
                "essential": False,
                "command": [f"--config=env:{collector['configEnvironmentVariable']}"],
                "cpu": collector["cpu"],
                "memoryReservation": collector["memoryReservation"],
                "readonlyRootFilesystem": True,
                "linuxParameters": {"capabilities": {"drop": ["ALL"]}},
                "environment": [
                    {"name": "IMPACT_INGEST_ENDPOINT", "value": args.ingest_endpoint},
                    {"name": "GOMEMLIMIT", "value": collector["goMemLimit"]},
                    *({"name": k, "value": v} for k, v in placement.items()),
                    {"name": collector["configEnvironmentVariable"], "value": collector_config()},
                ],
                "secrets": [
                    {
                        "name": collector["keyEnvironmentVariable"],
                        "valueFrom": f"{args.secret_arn}:{collector['secretField']}::",
                    }
                ],
            },
        ],
        "application": {
            "name": args.app_container,
            "mountPoints": [{"sourceVolume": volume, "containerPath": mount, "readOnly": True}],
            "dependsOn": [
                {"containerName": init["name"], "condition": "SUCCESS"},
                {"containerName": collector["name"], "condition": "START"},
            ],
            "environment": [{"name": k, "value": v} for k, v in environment.items()],
        },
        "executionRolePolicy": {
            "Effect": "Allow",
            "Action": "secretsmanager:GetSecretValue",
            "Resource": args.secret_arn,
        },
    }


# --- the forms ----------------------------------------------------------------------------------------------


def pascal(value):
    """CloudFormation's spelling of the ECS API's: the keys of the structures, never the names of variables."""
    if isinstance(value, dict):
        return {(k[:1].upper() + k[1:]): pascal(v) for k, v in value.items()}
    if isinstance(value, list):
        return [pascal(v) for v in value]
    return value


def yaml_scalar(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    return json.dumps(value)  # a JSON string is a YAML double-quoted string


def yaml(value, indent: int = 0) -> str:
    pad = "  " * indent
    if isinstance(value, dict):
        lines = []
        for key, item in value.items():
            if isinstance(item, dict | list) and item:
                lines.append(f"{pad}{key}:\n{yaml(item, indent + 1)}")
            else:
                lines.append(
                    f"{pad}{key}: {yaml_scalar(item) if not isinstance(item, dict | list) else json.dumps(item)}"
                )
        return "\n".join(lines)
    if isinstance(value, list):
        lines = []
        for item in value:
            if isinstance(item, dict | list):
                body = yaml(item, indent + 1)
                lines.append(f"{pad}- {body[len(pad) + 2 :]}")
            else:
                lines.append(f"{pad}- {yaml_scalar(item)}")
        return "\n".join(lines)
    return f"{pad}{yaml_scalar(value)}"


def as_json(spec: dict) -> str:
    return json.dumps(spec, indent=2) + "\n"


def as_cloudformation(spec: dict) -> str:
    document = {
        "Volumes": [pascal(spec["volume"])],
        "ContainerDefinitions (add these)": pascal(spec["containers"]),
        "ContainerDefinitions (add to the application's)": pascal(spec["application"]),
        "TaskExecutionRole policy statement": spec["executionRolePolicy"],
    }
    return "# Add to the AWS::ECS::TaskDefinition of the service.\n" + yaml(document) + "\n"


def as_terraform(spec: dict) -> str:
    containers = json.dumps(spec["containers"], indent=2)
    application = json.dumps(spec["application"], indent=2)
    return (
        "# Add to the aws_ecs_task_definition of the service: the volume, the two containers in container_definitions\n"
        "# (jsonencode), the application's additions in its own container definition, and the policy statement.\n"
        f'volume {{\n  name = "{spec["volume"]["name"]}"\n}}\n\n'
        f"locals {{\n  impact_ai_containers = jsonencode({containers.replace('${', '$${')})\n"
        f"  impact_ai_application = jsonencode({application.replace('${', '$${')})\n}}\n\n"
        f'data "aws_iam_policy_document" "impact_ai_key" {{\n  statement {{\n'
        '    actions   = ["secretsmanager:GetSecretValue"]\n'
        f'    resources = ["{spec["executionRolePolicy"]["Resource"]}"]\n  }}\n}}\n'
    )


def patch(document: dict, spec: dict) -> dict:
    """The task definition with the change made: the application container gains its additions."""
    definition = json.loads(json.dumps(document))
    names = [c["name"] for c in definition.get("containerDefinitions", [])]
    app = spec["application"]
    if app["name"] not in names:
        raise SystemExit(f"the task definition has no container named {app['name']!r}: {names}")
    if any(c["name"] == PATTERN["init"]["name"] for c in definition["containerDefinitions"]):
        raise SystemExit("the task definition already holds the change")
    for container in definition["containerDefinitions"]:
        if container["name"] == app["name"]:
            container["mountPoints"] = [*container.get("mountPoints", []), *app["mountPoints"]]
            container["dependsOn"] = [*container.get("dependsOn", []), *app["dependsOn"]]
            ours = {item["name"]: item for item in app["environment"]}
            kept = [e for e in container.get("environment", []) if e["name"] not in ours]
            container["environment"] = [*kept, *app["environment"]]
    definition["containerDefinitions"] += spec["containers"]
    definition["volumes"] = [*definition.get("volumes", []), spec["volume"]]
    return definition


def parser() -> argparse.ArgumentParser:
    top = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    top.add_argument("command", choices=["fragment", "patch"])
    top.add_argument("document", nargs="?", help="the task definition (patch)")
    top.add_argument("--format", choices=["json", "terraform", "cloudformation"], default="json")
    top.add_argument("--language", choices=sorted(PATTERN["languages"]), required=True)
    top.add_argument("--libc", choices=["glibc", "musl"], default="glibc")
    top.add_argument("--app-container", required=True)
    top.add_argument("--service", required=True, help="the service name spans carry")
    top.add_argument("--family", required=True, help="the task definition's family")
    top.add_argument("--secret-arn", required=True, help="the full ARN of the secret the install command made")
    top.add_argument("--ingest-endpoint", required=True)
    top.add_argument("--version", required=True, help="the kit's release, the tag of the language image")
    top.add_argument("--digest", help="the image's digest: pins what the tag names")
    top.add_argument("--region", required=True)
    top.add_argument("--account-id", required=True)
    top.add_argument("--cluster-arn", required=True)
    top.add_argument("--launch-type", choices=["FARGATE", "EC2"], default="FARGATE")
    top.add_argument("--existing", action="append", default=[], help="NAME=VALUE the application already sets")
    return top


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    spec = change(args)
    if args.command == "patch":
        if not args.document:
            raise SystemExit("patch: name the task definition document")
        sys.stdout.write(as_json(patch(json.loads(Path(args.document).read_text()), spec)))
        return 0
    sys.stdout.write(
        {"json": as_json, "terraform": as_terraform, "cloudformation": as_cloudformation}[args.format](spec)
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

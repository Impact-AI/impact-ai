#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0

"""Check the infrastructure code scripts/render_ecs.py writes with the validators of the tools it is written for.

    python3 scripts/validate_ecs_iac.py [--cfn-lint COMMAND] [--terraform PATH] [--allow-missing]

For each language, launch type and libc the kit covers it renders the change, and then:

  CloudFormation  the rendered text is read as YAML, put into a complete AWS::ECS::TaskDefinition (with the execution
  role and the statement the change adds to it) and linted with cfn-lint, whose rules are the resource schemas of AWS
  CloudFormation itself. Terraform       the whole fragment is parsed (terraform fmt reads it and fails on a syntax
  error, in a task definition that wraps its blocks), its `locals` run through `terraform validate` and `terraform
  plan`, and the two jsonencode values the plan computes must be the containers and the application's additions of the
  JSON form, so that the `$${` escapes and the quoting say what the other forms say. The aws provider is not installed
  (its registry is not reachable from every machine, and the provider is larger than a download here allows), so the
  resource and data blocks are checked for syntax and not against the provider's schema.

cfn-lint comes from `uv tool run --from cfn-lint cfn-lint` when none is on the PATH; terraform is the signed release of
HashiCorp (its SHA256SUMS and their signature are checked by whoever installs it). A missing tool fails the run, unless
--allow-missing says to skip it. Needs PyYAML (the kit's Python environment has it).
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SECRET = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"  # noqa: S105
CLUSTER = "arn:aws:ecs:eu-west-1:123456789012:cluster/main"
CASES = [
    {"language": "python", "launch": "FARGATE", "libc": "glibc"},
    {"language": "python", "launch": "FARGATE", "libc": "musl"},
    {"language": "python", "launch": "EC2", "libc": "glibc"},
    {"language": "nodejs", "launch": "FARGATE", "libc": "glibc"},
    {"language": "nodejs", "launch": "EC2", "libc": "glibc"},
]


def args_for(case: dict, fmt: str) -> list[str]:
    return [
        "fragment", "--format", fmt, "--language", case["language"], "--libc", case["libc"],
        "--launch-type", case["launch"], "--app-container", "ranker", "--service", "ranker", "--family", "ranker",
        "--secret-arn", SECRET, "--ingest-endpoint", "https://ingest.example.com", "--version", "0.4.0",
        "--region", "eu-west-1", "--account-id", "123456789012", "--cluster-arn", CLUSTER,
    ]  # fmt: skip


def render(case: dict, fmt: str) -> str:
    result = subprocess.run(  # noqa: S603 - the kit's own renderer
        [sys.executable, str(ROOT / "scripts" / "render_ecs.py"), *args_for(case, fmt)],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    return result.stdout


# --- CloudFormation ---------------------------------------------------------------------------------------------------


def cloudformation_template(rendered: str, case: dict) -> dict:
    """A complete template around the rendered fragment: the fragment's own keys, read as YAML, in the places its
    comment says they go."""
    import yaml

    fragment = yaml.safe_load(rendered)
    containers = fragment["ContainerDefinitions (add these)"]
    additions = fragment["ContainerDefinitions (add to the application's)"]
    application = {"Name": additions["Name"], "Image": "public.ecr.aws/docker/library/python:3.13", "Essential": True}
    for key, value in additions.items():
        if key != "Name":
            application[key] = value
    properties = {
        "Family": "ranker",
        "NetworkMode": "awsvpc",
        "RequiresCompatibilities": [case["launch"]],
        "ExecutionRoleArn": {"Fn::GetAtt": ["ExecutionRole", "Arn"]},
        "Volumes": fragment["Volumes"],
        "ContainerDefinitions": [*containers, application],
    }
    if case["launch"] == "FARGATE":
        properties.update(Cpu="512", Memory="1024")
    return {
        "AWSTemplateFormatVersion": "2010-09-09",
        "Resources": {
            "ExecutionRole": {
                "Type": "AWS::IAM::Role",
                "Properties": {
                    "AssumeRolePolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Principal": {"Service": "ecs-tasks.amazonaws.com"},
                                "Action": "sts:AssumeRole",
                            }
                        ],
                    },
                    "ManagedPolicyArns": ["arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"],
                    "Policies": [
                        {
                            "PolicyName": "impact-ai-key",
                            "PolicyDocument": {
                                "Version": "2012-10-17",
                                "Statement": [fragment["TaskExecutionRole policy statement"]],
                            },
                        }
                    ],
                },
            },
            "Task": {"Type": "AWS::ECS::TaskDefinition", "Properties": properties},
        },
    }


def cfn_lint_command(given: str | None) -> list[str] | None:
    if given:
        return given.split()
    if shutil.which("cfn-lint"):
        return ["cfn-lint"]
    if shutil.which("uv"):
        return ["uv", "tool", "run", "--from", "cfn-lint", "cfn-lint"]
    return None


def check_cloudformation(command: list[str], scratch: Path) -> list[str]:
    problems = []
    for case in CASES:
        name = f"{case['language']}-{case['launch'].lower()}-{case['libc']}"
        template = scratch / f"{name}.json"
        template.write_text(json.dumps(cloudformation_template(render(case, "cloudformation"), case), indent=2))
        result = subprocess.run(  # noqa: S603
            [*command, "--format", "parseable", "--", str(template)], capture_output=True, text=True, check=False
        )
        print(f"cfn-lint {name}: {'ok' if result.returncode == 0 else 'FAILED'}")
        if result.returncode != 0:
            problems.append(f"cfn-lint {name}:\n{result.stdout}{result.stderr}")
    return problems


# --- Terraform --------------------------------------------------------------------------------------------------------


def terraform_run(terraform: str, *args: str, cwd: Path, stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(  # noqa: S603
        [terraform, *args], cwd=cwd, input=stdin, capture_output=True, text=True, check=False,
        env={"PATH": "/usr/bin:/bin", "TF_IN_AUTOMATION": "1", "TF_INPUT": "0", "CHECKPOINT_DISABLE": "1"},
    )  # fmt: skip


def locals_block(rendered: str) -> str:
    match = re.search(r"^locals \{\n.*?^\}\n", rendered, re.MULTILINE | re.DOTALL)
    if not match:
        raise ValueError("the Terraform form has no locals block")
    return match.group(0)


def terraform_wrapper(rendered: str) -> str:
    """The fragment in the blocks it says it goes in: the volume inside the task definition."""
    volume = re.search(r"^volume \{\n.*?^\}\n", rendered, re.MULTILINE | re.DOTALL).group(0)
    rest = rendered[rendered.index("locals {") :]
    indented = "".join(f"  {line}" if line.strip() else line for line in volume.splitlines(keepends=True))
    return (
        rest
        + '\nresource "aws_ecs_task_definition" "ranker" {\n  family = "ranker"\n'
        + "  container_definitions = jsonencode(concat(\n    jsondecode(local.impact_ai_containers),\n"
        + '    [merge({ image = "public.ecr.aws/docker/library/python:3.13", essential = true }, '
        + "jsondecode(local.impact_ai_application))]\n  ))\n"
        + indented
        + "}\n"
    )


def check_terraform(terraform: str, scratch: Path) -> list[str]:
    problems = []
    for case in CASES:
        name = f"{case['language']}-{case['launch'].lower()}-{case['libc']}"
        rendered = render(case, "terraform")
        want = json.loads(render(case, "json"))
        directory = scratch / f"tf-{name}"
        directory.mkdir()
        # the whole fragment, and the blocks wrapped as the fragment's comment says: both parse
        for label, text in (("fragment", rendered), ("task definition", terraform_wrapper(rendered))):
            parsed = terraform_run(terraform, "fmt", "-", cwd=directory, stdin=text)
            if parsed.returncode != 0:
                problems.append(f"terraform fmt {name} ({label}): {parsed.stderr}")
        # the locals, computed: the same containers and additions as the JSON form
        (directory / "main.tf").write_text(
            locals_block(rendered)
            + 'output "containers" {\n  value = local.impact_ai_containers\n}\n'
            + 'output "application" {\n  value = local.impact_ai_application\n}\n'
        )
        steps = [("init", "-backend=false"), ("validate",), ("plan", "-out=plan.bin"), ("show", "-json", "plan.bin")]
        shown = None
        for step in steps:
            done = terraform_run(terraform, *step, cwd=directory)
            if done.returncode != 0:
                problems.append(f"terraform {step[0]} {name}: {done.stdout}{done.stderr}")
                break
            shown = done.stdout
        else:
            outputs = json.loads(shown)["planned_values"]["outputs"]
            got = {
                "containers": json.loads(outputs["containers"]["value"]),
                "application": json.loads(outputs["application"]["value"]),
            }
            if got != {"containers": want["containers"], "application": want["application"]}:
                problems.append(f"terraform {name}: the jsonencode values are not the JSON form's")
        print(f"terraform {name}: {'ok' if not [p for p in problems if name in p] else 'FAILED'}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cfn-lint", help="the command that runs cfn-lint (default: cfn-lint, else uv tool run)")
    parser.add_argument("--terraform", default=shutil.which("terraform"), help="the terraform binary")
    parser.add_argument("--allow-missing", action="store_true", help="skip a validator that is not installed")
    args = parser.parse_args(argv)
    problems: list[str] = []
    missing = []
    with tempfile.TemporaryDirectory() as scratch:
        lint = cfn_lint_command(args.cfn_lint)
        if lint:
            problems += check_cloudformation(lint, Path(scratch))
        else:
            missing.append("cfn-lint")
        if args.terraform:
            problems += check_terraform(args.terraform, Path(scratch))
        else:
            missing.append("terraform")
    for message in problems:
        print(message, file=sys.stderr)
    if missing:
        print(f"not installed: {', '.join(missing)}", file=sys.stderr)
    return 1 if problems or (missing and not args.allow_missing) else 0


if __name__ == "__main__":
    raise SystemExit(main())

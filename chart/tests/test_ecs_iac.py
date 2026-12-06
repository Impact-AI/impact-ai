# SPDX-License-Identifier: Apache-2.0

"""The infrastructure code scripts/render_ecs.py writes, held to the validators of the tools it is written for
(scripts/validate_ecs_iac.py): cfn-lint over a complete task definition made of the CloudFormation form, and
Terraform's own parser and planner over the Terraform form. Both run only where the tool is installed (cfn-lint, and
the signed release of
terraform, on the PATH); the checks of what the script builds around the fragments run everywhere."""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import validate_ecs_iac as validate  # noqa: E402

needs_cfn_lint = pytest.mark.skipif(shutil.which("cfn-lint") is None, reason="cfn-lint is not on the PATH")
needs_terraform = pytest.mark.skipif(shutil.which("terraform") is None, reason="terraform is not on the PATH")
CASE = {"language": "python", "launch": "FARGATE", "libc": "glibc"}


def test_the_template_around_the_cloudformation_fragment_holds_every_part_of_it():
    template = validate.cloudformation_template(validate.render(CASE, "cloudformation"), CASE)
    task = template["Resources"]["Task"]["Properties"]
    names = [c["Name"] for c in task["ContainerDefinitions"]]
    assert names == ["impact-ai-init", "impact-ai-collector", "ranker"]
    assert task["Volumes"] == [{"Name": "impact-ai"}]
    application = task["ContainerDefinitions"][-1]
    assert application["DependsOn"][0] == {"ContainerName": "impact-ai-init", "Condition": "SUCCESS"}
    assert {e["Name"] for e in application["Environment"]} == {
        "IMPACT_OTLP_ENDPOINT",
        "OTEL_RESOURCE_ATTRIBUTES",
        "PYTHONPATH",
    }
    statement = template["Resources"]["ExecutionRole"]["Properties"]["Policies"][0]["PolicyDocument"]["Statement"]
    assert statement == [{"Effect": "Allow", "Action": "secretsmanager:GetSecretValue", "Resource": validate.SECRET}]
    assert (
        "Cpu"
        not in validate.cloudformation_template(
            validate.render({**CASE, "launch": "EC2"}, "cloudformation"), {**CASE, "launch": "EC2"}
        )["Resources"]["Task"]["Properties"]
    )


def test_the_terraform_wrapper_puts_the_volume_inside_the_task_definition():
    text = validate.terraform_wrapper(validate.render(CASE, "terraform"))
    assert text.index("locals {") < text.index('resource "aws_ecs_task_definition"')
    assert '  volume {\n    name = "impact-ai"\n  }' in text
    assert 'data "aws_iam_policy_document" "impact_ai_key"' in text, "every block of the fragment is parsed"


@needs_cfn_lint
def test_cfn_lint_passes_every_cloudformation_form(tmp_path):
    assert validate.check_cloudformation(["cfn-lint"], tmp_path) == []


@needs_cfn_lint
def test_cfn_lint_does_read_the_template_it_is_given(tmp_path):
    template = validate.cloudformation_template(validate.render(CASE, "cloudformation"), CASE)
    template["Resources"]["Task"]["Properties"]["ContainerDefinitions"][0]["Esential"] = False  # a misspelt property
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(template))
    import subprocess

    result = subprocess.run(["cfn-lint", "--", str(path)], capture_output=True, text=True, check=False)  # noqa: S603, S607
    assert result.returncode != 0 and "Esential" in result.stdout


@needs_terraform
def test_terraform_parses_and_plans_every_terraform_form(tmp_path):
    assert validate.check_terraform(shutil.which("terraform"), tmp_path) == []


@needs_terraform
def test_terraform_does_read_the_locals_it_is_given(tmp_path):
    """An unescaped ${ in a string is an interpolation to Terraform: the form must write $${ for the collector's own."""
    terraform = shutil.which("terraform")
    broken = validate.locals_block(validate.render(CASE, "terraform")).replace("$${", "${")
    (tmp_path / "main.tf").write_text(broken)
    result = validate.terraform_run(terraform, "init", "-backend=false", cwd=tmp_path)
    assert result.returncode != 0 and "interpolation" in result.stderr

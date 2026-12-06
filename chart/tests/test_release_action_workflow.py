# SPDX-License-Identifier: Apache-2.0

"""The workflow release-action: a tag release-action/vX.Y.Z publishes the folder release-action/ as a GitHub release.

The workflow runs in the public repository only, on the tags of the release action, and publishes only a commit that was
reviewed and merged, whose manifest names the tag's version and that carries no kit tag. These tests read the workflow
file and the kit's own release workflow, which must never start on an action's tag.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github" / "workflows"
ACTION = yaml.safe_load((WORKFLOWS / "release-action.yml").read_text())
KIT = yaml.safe_load((WORKFLOWS / "release.yml").read_text())
PUBLIC_REPOSITORY = "Impact-AI/impact-ai"


def github_glob(pattern: str) -> re.Pattern[str]:
    """A tag filter of a workflow: `*` matches any characters but `/`."""
    return re.compile(
        "^" + "".join("[^/]*" if part == "*" else re.escape(part) for part in re.split(r"(\*)", pattern)) + "$"
    )


def starts(workflow: dict, tag: str) -> bool:
    return any(github_glob(pattern).match(tag) for pattern in workflow[True]["push"]["tags"])


def run_text(job: dict) -> str:
    return "\n".join(step.get("run", "") for step in job["steps"])


def test_the_action_tags_start_this_workflow_and_the_kits_tags_start_the_kits_never_both():
    assert ACTION[True] == {"push": {"tags": ["release-action/v*"]}}
    for tag in ("release-action/v1.1.0", "release-action/v10.2.3"):
        assert starts(ACTION, tag) and not starts(KIT, tag), tag
    for tag in ("v0.4.0", "v0.4.0-rc1"):
        assert starts(KIT, tag) and not starts(ACTION, tag), tag


def test_nothing_is_granted_to_the_workflow_as_a_whole_and_each_job_asks_for_what_it_needs():
    assert ACTION["permissions"] == {}
    assert ACTION["jobs"]["reviewed"]["permissions"] == {"contents": "read"}
    assert ACTION["jobs"]["publish"]["permissions"] == {
        "contents": "write",
        "id-token": "write",
        "attestations": "write",
    }
    assert ACTION["jobs"]["publish"]["needs"] == "reviewed"
    assert ACTION["concurrency"] == {"group": "release-action", "cancel-in-progress": False}


def test_it_runs_in_the_public_repository_only_by_its_new_name():
    assert ACTION["jobs"]["reviewed"]["if"] == f"github.repository == '{PUBLIC_REPOSITORY}'"


def test_it_publishes_only_a_merged_commit_whose_manifest_names_the_version_and_that_has_no_kit_tag():
    reviewed = ACTION["jobs"]["reviewed"]
    checkout = reviewed["steps"][0]
    assert re.fullmatch(r"actions/checkout@[0-9a-f]{40}", checkout["uses"].split(" ")[0])
    assert checkout["with"] == {"fetch-depth": 0, "persist-credentials": False}
    text = run_text(reviewed)
    assert 'git merge-base --is-ancestor "$GITHUB_SHA" "refs/remotes/origin/$DEFAULT_BRANCH"' in text
    assert "release-action/versions.json" in text and "m.latest !== version" in text
    assert "git tag --points-at \"$GITHUB_SHA\" | grep -Eq '^v[0-9]'" in text, "no kit tag on the commit"
    # the tag is read from the ref, never interpolated into the script
    assert "${{" not in text
    assert {"TAG": "${{ github.ref_name }}", "DEFAULT_BRANCH": "${{ github.event.repository.default_branch }}"} == {
        key: value for key, value in reviewed["steps"][1]["env"].items()
    }


def test_the_release_is_the_folder_at_the_tagged_commit_with_signed_provenance_and_no_other_release_marked_latest():
    publish = ACTION["jobs"]["publish"]
    text = run_text(publish)
    assert "git archive --format=tar.gz" in text and "HEAD release-action" in text
    attest = next(
        step for step in publish["steps"] if step.get("uses", "").startswith("actions/attest-build-provenance@")
    )
    assert attest["with"] == {"subject-path": "build/impact-ai-release-action-*.tar.gz"}
    assert "gh release create" in text and "--verify-tag" in text and "--latest=false" in text
    for step in publish["steps"]:
        if "uses" in step:
            assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", step["uses"].split(" ")[0]), step["uses"]


def test_the_readme_names_this_workflow_as_the_signer_of_a_release():
    readme = (ROOT / "release-action" / "README.md").read_text()
    assert f"--signer-workflow {PUBLIC_REPOSITORY}/.github/workflows/release-action.yml" in readme
    assert (WORKFLOWS / "release-action.yml").is_file()

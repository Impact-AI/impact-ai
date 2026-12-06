// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validatePin, validateRun } from "../scripts/check-run.js";

// The kept checks run in the customer's Development, through the action, before Production. Checks are the action's own:
// the saved checks run inside `scripts/release.ts` on the Development deployment, whose outcome decides whether any
// receipt exists.
const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
// The customer's workflows call the release action, whose steps (action.yml) are the ones that run.
const development = read("action.yml");
const production = read("action.yml");
const release = read("scripts/release.ts");
const at = (text: string, needle: string) => {
  const index = text.indexOf(needle);
  expect(index, `${needle} is in the file`).toBeGreaterThanOrEqual(0);
  return index;
};

describe("the checks run in Development before Production", () => {
  it("runs the kept checks in the Development workflow's own release step, and keeps their evidence even when they find something", () => {
    const command =
      'node "$ACTION_PATH/scripts/release.ts" --environment development --source-commit';
    const deploy = at(development, command);
    // A rerun that reconciles runs the same step, so the checks run in either mode of the release (the workflow's deploy step or its
    // reconcile step calls the action with that mode).
    const step = development.slice(development.lastIndexOf("- name:", deploy), deploy);
    expect(step).toContain("(inputs.mode == 'deploy' || inputs.mode == 'reconcile')");
    // The bundle Production may promote, and the confirmation, come only after the release step, in either mode, has passed.
    expect(deploy).toBeLessThan(at(development, "azure-${{ inputs.environment }}-bundle"));
    expect(deploy).toBeLessThan(at(development, "scripts/confirm-release.ts"));
    // Their report is written beside the receipt and retained whatever the outcome.
    expect(release).toContain('"checks-evidence.json"');
    const evidence = at(development, "out/checks-evidence.json");
    expect(development.slice(development.lastIndexOf("- name:", evidence), evidence)).toContain(
      "if: always()",
    );
  });

  it("stops the Development release before any receipt when a check finds something or cannot be examined", () => {
    const checks = at(release, "runSavedChecks(");
    const recorded = at(release, "await options.recordChecks?.(checkReport)");
    const refused = at(release, '"release_check_finding"');
    expect(checks).toBeLessThan(recorded);
    expect(recorded).toBeLessThan(refused);
    expect(refused).toBeLessThan(at(release, 'format: "impact-azure-release/v1",'));
  });

  it("lets Production run only from a successful Development run's bundle", () => {
    expect(production).toContain("azure-development-bundle");
    const pin = validatePin({
      format: "impact-agent-production/v1",
      action: "promote",
      sourceRunId: 41,
      bundleDigest: "a".repeat(64),
      sourceDigest: "b".repeat(64),
      releaseId: `rel_${"1".repeat(24)}`,
      agentName: `impact-${"1".repeat(32)}`,
      agentVersion: "7",
    });
    const run = {
      id: 41,
      conclusion: "success",
      status: "completed",
      path: ".github/workflows/azure-development.yml",
      head_branch: "development",
      event: "push",
      repository: { full_name: "customer/agents" },
      head_repository: { full_name: "customer/agents" },
    };
    expect(validateRun(pin, run, "customer/agents")).toBe(run);
    // A Development run whose checks failed ends in failure; one that never ran is some other workflow: neither promotes.
    expect(() => validateRun(pin, { ...run, conclusion: "failure" }, "customer/agents")).toThrow(
      "release_run_origin",
    );
    expect(() =>
      validateRun(
        pin,
        { ...run, path: ".github/workflows/azure-production.yml" },
        "customer/agents",
      ),
    ).toThrow("release_run_origin");
  });
});

// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { environmentSetup, SetupFailure, setupLines } from "../scripts/setup-environment.js";

// The Azure ids, the private release-inputs container and impact.ai's trace endpoint come from the release marker
// (agent/release.json, `azure.<environment>`), which impact.ai's pull request wrote. The action's first step reads them for the
// job's environment, and `azure/login` takes them from that step. A GitHub variable, where set, overrides the marker, and an older
// marker without the fields keeps working through the variables.
const TENANT = "02f5ea3a-0000-4000-8000-0000000000aa";
const ids = (letter: string, store: string) => ({
  tenantId: TENANT,
  subscriptionId: "0b1d6a52-9c47-4a3e-8f21-5d7e2c9a4b33",
  clientId: `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`,
  inputsContainerUrl: `https://${store}.blob.core.windows.net/release-inputs`,
  tracesEndpoint: "https://ingest.example.test/v1/traces",
});
const azure = {
  development: ids("a", "agentdev1234567"),
  production: ids("b", "agentprod123456"),
};
const marker = () =>
  JSON.stringify({ releaseId: `rel_${"1".repeat(24)}`, sourceDigest: "a".repeat(64), azure });
const actionYml = () =>
  readFileSync(fileURLToPath(new URL("../action.yml", import.meta.url)), "utf8");

describe("the marker carries the ids, so the workflow needs no variable", () => {
  it("reads them for the job's environment, with a GitHub variable as the override", () => {
    const dev = environmentSetup(marker(), "development", {});
    expect(dev).toMatchObject({
      clientId: azure.development.clientId,
      tenantId: TENANT,
      subscriptionId: azure.development.subscriptionId,
      replayContainerUrl: "https://agentdev1234567.blob.core.windows.net/release-inputs",
      otlpTracesEndpoint: "https://ingest.example.test/v1/traces",
    });
    expect(environmentSetup(marker(), "production", {}).clientId).toBe(azure.production.clientId);
    const override = environmentSetup(marker(), "development", {
      AZURE_CLIENT_ID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      IMPACT_ENDPOINT: "https://elsewhere.example.test/v1/traces",
    });
    expect(override.clientId).toBe("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    expect(override.otlpTracesEndpoint).toBe("https://elsewhere.example.test/v1/traces");
    expect(override.tenantId).toBe(TENANT);
    expect(setupLines(override).join("\n")).toMatch(/client-id: from the GitHub variable/u);
    // The endpoint's earlier name still overrides the marker until the kit's 1.0.0; the new name wins over it.
    const earlier = { IMPACT_OTLP_TRACES_ENDPOINT: "https://earlier.example.test/v1/traces" };
    expect(environmentSetup(marker(), "development", earlier).otlpTracesEndpoint).toBe(
      "https://earlier.example.test/v1/traces",
    );
    expect(
      environmentSetup(marker(), "development", {
        ...earlier,
        IMPACT_ENDPOINT: "https://elsewhere.example.test/v1/traces",
      }).otlpTracesEndpoint,
    ).toBe("https://elsewhere.example.test/v1/traces");
  });

  it("keeps an older marker working through the variables, and refuses a value that is not what it should be", () => {
    const old = JSON.stringify({
      releaseId: `rel_${"1".repeat(24)}`,
      sourceDigest: "a".repeat(64),
    });
    const viaVariables = environmentSetup(old, "development", {
      AZURE_CLIENT_ID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      AZURE_TENANT_ID: TENANT,
      AZURE_SUBSCRIPTION_ID: "0b1d6a52-9c47-4a3e-8f21-5d7e2c9a4b33",
      IMPACT_REPLAY_CONTAINER_URL: "https://store1234.blob.core.windows.net/release-inputs",
      IMPACT_ENDPOINT: "https://ingest.example.test/v1/traces",
    });
    expect(viaVariables.clientId).toBe("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    expect(environmentSetup(undefined, "production", {}).clientId).toBe("");
    expect(setupLines(environmentSetup(old, "development", {})).join("\n")).toMatch(
      /client-id: not set/u,
    );
    expect(() => environmentSetup(old, "development", { AZURE_CLIENT_ID: "not-a-guid" })).toThrow(
      SetupFailure,
    );
    expect(() =>
      environmentSetup(old, "development", {
        IMPACT_REPLAY_CONTAINER_URL: "https://evil.example.test/x",
      }),
    ).toThrow(/replay-container-url_invalid/u);
  });

  it("runs as the job's first step: outputs for azure/login, the two the scripts read exported, nothing secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-environment-"));
    const root = mkdtempSync(join(tmpdir(), "setup-environment-root-"));
    mkdirSync(join(root, "agent"));
    writeFileSync(join(root, "agent/release.json"), marker());
    const output = join(dir, "output");
    const env = join(dir, "env");
    writeFileSync(output, "");
    writeFileSync(env, "");
    const script = fileURLToPath(
      new URL("../scripts/setup-environment.ts", import.meta.url),
    );
    const run = spawnSync(
      process.execPath,
      [script, "--environment", "production", "--definition-root", root],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: output, GITHUB_ENV: env },
      },
    );
    expect(run.status).toBe(0);
    expect(readFileSync(output, "utf8")).toContain(`client-id=${azure.production.clientId}\n`);
    expect(readFileSync(output, "utf8")).toContain(`tenant-id=${TENANT}\n`);
    expect(readFileSync(env, "utf8")).toContain(
      "IMPACT_REPLAY_CONTAINER_URL=https://agentprod123456.blob.core.windows.net/release-inputs\n",
    );
    expect(readFileSync(env, "utf8")).toContain(
      "IMPACT_ENDPOINT=https://ingest.example.test/v1/traces\n",
    );
    expect(run.stdout).not.toMatch(/password|secret|token/iu);
  });

  it("is the first step of prepare, each environment reading its own definition root, and the variables are read nowhere in the action", () => {
    const action = actionYml();
    for (const [environment, root] of [
      ["development", "."],
      ["production", "bundle"],
    ] as const)
      expect(action).toContain(
        `node "$ACTION_PATH/scripts/setup-environment.ts" --environment ${environment} --definition-root ${root}`,
      );
    // The action hands the step's outputs to the workflow, whichever environment ran (an application's from its own step: the
    // agent's two run only for kind agent).
    for (const output of ["client-id", "tenant-id", "subscription-id"])
      expect(action).toContain(
        `value: \${{ steps.setup-development.outputs.${output} || steps.setup-production.outputs.${output} || steps.application.outputs.${output} }}`,
      );
    // The variables belong to the caller's job env, which the scripts read as overrides; the action never reads `vars`.
    expect(action).not.toMatch(/vars\./u);
  });

  it("loads the scripts the workflows run with Node's own type stripping, as the job does", () => {
    // A script that Node cannot load (a parameter property, an import of a `.js` that is a `.ts`) stops the job at its first step.
    for (const name of ["setup-environment", "fetch-inputs", "release"]) {
      const script = fileURLToPath(
        new URL(`../scripts/${name}.ts`, import.meta.url),
      );
      const run = spawnSync(process.execPath, [script], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
        cwd: mkdtempSync(join(tmpdir(), "load-")),
      });
      expect(run.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|UNSUPPORTED_TYPESCRIPT|SyntaxError/u);
    }
  });
});

// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { finish, finishAttempt, prepare, resourceAttributes, RUNTIME, releaseIdOf, runContext } from "../scripts/application.ts";

// impact.ai reads a release by its provider and its runtime kind, and refuses a receipt or a span of a runtime it has not
// registered rather than reading it as Azure's. This action registers one runtime, an application on Azure Container Apps,
// and writes nothing that names another: its stamp carries that runtime's `cloud.provider` and `cloud.platform`, and an attempt
// of any other pair is not this run's. (The registry of the service is checked by the service's own tests.)
const REPOSITORY = "customer/support-agent";
const SHA = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const IDS = {
  AZURE_CLIENT_ID: "11111111-1111-4111-8111-111111111111",
  AZURE_TENANT_ID: "22222222-2222-4222-8222-222222222222",
  AZURE_SUBSCRIPTION_ID: "33333333-3333-4333-8333-333333333333",
};
const run = (overrides: Record<string, string> = {}) => ({
  GITHUB_REPOSITORY: REPOSITORY,
  GITHUB_SHA: SHA,
  GITHUB_RUN_ID: "88001",
  GITHUB_RUN_NUMBER: "7",
  GITHUB_RUN_ATTEMPT: "1",
  GH_TOKEN: "job-token",
  ...IDS,
  ...overrides,
});
/** GitHub as the job's token reaches it, writing down every request; it opens and completes check runs. */
const github = () => {
  const calls: { method: string; path: string }[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ method: init.method ?? "GET", path });
    const written = { id: 5000, app: { slug: "github-actions" }, head_sha: SHA };
    return new Response(JSON.stringify({ ...written, ...(init.body ? JSON.parse(String(init.body)) : {}) }), {
      status: init.method === "POST" ? 201 : 200,
    });
  };
  return { calls, fetcher };
};
const prepared = async () => {
  const gh = github();
  const done = await prepare("development", run(), async () => "", gh.fetcher);
  return { done, env: run(done.exported as Record<string, string>) };
};

describe("the one runtime this action registers", () => {
  it("is Azure Container Apps for an application: a pair of provider and runtime, and the platform its spans name", () => {
    expect(RUNTIME).toEqual({ provider: "azure", runtime: "container-apps", cloudPlatform: "azure_container_apps" });
    expect(Object.isFrozen(RUNTIME)).toBe(true);
  });

  it("stamps both services' spans with that runtime and no other, whatever the job's environment says", async () => {
    const attempt = { version: 7, releaseId: releaseIdOf(REPOSITORY, SHA), environment: "development" as const };
    const stamp = Object.fromEntries(resourceAttributes(attempt).split(",").map((pair) => pair.split("=")));
    expect(stamp["cloud.provider"]).toBe("azure");
    expect(stamp["cloud.platform"]).toBe("azure_container_apps");
    // nothing the job sets chooses another provider or platform
    const gh = github();
    const done = await prepare(
      "development",
      run({ CLOUD_PROVIDER: "aws", CLOUD_PLATFORM: "aws_lambda", OTEL_RESOURCE_ATTRIBUTES: "cloud.provider=aws" }),
      async () => "",
      gh.fetcher,
    );
    expect(done.outputs["resource-attributes"]).toBe(resourceAttributes(done.attempt));
    expect(done.outputs["resource-attributes"]).not.toMatch(/aws|lambda/u);
    expect(JSON.parse(done.exported.IMPACT_APPLICATION_ATTEMPT!)).toMatchObject({ provider: "azure", runtime: "container-apps" });
  });
});

describe("an attempt of a runtime that is not registered is refused, never read as Azure Container Apps", () => {
  const PAIRS = [
    ["azure", "container-apps", true],
    ["azure", "foundry-agent", false], // an agent's runtime: another kind of release
    ["azure", "functions", false],
    ["azure", "agentcore", false], // Azure's provider with AWS's runtime is not a runtime
    ["aws", "container-apps", false], // and the other way round
    ["aws", "agentcore", false],
    ["aws", "lambda", false],
    ["gcp", "cloud-run", false],
    ["", "", false],
    ["unset", "unset", false],
  ] as const;

  it.each(PAIRS)("%s/%s: the kept attempt is %s as this run's", async (provider, runtime, registered) => {
    const { env } = await prepared();
    const kept = JSON.parse(env.IMPACT_APPLICATION_ATTEMPT!);
    const other = { ...env, IMPACT_APPLICATION_ATTEMPT: JSON.stringify({ ...kept, provider, runtime }) };
    const context = runContext(other);
    if (registered) {
      expect(finishAttempt("development", other, context)).toMatchObject({ provider, runtime });
    } else {
      // an empty provider is not a valid attempt at all; every other pair is a well-formed attempt of a runtime not registered
      expect(() => finishAttempt("development", other, context)).toThrowError(
        expect.objectContaining({ reason: provider === "" ? "attempt_invalid" : "attempt_not_this_run" }),
      );
    }
  });

  it("makes no request to GitHub for such an attempt: no check is completed, nothing is confirmed", async () => {
    const { env } = await prepared();
    const kept = JSON.parse(env.IMPACT_APPLICATION_ATTEMPT!);
    for (const [provider, runtime] of [["aws", "lambda"], ["azure", "foundry-agent"]] as const) {
      const gh = github();
      await expect(
        finish(
          "development",
          { ...env, IMPACT_APPLICATION_ATTEMPT: JSON.stringify({ ...kept, provider, runtime }) },
          async () => "{}",
          gh.fetcher,
        ),
      ).rejects.toMatchObject({ reason: "attempt_not_this_run" });
      expect(gh.calls).toEqual([]);
    }
  });

  it("writes the registered pair into every confirmation it makes", async () => {
    const { env } = await prepared();
    let summary = "";
    const fetcher = async (_url: string, init: RequestInit) => {
      if (init.body) summary = (JSON.parse(String(init.body)) as { output: { summary: string } }).output.summary;
      return new Response(JSON.stringify({ id: 5000, app: { slug: "github-actions" }, head_sha: SHA }), { status: 200 });
    };
    const receipt = {
      format: "impact-application-receipt/v1",
      services: ["backend", "frontend"].map((name) => ({
        name,
        image: `registry.example.test/sample/${name}:v7-1a2b3c4`,
        revision: `app-${name}--v7`,
      })),
      tests: [],
    };
    const done = await finish("development", env, async () => JSON.stringify(receipt), fetcher);
    expect(done.conclusion).toBe("success");
    const confirmation = JSON.parse(/```json\n([\s\S]+)\n```/u.exec(summary)![1]!);
    expect(confirmation).toMatchObject({ provider: RUNTIME.provider, runtime: RUNTIME.runtime });
  });
});

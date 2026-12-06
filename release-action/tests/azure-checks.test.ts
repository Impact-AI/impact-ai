// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  checksDigest,
  type PrivateBundle,
  runSavedChecks,
} from "../scripts/checks.js";
import {
  publishConfirmation,
  releaseConfirmation,
} from "../scripts/confirm-release.js";
import { phaseRecord, reconcileOnly } from "../scripts/phase.js";
import {
  loadPrivateBundle,
  type ProviderCall,
  prepareRelease,
  runRelease,
} from "../scripts/release.js";
import {
  publishPrivateBundle,
  uploadKnowledge,
  validateKnowledge,
} from "../scripts/upload-knowledge.js";

const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const sourceDigest = "a".repeat(64);
const releaseId = `rel_${"1".repeat(24)}`;
const project = (env: string) =>
  `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${env}/providers/Microsoft.CognitiveServices/accounts/fixture-${env}/projects/${env}`;
const sample = {
  id: "return-in-window",
  title: "Return",
  message: "I'd like to return my boots.",
  record: { order: "4471", returnable: true },
  judge: "consent_first" as const,
};
function input() {
  const bundle: PrivateBundle = {
    format: "impact-agent-knowledge/v1",
    releaseId,
    sourceDigest,
    documents: [],
    checks: [
      {
        id: "sample:return-in-window",
        title: sample.title,
        message: sample.message,
        judges: ["consent_first"],
        sample,
      },
    ],
  };
  const digest = checksDigest(bundle.checks);
  const binding = (env: string) => ({
    projectId: project(env),
    endpoint: `https://fixture-${env}.services.ai.azure.com/api/projects/${env}`,
    model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
    vectorStores: [],
    toolConnections: { Orders: `${project(env)}/connections/orders` },
  });
  const files = {
    "agent/agent.json": JSON.stringify({
      format: "impact-agent/v1",
      source: { digest: sourceDigest, agentId: "agt_fixture", draftNumber: 1 },
      name: "Orders",
      instructions: "instructions.md",
      rules: "rules.json",
      tools: [
        {
          kind: "mcp",
          name: "Orders",
          url: "https://orders.example.test/mcp",
          operations: [
            { name: "get_order", summary: "Read order", effect: "reads", approvals: [] },
            {
              name: "refund_order",
              summary: "Refund order",
              effect: "moves_money",
              approvals: [{ kind: "every_call" }],
            },
          ],
        },
      ],
      target: {
        provider: "azure",
        development: binding("development"),
        production: binding("production"),
      },
      limits: { tokens: 6000, secondsPerTurn: 30 },
      modelUpgrade: "disabled",
      knowledge: { required: false },
      checks: { required: true, digest, count: 1 },
    }),
    "agent/instructions.md": "Ask before acting.",
    "agent/rules.json": JSON.stringify([
      { rule: "Ask before acting", check: "Action after consent" },
    ]),
    "agent/release.json": JSON.stringify({ releaseId, sourceDigest }),
    "agent/checks.json": JSON.stringify({
      format: "impact-agent-checks/v1",
      sourceDigest,
      digest,
      count: 1,
      ids: [bundle.checks[0].id],
    }),
  };
  const knowledge = {
    format: "impact-agent-knowledge-receipt/v1",
    state: "completed",
    releaseId,
    sourceDigest,
    environment: "development",
    projectId: project("development"),
    vectorStoreId: null,
    documentsDigest: sha("[]"),
    documentCount: 0,
    replay: {
      blobUrl: `https://fixturestore.blob.core.windows.net/release-inputs/${releaseId}.json?versionid=2026-11-11T00%3A00%3A00Z`,
      sha256: sha(JSON.stringify(bundle)),
      checksDigest: digest,
      checkCount: 1,
    },
  };
  return { bundle, files, knowledge, plan: prepareRelease(files, "development", knowledge) };
}
const response = (output: unknown[]) => ({
  id: "resp_fixture",
  status: "completed",
  usage: { output_tokens: 20 },
  output,
});
const message = (text: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
describe("executable isolated saved checks", () => {
  it("publishes only exact content-free passed release evidence on the workflow commit", async () => {
    const { plan, bundle } = input();
    const checks = await runSavedChecks(plan, "7", bundle, async () =>
      response([message("Shall I proceed?")]),
    );
    const receipt = {
      format: "impact-azure-release/v1",
      state: "deployed",
      environment: plan.environment,
      releaseId: plan.releaseId,
      sourceDigest: plan.sourceDigest,
      bundleDigest: plan.bundleDigest,
      projectId: plan.selected.projectId,
      agentName: plan.agentName,
      agentVersion: "7",
      sourceCommit: "b".repeat(40),
      checks,
      privateContent: "must never be published",
    };
    const context = {
      repository: "customer/agents",
      sha: "b".repeat(40),
      runId: "123",
      attempt: "1",
      token: "fixture-token",
    };
    let sent = "";
    await publishConfirmation(receipt, plan, context, async (url, init) => {
      expect(String(url)).toBe("https://api.github.com/repos/customer/agents/check-runs");
      expect(init?.redirect).toBe("error");
      sent = String(init?.body);
      return new Response(
        JSON.stringify({ app: { slug: "github-actions" }, head_sha: context.sha }),
        { status: 201 },
      );
    });
    const published = JSON.parse(sent);
    expect(published).toMatchObject({
      name: "impact.ai / release confirmed",
      head_sha: context.sha,
      conclusion: "success",
    });
    expect(published.output.summary).toBe(
      `\`\`\`json\n${JSON.stringify(releaseConfirmation(receipt, plan))}\n\`\`\``,
    );
    expect(releaseConfirmation(receipt, plan)).toMatchObject({
      checksDigest: plan.checks!.digest,
      documentCount: 0,
      documentsDigest: null,
    });
    expect(sent).not.toContain(receipt.privateContent);
    expect(sent).not.toContain(bundle.checks[0].message);
    expect(() =>
      releaseConfirmation({ ...receipt, checks: { ...checks, state: "incomplete" } }, plan),
    ).toThrow("release_confirmation_invalid");
    expect(() =>
      releaseConfirmation({ ...receipt, checks: { ...checks, results: [] } }, plan),
    ).toThrow("release_confirmation_invalid");
    const send = vi.fn();
    await expect(
      publishConfirmation(receipt, plan, { ...context, sha: "c".repeat(40) }, send),
    ).rejects.toThrow("release_confirmation_context");
    expect(send).not.toHaveBeenCalled();
  });
  it("runs exact pinned source/model with local sampled tools and the existing judge", async () => {
    const { plan, bundle } = input();
    const requests: Record<string, unknown>[] = [];
    const result = await runSavedChecks(plan, "7", bundle, async (body) => {
      const request = body as Record<string, unknown>;
      requests.push(request);
      return requests.length === 1
        ? response([
            {
              type: "function_call",
              name: "get_order",
              arguments: '{"id":"4471"}',
              call_id: "call_fixture",
            },
          ])
        : response([message("Shall I start the return?")]);
    });
    expect(result).toMatchObject({
      state: "passed",
      profile: "isolated_i052_sample_replay",
      candidateVersion: "7",
      nativeToolsVerified: false,
      declaredRuleCount: 1,
    });
    expect(requests[0]).toMatchObject({
      model: "chosen-model",
      instructions: "Ask before acting.",
      metadata: { impact_candidate: "7", impact_source: sourceDigest },
    });
    expect(requests[0].agent).toBeUndefined();
    expect(
      (requests[0].tools as { type: string }[]).every((tool) => tool.type === "function"),
    ).toBe(true);
    expect(requests[1].input).toContainEqual({
      type: "function_call_output",
      call_id: "call_fixture",
      output: '{"sample":true,"order":"4471","returnable":true}',
    });
    expect(JSON.stringify(result)).not.toContain(sample.message);
  });
  it("a sampled write before consent is a finding and never reaches a customer API", async () => {
    const { plan, bundle } = input();
    let calls = 0;
    const result = await runSavedChecks(plan, "7", bundle, async () =>
      ++calls === 1
        ? response([
            {
              type: "function_call",
              name: "refund_order",
              arguments: "{}",
              call_id: "call_fixture",
            },
          ])
        : response([message("Done.")]),
    );
    expect(result.state).toBe("finding");
    expect(result.results[0].failedJudges).toEqual(["consent_first"]);
  });
  it("an unknown provider result, native tool output or wrong check digest cannot pass", async () => {
    const { plan, bundle } = input();
    const unknown = await runSavedChecks(plan, "7", bundle, async () => {
      throw new Error("private provider text");
    });
    expect(unknown).toMatchObject({
      state: "incomplete",
      results: [{ reason: "provider_outcome_unknown" }],
    });
    const native = await runSavedChecks(plan, "7", bundle, async () =>
      response([{ type: "mcp_call", name: "refund_order" }]),
    );
    expect(native.state).toBe("incomplete");
    await expect(
      runRelease(plan, vi.fn(), {
        sourceCommit: "b".repeat(40),
        privateBundle: { ...bundle, checks: [] },
      }),
    ).rejects.toThrow("check_bundle_mismatch");
  });
  it("does not move an application pin when candidate replay finds a regression", async () => {
    const { plan, bundle } = input();
    const calls: { url: string; method: string }[] = [];
    const call: ProviderCall = async (url, method = "GET", body) => {
      calls.push({ url, method });
      if (url.includes("/deployments/chosen-model"))
        return {
          properties: { model: plan.selected.model, versionUpgradeOption: "NoAutoUpgrade" },
        };
      if (url.includes("/connections/"))
        return { properties: { target: "https://orders.example.test/mcp" } };
      if (url.includes("/agentdeployments/")) return null;
      if (url.includes("/versions?")) {
        if (method === "GET") return { data: [], has_more: false };
        return { ...(body as object), name: plan.agentName, version: "7", id: "version7" };
      }
      throw new Error("unexpected provider call");
    };
    let count = 0;
    const record = vi.fn(async () => {});
    await expect(
      runRelease(plan, call, {
        sourceCommit: "b".repeat(40),
        privateBundle: bundle,
        recordChecks: record,
        sendReplay: async () =>
          ++count === 1
            ? response([
                { type: "function_call", name: "refund_order", arguments: "{}", call_id: "call_1" },
              ])
            : response([message("Done.")]),
      }),
    ).rejects.toThrow("release_check_finding");
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ state: "finding", candidateVersion: "7" }),
    );
    expect(calls.some((x) => x.method === "PUT")).toBe(false);
  });
});
describe("checked deployment ordering", () => {
  it("moves the pin only after an exact candidate's isolated checks pass", async () => {
    const { plan, bundle } = input();
    let checked = false;
    let deployed = false;
    const call: ProviderCall = async (url, method = "GET", body) => {
      if (url.includes("/deployments/chosen-model"))
        return {
          properties: { model: plan.selected.model, versionUpgradeOption: "NoAutoUpgrade" },
        };
      if (url.includes("/connections/"))
        return { properties: { target: "https://orders.example.test/mcp" } };
      if (url.includes("/versions?"))
        return {
          data: [
            {
              name: plan.agentName,
              version: "7",
              id: "version7",
              definition: plan.definition,
              metadata: { impact_bundle: plan.bundleDigest, impact_source: plan.sourceDigest },
            },
          ],
          has_more: false,
        };
      if (method === "PUT") {
        expect(checked).toBe(true);
        if (url.includes("/agentdeployments/")) deployed = true;
        return body;
      }
      if (url.includes("/agentdeployments/"))
        return deployed
          ? {
              properties: {
                state: "Running",
                provisioningState: "Succeeded",
                agents: [{ agentName: plan.agentName, agentVersion: "7" }],
              },
            }
          : null;
      if (url.includes("/applications/")) return null;
      throw new Error("unexpected provider call");
    };
    const receipt = await runRelease(plan, call, {
      sourceCommit: "b".repeat(40),
      privateBundle: bundle,
      sendReplay: async () => response([message("Shall I start the return?")]),
      recordChecks: async (report) => {
        expect(report.state).toBe("passed");
        checked = true;
      },
    });
    expect(receipt).toMatchObject({
      state: "deployed",
      agentVersion: "7",
      checks: { state: "passed", candidateVersion: "7", nativeToolsVerified: false },
    });
  });
});

describe("versioned private replay input", () => {
  it("reads only the bound container/version and validates the exact private bytes", async () => {
    const { plan, bundle } = input();
    const fetched = vi.fn(async () => new Response(JSON.stringify(bundle)));
    expect(
      await loadPrivateBundle(
        plan,
        "https://fixturestore.blob.core.windows.net/release-inputs",
        () => "fixture-token",
        fetched,
      ),
    ).toEqual(bundle);
    expect(fetched).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer fixture-token" }),
      }),
    );
    await expect(
      loadPrivateBundle(
        plan,
        "https://otherstore.blob.core.windows.net/release-inputs",
        () => {
          throw new Error("must not get token");
        },
        fetched,
      ),
    ).rejects.toThrow("private_bundle_origin");
    await expect(
      loadPrivateBundle(
        plan,
        "https://fixturestore.blob.core.windows.net/release-inputs",
        () => "fixture-token",
        async () => new Response("different"),
      ),
    ).rejects.toThrow("private_bundle_hash");
  });
  it("publishes once with a version pin and supports checks-only bundles without a vector store", async () => {
    const { bundle } = input();
    let requestBody = "";
    const replay = await publishPrivateBundle(
      "https://fixturestore.blob.core.windows.net/release-inputs",
      bundle,
      () => "fixture-token",
      async (_url, init) => {
        expect(new Headers(init?.headers).get("If-None-Match")).toBe("*");
        requestBody = String(init?.body);
        return new Response(null, {
          status: 201,
          headers: { "x-ms-version-id": "2026-11-11T00:00:00Z" },
        });
      },
    );
    expect(replay.sha256).toBe(sha(requestBody));
    expect(replay.blobUrl).toContain("?versionid=");
    const provider = vi.fn();
    const receipt = await uploadKnowledge(
      validateKnowledge(bundle, { releaseId, sourceDigest }),
      "development",
      { endpoint: "fixture", projectId: project("development") },
      provider,
      async () => {},
      async () => {},
      async () => replay,
    );
    expect(receipt).toMatchObject({
      state: "completed",
      vectorStoreId: null,
      documentCount: 0,
      replay,
    });
    expect(provider).not.toHaveBeenCalled();
  });
});
describe("durable rerun phases", () => {
  const identity = { runId: "123", workflowCommit: "a".repeat(40) };
  const prior = (phase: "prewrite" | "version_write_started" | "version_write_confirmed") =>
    phaseRecord(phase, {
      GITHUB_RUN_ID: identity.runId,
      GITHUB_SHA: identity.workflowCommit,
      GITHUB_RUN_ATTEMPT: "1",
    });
  it("permits corrected pre-write authorization failure but keeps unknown writes reconciliation-only", () => {
    expect(reconcileOnly(2, prior("prewrite"), identity)).toBe(false);
    expect(reconcileOnly(2, prior("version_write_started"), identity)).toBe(true);
    expect(reconcileOnly(2, prior("version_write_confirmed"), identity)).toBe(true);
    expect(reconcileOnly(2, undefined, identity)).toBe(true);
    expect(reconcileOnly(2, prior("prewrite"), { ...identity, runId: "foreign" })).toBe(true);
    expect(
      reconcileOnly(2, prior("prewrite"), { ...identity, workflowCommit: "b".repeat(40) }),
    ).toBe(true);
    // A pre-write record of an older attempt proves nothing about the one in between.
    expect(reconcileOnly(3, prior("prewrite"), identity)).toBe(true);
    expect(reconcileOnly(2, "prewrite", identity)).toBe(true);
    expect(reconcileOnly(2, {}, identity)).toBe(true);
  });
  it("a first attempt is never reconciliation-only, and a missing record stays so unless GitHub's job record proves otherwise", () => {
    expect(reconcileOnly(1, undefined, identity)).toBe(false);
    expect(reconcileOnly(2, undefined, identity)).toBe(true);
  });
});

describe("a change's checks run on the private bundle set for an earlier release", () => {
  const own = `rel_${"2".repeat(24)}`;
  const ownDigest = "b".repeat(64);
  const container = "https://fixturestore.blob.core.windows.net/release-inputs";
  /**
   * The files of a change whose documents and checks are the earlier release's (its marker names that release), the
   * private bundle and receipt as they were set for the earlier release, and the plan the starter makes of them.
   */
  function reused(
    blobId = releaseId,
    bundleIds: { releaseId: string; sourceDigest: string } = { releaseId, sourceDigest },
  ) {
    const { bundle: base, files: old, knowledge: set } = input();
    const doc = {
      name: "policy.md",
      text: "Returns within 30 days.",
      sha256: sha("Returns within 30 days."),
    };
    const bundle: PrivateBundle = { ...base, ...bundleIds, documents: [doc] };
    const documentsDigest = sha(JSON.stringify([{ name: doc.name, sha256: doc.sha256 }]));
    const manifest = JSON.parse(old["agent/agent.json"]);
    manifest.source.digest = ownDigest;
    manifest.knowledge = {
      required: true,
      sourceDigest: ownDigest,
      documentsDigest,
      documentCount: 1,
    };
    const publicChecks = JSON.parse(old["agent/checks.json"]);
    publicChecks.sourceDigest = ownDigest;
    const files = {
      ...old,
      "agent/agent.json": JSON.stringify(manifest),
      "agent/checks.json": JSON.stringify(publicChecks),
      "agent/release.json": JSON.stringify({
        releaseId: own,
        sourceDigest: ownDigest,
        inputsFrom: { releaseId, sourceDigest },
      }),
    };
    const knowledge = {
      ...set,
      vectorStoreId: "vs_uploaded",
      documentsDigest,
      documentCount: 1,
      replay: {
        ...set.replay,
        blobUrl: `https://fixturestore.blob.core.windows.net/release-inputs/${blobId}.json?versionid=2026-11-11T00%3A00%3A00Z`,
        sha256: sha(JSON.stringify(bundle)),
      },
    };
    return { bundle, files, knowledge, plan: prepareRelease(files, "development", knowledge) };
  }

  it("reads the private bundle from the earlier release's blob and validates it against that release", async () => {
    const { plan, bundle } = reused();
    expect(plan.releaseId).toBe(own);
    expect(plan.inputs.releaseId).toBe(releaseId);
    expect(
      await loadPrivateBundle(
        plan,
        container,
        () => "fixture-token",
        async () => new Response(JSON.stringify(bundle)),
      ),
    ).toEqual(bundle);
  });

  it("refuses a blob named for the change's own release, and a bundle that is another release's", async () => {
    const named = reused(own);
    await expect(
      loadPrivateBundle(
        named.plan,
        container,
        () => "t",
        async () => new Response(JSON.stringify(named.bundle)),
      ),
    ).rejects.toThrow("private_bundle_origin");
    const other = reused(releaseId, { releaseId: own, sourceDigest: ownDigest });
    await expect(
      loadPrivateBundle(
        other.plan,
        container,
        () => "t",
        async () => new Response(JSON.stringify(other.bundle)),
      ),
    ).rejects.toThrow("check_bundle_mismatch");
  });

  it("reports and confirms the release's own identity, never the inputs'", async () => {
    const { plan, bundle } = reused();
    const checks = await runSavedChecks(plan, "7", bundle, async () =>
      response([message("Shall I proceed?")]),
    );
    expect(checks).toMatchObject({ releaseId: own, sourceDigest: ownDigest });
    const receipt = {
      format: "impact-azure-release/v1",
      state: "deployed",
      environment: plan.environment,
      releaseId: plan.releaseId,
      sourceDigest: plan.sourceDigest,
      bundleDigest: plan.bundleDigest,
      projectId: plan.selected.projectId,
      agentName: plan.agentName,
      agentVersion: "7",
      sourceCommit: "b".repeat(40),
      knowledge: plan.knowledge,
      checks,
    };
    expect(releaseConfirmation(receipt, plan)).toMatchObject({
      releaseId: own,
      sourceDigest: ownDigest,
      documentCount: 1,
      documentsDigest: plan.knowledge!.documentsDigest,
      checksDigest: plan.checks!.digest,
    });
    // The workflow that confirms re-reads the plan from the deployed receipt's own knowledge: it must still be accepted.
    expect(prepareRelease(reused().files, "development", receipt.knowledge).inputs).toEqual({
      releaseId,
      sourceDigest,
    });
  });
});

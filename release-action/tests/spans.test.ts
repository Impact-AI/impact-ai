// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { createAzureInvoker } from "../scripts/invoke.js";
import { observationFromEnv } from "../scripts/observe.js";
import { prepareRelease, type Receipt } from "../scripts/release.js";

/** Every production call of an agent this action released is seen, content-free, and never slowed by the export. */
const config = { endpoint: "https://ingest.example.test/v1/traces", productKey: "product-secret" };
const target = (name: string) => {
  const project = `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${name}/providers/Microsoft.CognitiveServices/accounts/fixture-${name}/projects/${name}`;
  return {
    projectId: project,
    endpoint: `https://fixture-${name}.services.ai.azure.com/api/projects/${name}`,
    model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
    toolConnections: { Orders: `${project}/connections/orders` },
    vectorStores: ["vs_fixture"],
  };
};
const bundle = {
  "agent/agent.json": JSON.stringify({
    format: "impact-agent/v1",
    source: { digest: "a".repeat(64), agentId: "agt_fixture", draftNumber: 1 },
    name: "Orders",
    instructions: "instructions.md",
    rules: "rules.json",
    tools: [],
    target: {
      provider: "azure",
      development: target("development"),
      production: target("production"),
    },
    limits: { tokens: 6000, secondsPerTurn: 30 },
    modelUpgrade: "disabled",
  }),
  "agent/instructions.md": "Be helpful.",
  "agent/rules.json": "[]",
  "agent/release.json": JSON.stringify({
    releaseId: `rel_${"1".repeat(24)}`,
    sourceDigest: "a".repeat(64),
  }),
};
const plan = prepareRelease(bundle, "production");
const receipt: Receipt = {
  format: "impact-azure-release/v1",
  state: "deployed",
  environment: "production",
  bundleDigest: plan.bundleDigest,
  sourceDigest: plan.sourceDigest,
  sourceCommit: "b".repeat(40),
  releaseId: plan.releaseId,
  projectId: plan.selected.projectId,
  agentName: plan.agentName,
  agentVersion: "7",
  applicationId: "app",
  endpoint: plan.selected.endpoint,
  previousVersion: null,
  limits: { tokens: 6000, secondsPerTurn: 30 },
};
type Fetch = typeof fetch;
/** An endpoint that never answers; like real fetch it rejects when the request deadline aborts it. */
const hangs = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))),
  );
const attrs = (body: string) => {
  const span = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0];
  const map = new Map<string, string>(
    span.attributes.map((a: { key: string; value: { stringValue: string } }) => [
      a.key,
      a.value.stringValue,
    ]),
  );
  return { span, field: (k: string) => map.get(k) ?? null };
};
function azureFetch(exported: string[], exportBehaviour?: () => Promise<Response>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith("https://ingest.example.test/")) {
      exported.push(String(init?.body));
      return exportBehaviour ? exportBehaviour() : new Response("{}");
    }
    if (init?.method === "POST")
      return new Response(
        JSON.stringify({ id: "resp_x", status: "completed", output: "SECRET ANSWER" }),
      );
    return new Response(
      JSON.stringify({
        properties: {
          state: "Running",
          agents: [{ agentName: plan.agentName, agentVersion: "7" }],
        },
      }),
    );
  }) as unknown as Fetch & ReturnType<typeof vi.fn>;
}

describe("Azure production calls", () => {
  it("three calls emit three stamped, content-free spans the reader accepts", async () => {
    const exported: string[] = [];
    const fetcher = azureFetch(exported);
    const invoker = createAzureInvoker({
      plan,
      receipt,
      getToken: () => "azure-token",
      fetcher,
      observation: config,
    });
    for (const text of ["MESSAGE-ONE", "MESSAGE-TWO", "MESSAGE-THREE"]) await invoker.invoke(text);
    await invoker.flush();
    expect(exported).toHaveLength(3);
    for (const body of exported) {
      const { field } = attrs(body);
      // What impact.ai's reader matches a span to its release by: the receipt's identity, no platform, this project.
      expect(field("impact.release.id")).toBe(receipt.releaseId);
      expect(field("impact.release.source_digest")).toBe(receipt.sourceDigest);
      expect(field("impact.release.bundle_digest")).toBe(receipt.bundleDigest);
      expect(field("deployment.environment.name")).toBe(receipt.environment);
      expect(field("gen_ai.agent.id")).toBe(receipt.agentName);
      expect(field("gen_ai.agent.version")).toBe(receipt.agentVersion);
      expect(field("cloud.platform")).toBeNull();
      expect(field("azure.project.id")).toBe(receipt.projectId);
      expect(field("impact.observation.profile")).toBe("azure_invocation_boundary");
      expect(body).not.toMatch(/MESSAGE-|SECRET ANSWER|product-secret|azure-token/u);
    }
    expect(invoker.counts).toEqual({ emitted: 3, accepted: 3, failed: 0 });
  });
  it("an unreachable endpoint neither slows nor fails the call and is counted", async () => {
    const exported: string[] = [];
    const fetcher = azureFetch(exported, () => hangs(null, { signal: AbortSignal.timeout(20) }));
    const invoker = createAzureInvoker({
      plan,
      receipt,
      getToken: () => "t",
      fetcher,
      observation: config,
      exportTimeoutMs: 20,
    });
    const started = Date.now();
    const result = await invoker.invoke("hello");
    expect(Date.now() - started).toBeLessThan(500);
    expect(result).toMatchObject({ responseId: "resp_x", status: "completed" });
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === "POST").length;
    expect(posts).toBe(2); // one agent call, one export; nothing repeated
    await invoker.flush();
    expect(invoker.counts).toEqual({ emitted: 1, accepted: 0, failed: 1 });
    const refused = createAzureInvoker({
      plan,
      receipt,
      getToken: () => "t",
      fetcher: azureFetch([], async () => {
        throw new Error("down");
      }),
      observation: config,
    });
    await expect(refused.invoke("hello")).resolves.toMatchObject({ status: "completed" });
    await refused.flush();
    expect(refused.counts).toEqual({ emitted: 1, accepted: 0, failed: 1 });
  });
  it("a failed agent call still emits one span with status 2, a refusal before the call emits none", async () => {
    const exported: string[] = [];
    const base = azureFetch(exported);
    const failing = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
      String(url).includes("/openai/responses") && init?.method === "POST"
        ? new Response("boom", { status: 500 })
        : base(url, init),
    ) as unknown as Fetch;
    const invoker = createAzureInvoker({
      plan,
      receipt,
      getToken: () => "t",
      fetcher: failing,
      observation: config,
    });
    await expect(invoker.invoke("hello")).rejects.toThrow();
    await invoker.flush();
    expect(exported).toHaveLength(1);
    expect(attrs(exported[0]!).span.status.code).toBe(2);
    await expect(invoker.invoke("   ")).rejects.toThrow("qualification_input");
    await invoker.flush();
    expect(exported).toHaveLength(1);
  });
  it("still reads the earlier names until the kit's 1.0.0, and the new names win over them", () => {
    expect(
      observationFromEnv({ IMPACT_OTLP_TRACES_ENDPOINT: config.endpoint, IMPACT_PRODUCT_KEY: "old" }),
    ).toEqual({ endpoint: config.endpoint, productKey: "old" });
    expect(
      observationFromEnv({
        IMPACT_ENDPOINT: config.endpoint,
        IMPACT_OTLP_TRACES_ENDPOINT: "https://earlier.example.test/v1/traces",
        IMPACT_API_KEY: "new",
        IMPACT_PRODUCT_KEY: "old",
      }),
    ).toEqual({ endpoint: config.endpoint, productKey: "new" });
    // The deprecated `product-key` input reaches the scripts under the earlier name; an empty new name is unset.
    expect(
      observationFromEnv({ IMPACT_ENDPOINT: config.endpoint, IMPACT_API_KEY: "", IMPACT_PRODUCT_KEY: "old" }),
    ).toEqual({ endpoint: config.endpoint, productKey: "old" });
  });
  it("opts in with both values or none, and an absent setup emits nothing", async () => {
    expect(observationFromEnv({})).toBeUndefined();
    expect(
      observationFromEnv({ IMPACT_ENDPOINT: config.endpoint, IMPACT_API_KEY: "k" }),
    ).toEqual({ endpoint: config.endpoint, productKey: "k" });
    expect(observationFromEnv({ IMPACT_API_KEY: "k" })).toEqual({
      endpoint: "",
      productKey: "k",
    });
    const exported: string[] = [];
    const invoker = createAzureInvoker({
      plan,
      receipt,
      getToken: () => "t",
      fetcher: azureFetch(exported),
      env: {},
    });
    await invoker.invoke("hello");
    expect(exported).toHaveLength(0);
  });
});

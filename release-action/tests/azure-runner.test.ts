// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  azureClient,
  invokeQualification,
  type ProviderCall,
  prepareRelease,
  runRelease,
} from "../scripts/release.js";

const project = (name: string) =>
  `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${name}/providers/Microsoft.CognitiveServices/accounts/fixture-${name}/projects/${name}`;
const environment = (name: string) => ({
  projectId: project(name),
  endpoint: `https://fixture-${name}.services.ai.azure.com/api/projects/${name}`,
  model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
  toolConnections: { Orders: `${project(name)}/connections/orders` },
  vectorStores: ["vs_fixture"],
});
function files() {
  return {
    "agent/agent.json": JSON.stringify({
      format: "impact-agent/v1",
      source: { digest: "a".repeat(64), agentId: "agt_fixture", draftNumber: 1 },
      name: "Orders",
      instructions: "instructions.md",
      rules: "rules.json",
      tools: [
        {
          kind: "mcp",
          name: "Orders",
          url: "https://orders.example.test/mcp",
          operations: [
            { name: "read_order", approvals: [] },
            { name: "refund_order", approvals: [{ kind: "every_call" }] },
          ],
        },
      ],
      target: {
        provider: "azure",
        development: environment("development"),
        production: environment("production"),
      },
      limits: { tokens: 6000, secondsPerTurn: 30 },
      modelUpgrade: "disabled",
    }),
    "agent/instructions.md": "Only act when approved.",
    "agent/rules.json": "[]",
    "agent/release.json": JSON.stringify({
      releaseId: `rel_${"1".repeat(24)}`,
      sourceDigest: "a".repeat(64),
    }),
  };
}
const model = {
  properties: {
    model: { name: "gpt-5-mini", version: "2025-08-07" },
    versionUpgradeOption: "NoAutoUpgrade",
  },
};
function provider(plan: ReturnType<typeof prepareRelease>) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const versions: Record<string, unknown>[] = [];
  let deployment: unknown = null;
  const call: ProviderCall = async (url, method = "GET", body) => {
    calls.push({ method, url, body });
    if (url.includes("/deployments/chosen-model")) return model;
    if (url.includes("/connections/orders"))
      return { properties: { target: "https://orders.example.test/mcp" } };
    if (url.includes("/vector_stores/vs_fixture")) return { id: "vs_fixture", status: "completed" };
    if (url.includes("/versions?")) {
      if (method === "GET") return { data: versions, has_more: false };
      const version = { ...(body as object), name: plan.agentName, version: "7", id: "ver7" };
      versions.push(version);
      return version;
    }
    if (url.includes("/versions/7?")) return versions[0] ?? null;
    if (url.includes("/agentdeployments/live")) {
      if (method === "PUT")
        deployment = {
          ...(body as object),
          properties: {
            ...(body as { properties: object }).properties,
            provisioningState: "Succeeded",
            state: "Running",
          },
        };
      return deployment;
    }
    if (url.includes("/applications/")) return method === "GET" ? null : body;
    throw new Error(`Unexpected test request: ${url}`);
  };
  return { call, calls, versions };
}

describe("Azure customer runner", () => {
  it("keeps selected MCP operations and per-call approval independent", () => {
    const plan = prepareRelease(files(), "development");
    expect(plan.definition.tools[0]).toMatchObject({
      allowed_tools: ["read_order", "refund_order"],
      require_approval: {
        always: { tool_names: ["refund_order"] },
        never: { tool_names: ["read_order"] },
      },
      project_connection_id: "orders",
    });
    expect(plan.definition.tools[1]).toEqual({
      type: "file_search",
      vector_store_ids: ["vs_fixture"],
    });
    expect(plan.definition.instructions).toBe("Only act when approved.");
  });
  it("pins the observed version, then resumes without duplicating it", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    const first = await runRelease(plan, api.call, { sourceCommit: "b".repeat(40) });
    const second = await runRelease(plan, api.call, { sourceCommit: "b".repeat(40) });
    expect(first.agentVersion).toBe("7");
    expect(second.agentVersion).toBe("7");
    expect(api.calls.filter((x) => x.method === "POST")).toHaveLength(1);
    expect(
      api.calls.find((x) => x.method === "PUT" && x.url.includes("agentdeployments"))?.body,
    ).toMatchObject({ properties: { agents: [{ agentName: plan.agentName, agentVersion: "7" }] } });
  });
  it("refuses an upgraded or different model before any provider mutation", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    await expect(
      runRelease(
        plan,
        async (url, method, body) =>
          url.includes("/deployments/chosen-model")
            ? {
                properties: {
                  ...model.properties,
                  versionUpgradeOption: "OnceNewDefaultVersionAvailable",
                },
              }
            : api.call(url, method, body),
        { sourceCommit: "b".repeat(40) },
      ),
    ).rejects.toThrow("model_pin");
    expect(api.calls).toHaveLength(0);
  });
  it("requires the successful Development receipt for the identical source bundle", async () => {
    const plan = prepareRelease(files(), "production");
    const api = provider(plan);
    await expect(runRelease(plan, api.call, { sourceCommit: "b".repeat(40) })).rejects.toThrow(
      "promotion_receipt",
    );
    expect(api.calls).toHaveLength(0);
  });
  it("never blindly replays a version write after an unknown outcome", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    let posts = 0;
    await expect(
      runRelease(
        plan,
        async (url, method, body) => {
          if (method === "POST") {
            posts++;
            throw new Error("connection_lost");
          }
          return api.call(url, method, body);
        },
        { sourceCommit: "b".repeat(40) },
      ),
    ).rejects.toThrow("write_unknown");
    expect(posts).toBe(1);
  });
  it("refuses deleted rollback versions without changing the deployment", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    await expect(
      runRelease(plan, api.call, { sourceCommit: "b".repeat(40), rollbackVersion: "7" }),
    ).rejects.toThrow("rollback_version_missing");
    expect(api.calls.some((x) => x.method !== "GET")).toBe(false);
  });
});

describe("Azure source and authorization boundaries", () => {
  it("preserves full OpenAPI schemas and rejects unselected operations or an every-call downgrade", () => {
    const input = files();
    const manifest = JSON.parse(input["agent/agent.json"]);
    manifest.tools = [
      {
        kind: "openapi",
        name: "Orders",
        definition: "tools/tool-0.json",
        operations: [{ name: "get_order", method: "GET", path: "/orders/{id}", approvals: [] }],
      },
    ];
    const spec = {
      openapi: "3.0.3",
      info: { title: "Orders", version: "1" },
      servers: [{ url: "https://orders.example.test" }],
      paths: {
        "/orders/{id}": {
          get: {
            operationId: "get_order",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "Found",
                content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
              },
            },
          },
        },
      },
      components: {
        schemas: { Order: { type: "object", properties: { id: { type: "string" } } } },
      },
    };
    const bundle = {
      ...input,
      "agent/agent.json": JSON.stringify(manifest),
      "agent/tools/tool-0.json": JSON.stringify(spec),
    };
    expect(prepareRelease(bundle, "development").definition.tools[0]).toMatchObject({
      type: "openapi",
      openapi: {
        spec,
        auth: {
          type: "project_connection",
          security_scheme: {
            project_connection_id: `${project("development")}/connections/orders`,
          },
        },
      },
    });
    (spec.paths["/orders/{id}"] as Record<string, unknown>).delete = {
      operationId: "delete_order",
    };
    bundle["agent/tools/tool-0.json"] = JSON.stringify(spec);
    expect(() => prepareRelease(bundle, "development")).toThrow("openapi_operations");
    manifest.tools[0].operations[0].approvals = [{ kind: "every_call" }];
    bundle["agent/agent.json"] = JSON.stringify(manifest);
    expect(() => prepareRelease(bundle, "development")).toThrow("openapi_approval");
  });
  it("promotes the exact Development bundle into its separate Production project", async () => {
    const dev = prepareRelease(files(), "development");
    const devApi = provider(dev);
    const receipt = await runRelease(dev, devApi.call, { sourceCommit: "b".repeat(40) });
    const prod = prepareRelease(files(), "production");
    const prodApi = provider(prod);
    const production = await runRelease(prod, prodApi.call, {
      sourceCommit: "b".repeat(40),
      promotionReceipt: receipt,
    });
    expect(production.projectId).toBe(project("production"));
    expect(production.bundleDigest).toBe(receipt.bundleDigest);
    expect(prodApi.calls.every((x) => !x.url.includes("fixture-development"))).toBe(true);
    await expect(
      runRelease(prod, prodApi.call, {
        sourceCommit: "b".repeat(40),
        promotionReceipt: { ...receipt, bundleDigest: "0".repeat(64) },
      }),
    ).rejects.toThrow("promotion_receipt");
  });
  it("recovery does not repeat an uncertain version write when reads have not found it", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    await expect(
      runRelease(plan, api.call, { sourceCommit: "b".repeat(40), resumeOnly: true }),
    ).rejects.toThrow("release_not_found");
    expect(api.calls.some((x) => x.method !== "GET")).toBe(false);
  });
  it("reconciliation adopts the version an earlier attempt wrote and writes no second one", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    const phases: string[] = [];
    await runRelease(plan, api.call, {
      sourceCommit: "b".repeat(40),
      recordPhase: async (phase) => void phases.push(phase),
    });
    expect(phases).toEqual(["prewrite", "version_write_started", "version_write_confirmed"]);
    const before = api.calls.length;
    const resumed: string[] = [];
    const receipt = await runRelease(plan, api.call, {
      sourceCommit: "b".repeat(40),
      resumeOnly: true,
      recordPhase: async (phase) => void resumed.push(phase),
    });
    expect(receipt.agentVersion).toBe("7");
    expect(api.versions).toHaveLength(1);
    expect(
      api.calls.slice(before).filter((x) => x.method === "POST" && x.url.includes("/versions?")),
    ).toEqual([]);
    // The reconcile run never records a pre-write phase: it stays reconciliation-only for whoever reads its record next.
    expect(resumed).toEqual(["version_write_started", "version_write_confirmed"]);
  });
  it("rejects an endpoint outside the exact bound project before obtaining a token", () => {
    const bundle = files();
    const manifest = JSON.parse(bundle["agent/agent.json"]);
    manifest.target.development.endpoint = "https://other.example.test";
    bundle["agent/agent.json"] = JSON.stringify(manifest);
    expect(() => prepareRelease(bundle, "development")).toThrow("project_endpoint");
  });
});

describe("Azure transport and invocation", () => {
  it("never sends a bearer token to a foreign origin or follows redirects", async () => {
    const plan = prepareRelease(files(), "development");
    let requests = 0;
    const call = azureClient(
      plan,
      () => "fixture-token",
      async (_url, init) => {
        requests++;
        expect(init?.redirect).toBe("error");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );
    await expect(call("https://foreign.example.test")).rejects.toThrow("provider_origin");
    expect(requests).toBe(0);
    await call(`${plan.selected.endpoint}/agents?api-version=v1`);
    expect(requests).toBe(1);
  });
  it("qualification derives the endpoint, pins the checked version and applies client limits", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    const receipt = await runRelease(plan, api.call, { sourceCommit: "b".repeat(40) });
    let body: Record<string, unknown> | undefined;
    const result = await invokeQualification(
      plan,
      { ...receipt, applicationId: "/untrusted", endpoint: "https://foreign.example.test" },
      "Synthetic qualification only",
      () => "fixture-token",
      async (url, init) => {
        expect(String(url)).not.toContain("untrusted");
        expect(String(url)).not.toContain("foreign");
        if (init?.method === "POST") {
          body = JSON.parse(String(init.body));
          expect(init.signal).toBeDefined();
          return new Response(JSON.stringify({ id: "resp_fixture", status: "completed" }));
        }
        return new Response(
          JSON.stringify({
            properties: {
              state: "Running",
              agents: [{ agentName: plan.agentName, agentVersion: "7" }],
            },
          }),
        );
      },
    );
    expect(body).toMatchObject({
      max_output_tokens: 6000,
      metadata: { impact_source: plan.sourceDigest, impact_release: plan.releaseId },
    });
    // An application's responses endpoint refuses a stored call, and the agent version's own metadata counts toward the
    // same 16-key limit (the first real call of a customer's agent, 23 November 2026).
    expect(body?.store).toBe(false);
    expect(Object.keys(body?.metadata as object)).toHaveLength(4);
    expect(result).toMatchObject({ responseId: "resp_fixture", rules: "not_evaluated" });
  });
  it("exports only a real invocation boundary and keeps export failure separate from its response", async () => {
    const plan = prepareRelease(files(), "development");
    const api = provider(plan);
    const receipt = await runRelease(plan, api.call, { sourceCommit: "b".repeat(40) });
    let exported = "";
    let invocations = 0;
    const result = await invokeQualification(
      plan,
      receipt,
      "Private synthetic input",
      () => "azure-token",
      async (url, init) => {
        if (String(url).startsWith("https://ingest.example.test/")) {
          exported = String(init?.body);
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer product-token");
          expect(init?.redirect).toBe("error");
          throw new Error("private provider error text");
        }
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer azure-token");
        if (init?.method === "POST") {
          invocations++;
          return new Response(
            JSON.stringify({ id: "resp_fixture", status: "completed", output: "private answer" }),
          );
        }
        return new Response(
          JSON.stringify({
            properties: {
              state: "Running",
              agents: [{ agentName: plan.agentName, agentVersion: "7" }],
            },
          }),
        );
      },
      { endpoint: "https://ingest.example.test/v1/traces", productKey: "product-token" },
    );
    expect(invocations).toBe(1);
    expect(result).toMatchObject({
      responseId: "resp_fixture",
      status: "completed",
      traceExport: { state: "unknown", nativeInternalSpans: false },
    });
    const span = JSON.parse(exported).resourceSpans[0].scopeSpans[0].spans[0];
    const attrs = Object.fromEntries(
      span.attributes.map((a: { key: string; value: { stringValue: string } }) => [
        a.key,
        a.value.stringValue,
      ]),
    );
    expect(attrs).toMatchObject({
      "gen_ai.agent.id": plan.agentName,
      "gen_ai.agent.version": "7",
      "impact.release.id": plan.releaseId,
      "impact.release.source_digest": plan.sourceDigest,
      "impact.release.bundle_digest": plan.bundleDigest,
      "deployment.environment.name": "development",
      "azure.project.id": plan.selected.projectId,
    });
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/u);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/u);
    expect(exported).not.toMatch(/Private synthetic|private answer|product-token|azure-token/u);
    expect(JSON.stringify(result)).not.toContain("private provider");
  });
  it("requires a receipt for the exact new-source release and customer project", () => {
    const input = files();
    const manifest = JSON.parse(input["agent/agent.json"]);
    manifest.knowledge = {
      required: true,
      sourceDigest: "a".repeat(64),
      documentsDigest: "d".repeat(64),
      documentCount: 1,
    };
    manifest.target.development.vectorStores = [];
    manifest.target.production.vectorStores = [];
    input["agent/agent.json"] = JSON.stringify(manifest);
    const knowledge = {
      format: "impact-agent-knowledge-receipt/v1",
      state: "completed",
      releaseId: `rel_${"1".repeat(24)}`,
      sourceDigest: "a".repeat(64),
      environment: "development",
      projectId: project("development"),
      vectorStoreId: "vs_uploaded",
      documentsDigest: "d".repeat(64),
      documentCount: 1,
    };
    expect(prepareRelease(input, "development", knowledge).selected.vectorStores).toEqual([
      "vs_uploaded",
    ]);
    expect(() => prepareRelease(input, "production", knowledge)).toThrow(
      "knowledge_receipt_mismatch",
    );
    expect(() =>
      prepareRelease(input, "development", { ...knowledge, releaseId: `rel_${"2".repeat(24)}` }),
    ).toThrow("knowledge_receipt_mismatch");
  });
});

describe("rule and kept-check release authority", () => {
  it("refuses deployment preparation when rule judgments or kept conversations cannot execute", () => {
    const bundle = files();
    bundle["agent/rules.json"] = JSON.stringify([
      { id: "check_fixture", rule: "Never refund an unapproved order" },
    ]);
    expect(() => prepareRelease(bundle, "development")).toThrow("release_checks_require_execution");
    expect(() => prepareRelease(bundle, "production")).toThrow("release_checks_require_execution");
    bundle["agent/rules.json"] = "[]";
    expect(() =>
      prepareRelease(
        {
          ...bundle,
          "agent/checks.json": JSON.stringify([
            { input: "Refund this order", condition: "Requires approval" },
          ]),
        },
        "development",
      ),
    ).toThrow("release_checks_require_execution");
  });
});

describe("the starter accepts the receipt an earlier release's inputs were set under, and only that", () => {
  const earlier = `rel_${"1".repeat(24)}`;
  const own = `rel_${"2".repeat(24)}`;
  const earlierDigest = "a".repeat(64);
  const ownDigest = "b".repeat(64);
  const documentsDigest = "d".repeat(64);
  /** A change's files: its own identity, its manifest's documents, and a marker that names the earlier release's inputs. */
  const NONE = Symbol("no inputsFrom");
  function reused(inputsFrom: unknown = { releaseId: earlier, sourceDigest: earlierDigest }) {
    const input = files();
    const manifest = JSON.parse(input["agent/agent.json"]);
    manifest.source.digest = ownDigest;
    manifest.knowledge = {
      required: true,
      sourceDigest: ownDigest,
      documentsDigest,
      documentCount: 1,
    };
    manifest.target.development.vectorStores = [];
    manifest.target.production.vectorStores = [];
    input["agent/agent.json"] = JSON.stringify(manifest);
    input["agent/release.json"] = JSON.stringify({
      releaseId: own,
      sourceDigest: ownDigest,
      ...(inputsFrom === NONE ? {} : { inputsFrom }),
    });
    return input;
  }
  /** The receipt the customer set for the earlier release in Development. */
  const receipt = {
    format: "impact-agent-knowledge-receipt/v1",
    state: "completed",
    releaseId: earlier,
    sourceDigest: earlierDigest,
    environment: "development",
    projectId: project("development"),
    vectorStoreId: "vs_uploaded",
    documentsDigest,
    documentCount: 1,
  };

  it("keeps the release's own identity and takes the inputs' from the receipt it names", () => {
    const plan = prepareRelease(reused(), "development", receipt);
    expect(plan).toMatchObject({
      releaseId: own,
      sourceDigest: ownDigest,
      inputs: { releaseId: earlier, sourceDigest: earlierDigest },
      knowledge: { releaseId: earlier, sourceDigest: earlierDigest, documentCount: 1 },
    });
    expect(plan.selected.vectorStores).toEqual(["vs_uploaded"]);
    expect(plan.definition.tools).toContainEqual({
      type: "file_search",
      vector_store_ids: ["vs_uploaded"],
    });
    // Production has its own receipt, for its own project, of the same earlier release.
    expect(
      prepareRelease(reused(), "production", {
        ...receipt,
        environment: "production",
        projectId: project("production"),
        vectorStoreId: "vs_production",
      }).selected.vectorStores,
    ).toEqual(["vs_production"]);
  });

  it("refuses a receipt whose release is not the one inputsFrom names, whatever else it matches", () => {
    const plan = reused();
    for (const wrong of [
      // The change's own identity (what a re-issued bundle would carry): not what inputsFrom names.
      { ...receipt, releaseId: own, sourceDigest: ownDigest },
      { ...receipt, releaseId: `rel_${"3".repeat(24)}` },
      { ...receipt, sourceDigest: "c".repeat(64) },
    ])
      expect(() => prepareRelease(plan, "development", wrong)).toThrow(
        "knowledge_receipt_mismatch",
      );
  });

  it("refuses a receipt whose documents or counts differ from the change's manifest", () => {
    const plan = reused();
    expect(() =>
      prepareRelease(plan, "development", { ...receipt, documentsDigest: "e".repeat(64) }),
    ).toThrow("knowledge_source_mismatch");
    expect(() => prepareRelease(plan, "development", { ...receipt, documentCount: 2 })).toThrow(
      "knowledge_source_mismatch",
    );
    expect(() =>
      prepareRelease(plan, "development", { ...receipt, vectorStoreId: null, documentCount: 0 }),
    ).toThrow("knowledge_document_count");
  });

  it("refuses a receipt of another environment or another project", () => {
    const plan = reused();
    expect(() => prepareRelease(plan, "production", receipt)).toThrow("knowledge_receipt_mismatch");
    expect(() =>
      prepareRelease(plan, "development", { ...receipt, projectId: project("production") }),
    ).toThrow("knowledge_receipt_mismatch");
  });

  it("is today's strict rule without inputsFrom: the earlier release's receipt is not the change's", () => {
    expect(() => prepareRelease(reused(NONE), "development", receipt)).toThrow(
      "knowledge_receipt_mismatch",
    );
    // Its own receipt is the one it would accept.
    expect(
      prepareRelease(reused(NONE), "development", {
        ...receipt,
        releaseId: own,
        sourceDigest: ownDigest,
      }).inputs,
    ).toEqual({ releaseId: own, sourceDigest: ownDigest });
  });

  it("refuses an inputsFrom that is malformed, carries more, or reuses nothing", () => {
    for (const bad of [
      { releaseId: "rel_short", sourceDigest: earlierDigest },
      { releaseId: earlier, sourceDigest: "short" },
      { releaseId: earlier, sourceDigest: earlierDigest, extra: true },
      "rel",
      null,
    ])
      expect(() => prepareRelease(reused(bad), "development", receipt)).toThrow();
    const none = reused();
    const manifest = JSON.parse(none["agent/agent.json"]);
    delete manifest.knowledge;
    none["agent/agent.json"] = JSON.stringify(manifest);
    expect(() => prepareRelease(none, "development", undefined)).toThrow(
      "inputs_from_without_documents",
    );
  });

  it("checks the document store against the receipt's release, not the change's, and refuses another's metadata", async () => {
    const plan = prepareRelease(reused(), "development", receipt);
    const run = async (metadata: Record<string, string>, counts = 1) => {
      const api = provider(plan);
      return runRelease(
        plan,
        async (url, method, body) =>
          url.includes("/vector_stores/vs_uploaded")
            ? {
                id: "vs_uploaded",
                status: "completed",
                metadata,
                file_counts: {
                  completed: counts,
                  total: counts,
                  failed: 0,
                  cancelled: 0,
                  in_progress: 0,
                },
              }
            : api.call(url, method, body),
        { sourceCommit: "b".repeat(40) },
      );
    };
    const named = {
      impact_release: earlier,
      impact_source: earlierDigest,
      impact_documents: documentsDigest,
    };
    expect(await run(named)).toMatchObject({
      releaseId: own,
      sourceDigest: ownDigest,
      knowledge: { releaseId: earlier },
    });
    // The store of the change's own identity, of another release, or of other documents is not the receipt's store.
    for (const metadata of [
      { ...named, impact_release: own, impact_source: ownDigest },
      { ...named, impact_release: `rel_${"3".repeat(24)}` },
      { ...named, impact_documents: "e".repeat(64) },
      {},
    ])
      await expect(run(metadata)).rejects.toThrow("knowledge_store_mismatch");
    await expect(run(named, 2)).rejects.toThrow("knowledge_store_mismatch");
  });
});

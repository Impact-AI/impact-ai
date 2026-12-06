// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checksDigest,
  type PrivateBundle,
  type SavedCheck,
} from "../scripts/checks.js";
import {
  type ProviderCall,
  prepareRelease,
  readDeployedModel,
  runReportedRelease,
} from "../scripts/release.js";
import { createCheckRunReporter } from "../scripts/report.js";

// the producer's half: a Development release with kept checks tells impact.ai what it will run before its first
// model call, and each check's result with no content in it, so both versions can stand in one table on the same cases.
const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const sourceDigest = "a".repeat(64);
const releaseId = `rel_${"2".repeat(24)}`;
const KEY = "ak-product-key";
const env = {
  IMPACT_OTLP_TRACES_ENDPOINT: "https://ingest.example.test/v1/traces",
  IMPACT_PRODUCT_KEY: KEY,
  GITHUB_RUN_ID: "5550001",
  GITHUB_RUN_ATTEMPT: "1",
};
const project = (name: string) =>
  `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${name}/providers/Microsoft.CognitiveServices/accounts/fixture-${name}/projects/${name}`;
const check = (id: string, message: string, judge: "consent_first" | "hand_over"): SavedCheck => ({
  id,
  title: message.slice(0, 20),
  message,
  judges: [judge],
  sample: { id: "sample", title: "Sample", message, record: { order: "1" }, judge },
});
const checks = [
  check("sample:return-in-window", "I'd like to return my boots.", "consent_first"),
  check(`chk_${"abcdef0123456789abcdef01"}`, "Please let me talk to a person.", "hand_over"),
];
const bundle: PrivateBundle = {
  format: "impact-agent-knowledge/v1",
  releaseId,
  sourceDigest,
  documents: [],
  checks,
};
const digest = checksDigest(checks);
const binding = (name: string) => ({
  projectId: project(name),
  endpoint: `https://fixture-${name}.services.ai.azure.com/api/projects/${name}`,
  model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
  vectorStores: [],
  toolConnections: {},
});
const plan = prepareRelease(
  {
    "agent/agent.json": JSON.stringify({
      format: "impact-agent/v1",
      source: { digest: sourceDigest, agentId: "agt_fixture", draftNumber: 1 },
      name: "Orders",
      instructions: "instructions.md",
      rules: "rules.json",
      tools: [],
      target: {
        provider: "azure",
        development: binding("development"),
        production: binding("production"),
      },
      limits: { tokens: 6000, secondsPerTurn: 30 },
      modelUpgrade: "disabled",
      knowledge: { required: false },
      checks: { required: true, digest, count: 2 },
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
      count: 2,
      ids: checks.map((x) => x.id),
    }),
  },
  "development",
  {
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
      checkCount: 2,
    },
  },
);
const ANSWER = "Shall I start the return?";
const HANDOVER = "A colleague will take over now.";

type Attributes = Record<string, string>;
async function release(settings: Record<string, string | undefined>) {
  const log: string[] = [];
  const sent: Attributes[] = [];
  let bodies = "";
  let deployed = false;
  const call: ProviderCall = async (url, method = "GET", body) => {
    if (url.includes("/deployments/chosen-model"))
      return { properties: { model: plan.selected.model, versionUpgradeOption: "NoAutoUpgrade" } };
    if (url.includes("/versions?")) {
      log.push("azure:versions");
      return {
        data: [
          {
            name: plan.agentName,
            version: "3",
            id: "version3",
            definition: plan.definition,
            metadata: { impact_bundle: plan.bundleDigest, impact_source: plan.sourceDigest },
          },
        ],
        has_more: false,
      };
    }
    if (method === "PUT") {
      if (url.includes("/agentdeployments/")) deployed = true;
      return body;
    }
    if (url.includes("/agentdeployments/"))
      return deployed
        ? {
            properties: {
              state: "Running",
              provisioningState: "Succeeded",
              agents: [{ agentName: plan.agentName, agentVersion: "3" }],
            },
          }
        : null;
    return null;
  };
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    bodies += body;
    const span = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans[0] as {
      attributes: { key: string; value: { stringValue: string } }[];
    };
    const attributes = Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue]));
    log.push(`ingest:${attributes["impact.check.run.event"]}`);
    sent.push(attributes);
    return new Response("{}");
  }) as unknown as typeof fetch;
  const reporter = createCheckRunReporter({
    plan,
    env: settings,
    readModel: () => readDeployedModel(plan, call),
    fetcher,
  });
  const receipt = await runReportedRelease(
    plan,
    call,
    {
      sourceCommit: "c".repeat(40),
      privateBundle: bundle,
      sendReplay: async (body) => {
        log.push("model");
        const id = (body as { metadata: { impact_check: string } }).metadata.impact_check;
        return {
          id: "resp_a",
          status: "completed",
          usage: { output_tokens: 10 },
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: id === checks[0]!.id ? ANSWER : HANDOVER }],
            },
          ],
        };
      },
    },
    reporter,
    () => undefined,
  );
  return { receipt, log, sent, bodies };
}

describe("· a Development release with checks reports its run", () => {
  it("· says what will run before the first model call, then each check's content-free result", async () => {
    const { receipt, log, sent, bodies } = await release(env);
    expect(receipt).toMatchObject({ state: "deployed", agentVersion: "3" });
    // What will run is known to impact.ai before the model is asked anything, and each result follows its own check.
    expect(log.indexOf("ingest:planned")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf("ingest:planned")).toBeLessThan(log.indexOf("model"));
    expect(log.indexOf("ingest:planned")).toBeLessThan(log.indexOf("azure:versions"));
    expect(log.filter((x) => x.startsWith("ingest:"))).toEqual([
      "ingest:planned",
      "ingest:case",
      "ingest:case",
      "ingest:ended",
    ]);
    const [planned, first, second, ended] = sent;
    expect(planned).toMatchObject({
      "impact.check.run.planned": "2",
      "impact.check.run.ids": checks.map((x) => x.id).join(","),
      "impact.check.run.id": "5550001",
      "impact.check.run.attempt": "1",
      "impact.release.model": "gpt-5-mini-2025-08-07",
      "impact.check.checks_digest": digest,
    });
    // Each check is identified by its id and its own content digest, so the same check under another version pairs with it.
    for (const [span, each] of [
      [first, checks[0]!],
      [second, checks[1]!],
    ] as const)
      expect(span).toMatchObject({
        "impact.check.id": each.id,
        "impact.check.digest": checksDigest(each),
        "impact.check.outcome": "passed",
        "impact.check.answers": "sample",
        "gen_ai.agent.version": "3",
      });
    expect(ended).toMatchObject({
      "impact.check.run.state": "passed",
      "impact.check.run.reported": "2",
    });
    // Content-free: no message, answer, document or key reaches impact.ai.
    for (const secret of [KEY, ANSWER, HANDOVER, ...checks.map((x) => x.message)])
      expect(bodies).not.toContain(secret);
  });

  it("· reports nothing, and releases as before, without the product key's settings", async () => {
    const quiet = await release({ GITHUB_RUN_ID: "5550001", GITHUB_RUN_ATTEMPT: "1" });
    expect(quiet.receipt).toMatchObject({ state: "deployed", agentVersion: "3" });
    expect(quiet.sent).toHaveLength(0);
    expect(quiet.log.filter((x) => x.startsWith("ingest:"))).toEqual([]);
  });
});

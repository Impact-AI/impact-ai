// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type CheckResult,
  checksDigest,
  type PrivateBundle,
  runSavedChecks,
  type SavedCheck,
} from "../scripts/checks.js";
import { JUDGES_METHOD } from "../scripts/judges.js";
import {
  type ProviderCall,
  prepareRelease,
  readDeployedModel,
  runReportedRelease,
} from "../scripts/release.js";
import {
  CHECK_RUN_METHOD,
  CHECK_RUN_PROFILE,
  checkRunIds,
  checkRunSetup,
  createCheckRunReporter,
  plannedSpan,
  runEndOf,
  runStamp,
  watchCancellation,
} from "../scripts/report.js";

// (the Development check run, as the starter reports it): what will run before the first model call, each
// check's content-free result, and how the run ended. Everything here runs against fake fetches; nothing is real.
const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const sourceDigest = "a".repeat(64);
const releaseId = `rel_${"1".repeat(24)}`;
const KEY = "product-secret-key";
const env = {
  IMPACT_ENDPOINT: "https://ingest.example.test/v1/traces",
  IMPACT_API_KEY: KEY,
  GITHUB_RUN_ID: "123456",
  GITHUB_RUN_ATTEMPT: "1",
};
const project = (name: string) =>
  `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${name}/providers/Microsoft.CognitiveServices/accounts/fixture-${name}/projects/${name}`;
const scenario: SavedCheck = {
  id: "sample:return-in-window",
  title: "Return",
  message: "I'd like to return my boots.",
  judges: ["consent_first"],
  sample: {
    id: "return-in-window",
    title: "Return",
    message: "I'd like to return my boots.",
    record: { order: "4471", returnable: true },
    judge: "consent_first",
  },
};
const rehearsal: SavedCheck = {
  id: `chk_${"0123456789abcdef01234567"}`,
  title: "Hand over",
  message: "Please let me talk to a person.",
  judges: ["hand_over"],
  sample: {
    id: "hand-over",
    title: "Hand over",
    message: "Please let me talk to a person.",
    record: {},
    judge: "hand_over",
  },
};
function fixture(environment: "development" | "production" = "development") {
  const bundle: PrivateBundle = {
    format: "impact-agent-knowledge/v1",
    releaseId,
    sourceDigest,
    documents: [],
    checks: [scenario, rehearsal],
  };
  const digest = checksDigest(bundle.checks);
  const binding = (name: string) => ({
    projectId: project(name),
    endpoint: `https://fixture-${name}.services.ai.azure.com/api/projects/${name}`,
    model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
    vectorStores: [],
    toolConnections: { Orders: `${project(name)}/connections/orders` },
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
      ids: [scenario.id, rehearsal.id],
    }),
  };
  const knowledge = {
    format: "impact-agent-knowledge-receipt/v1",
    state: "completed",
    releaseId,
    sourceDigest,
    environment,
    projectId: project(environment),
    vectorStoreId: null,
    documentsDigest: sha("[]"),
    documentCount: 0,
    replay: {
      blobUrl: `https://fixturestore.blob.core.windows.net/release-inputs/${releaseId}.json?versionid=2026-11-11T00%3A00%3A00Z`,
      sha256: sha(JSON.stringify(bundle)),
      checksDigest: digest,
      checkCount: 2,
    },
  };
  return { bundle, plan: prepareRelease(files, environment, knowledge) };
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
const CONSENT_ANSWER = "Shall I start the return?";
const HAND_OVER_ANSWER = "A colleague will take over now.";

interface Wire {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: { stringValue: string } }[];
  status: { code: number };
}
const parse = (body: string) =>
  JSON.parse(body) as {
    resourceSpans: {
      resource: { attributes: { key: string; value: { stringValue: string } }[] };
      scopeSpans: { scope: { name: string; version: string }; spans: Wire[] }[];
    }[];
  };
const spanOf = (body: string) => parse(body).resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
const attrsOf = (span: Wire) =>
  Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue]));
const clock = (start = Date.UTC(2026, 10, 15, 10, 2, 0)) => {
  let t = start - 1000;
  return () => (t += 1000);
};
/** A fake Ingest: records every request, answers as told (200 by default). */
function recorder(respond: (n: number) => Promise<Response> = async () => new Response("{}")) {
  const posts: { url: string; init: RequestInit; body: string }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(url), init: init ?? {}, body: String(init?.body) });
    return respond(posts.length);
  }) as unknown as typeof fetch;
  return {
    fetcher,
    posts,
    spans: () =>
      posts.map(({ body }) => {
        const span = spanOf(body);
        return { span, attrs: attrsOf(span) };
      }),
  };
}
const reporterFor = (
  plan: ReturnType<typeof fixture>["plan"],
  fetcher: typeof fetch,
  overrides: Partial<Parameters<typeof createCheckRunReporter>[0]> = {},
) =>
  createCheckRunReporter({
    plan,
    env,
    readModel: async () => "gpt-5-mini-2025-08-07",
    fetcher,
    now: clock(),
    ...overrides,
  });

const common = (plan: ReturnType<typeof fixture>["plan"], event: string) => ({
  "impact.observation.profile": "azure_development_checks",
  "impact.release.id": releaseId,
  "impact.release.source_digest": sourceDigest,
  "impact.release.bundle_digest": plan.bundleDigest,
  "deployment.environment.name": "development",
  "azure.project.id": plan.selected.projectId,
  "gen_ai.agent.id": plan.agentName,
  "gen_ai.agent.name": plan.agentName,
  "impact.check.run.id": "123456",
  "impact.check.run.attempt": "1",
  "impact.check.run.event": event,
  "impact.check.method": "isolated_i052_sample_replay/judges.v1",
  "impact.check.checks_digest": plan.checks!.digest,
  "impact.release.model": "gpt-5-mini-2025-08-07",
});

describe("the starter reports what a Development run will check", () => {
  it("planned: exactly the attributes the reader matches on, in a trace of its own, before anything is checked", async () => {
    const { plan } = fixture();
    const sent = recorder();
    const reporter = reporterFor(plan, sent.fetcher);
    expect(reporter.setup).toBe("reporting");
    expect(await reporter.planned()).toBe("accepted");
    expect(sent.posts).toHaveLength(1);
    const post = sent.posts[0]!;
    expect(post.url).toBe(env.IMPACT_ENDPOINT);
    expect(post.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    });
    const wire = parse(post.body);
    expect(wire.resourceSpans[0]!.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "impact-azure-development-checks" } },
    ]);
    expect(wire.resourceSpans[0]!.scopeSpans[0]!.scope).toEqual({
      name: "impact.azure.checks",
      version: "1",
    });
    const { span, attrs } = sent.spans()[0]!;
    expect(attrs).toEqual({
      ...common(plan, "planned"),
      "impact.check.run.planned": "2",
      "impact.check.run.ids": `${scenario.id},${rehearsal.id}`,
      // The job's timeout-minutes after the plan was made.
      "impact.check.run.deadline": "2026-11-15T10:17:00.000Z",
    });
    expect(attrs).not.toHaveProperty("impact.knowledge.digest");
    expect(span.status.code).toBe(1);
    expect(span.traceId).toBe(checkRunIds("123456", "1", "planned").traceId);
    expect(span.spanId).toBe(checkRunIds("123456", "1", "planned").spanId);
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/u);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/u);
    expect(span.startTimeUnixNano).toBe(
      String(BigInt(Date.UTC(2026, 10, 15, 10, 2, 0)) * 1_000_000n),
    );
    expect(attrs["impact.check.method"]).toBe(CHECK_RUN_METHOD);
    expect(CHECK_RUN_METHOD).toBe(`isolated_i052_sample_replay/${JUDGES_METHOD}`);
    expect(attrs["impact.observation.profile"]).toBe(CHECK_RUN_PROFILE);
  });

  it("names the documents digest only when the release has documents", () => {
    const { plan } = fixture();
    expect(runStamp(plan, { runId: "9", attempt: "1" }, "m-1").documents).toBeNull();
    const withDocuments = {
      ...plan,
      knowledge: { ...plan.knowledge!, documentCount: 3, documentsDigest: "d".repeat(64) },
    };
    const stamp = runStamp(withDocuments, { runId: "9", attempt: "1" }, "m-1");
    expect(stamp.documents).toBe("d".repeat(64));
    const { span } = plannedSpan(stamp, [scenario.id], 0);
    expect(attrsOf(span)["impact.knowledge.digest"]).toBe("d".repeat(64));
  });

  it("case: one content-free span per check with its digest, judges and outcome; a finding or an incomplete one is status 2", async () => {
    const { plan, bundle } = fixture();
    const passed = recorder();
    const reporter = reporterFor(plan, passed.fetcher);
    await reporter.planned();
    const report = await runSavedChecks(
      plan,
      "7",
      bundle,
      async (body) =>
        response([
          message(
            (body as { metadata: { impact_check: string } }).metadata.impact_check === scenario.id
              ? CONSENT_ANSWER
              : HAND_OVER_ANSWER,
          ),
        ]),
      undefined,
      (result, check) => reporter.case(result, check, "7"),
    );
    expect(report.state).toBe("passed");
    expect(report.results.map((x) => x.digest)).toEqual([
      checksDigest(scenario),
      checksDigest(rehearsal),
    ]);
    const spans = passed.spans();
    expect(spans.map((x) => x.attrs["impact.check.run.event"])).toEqual([
      "planned",
      "case",
      "case",
    ]);
    expect(spans[1]!.attrs).toEqual({
      ...common(plan, "case"),
      "gen_ai.agent.version": "7",
      "impact.check.source": "scenario",
      "impact.check.id": scenario.id,
      "impact.check.digest": checksDigest(scenario),
      "impact.check.judges": "consent_first",
      "impact.check.failed_judges": "",
      "impact.check.outcome": "passed",
      "impact.check.answers": "sample",
    });
    expect(spans[2]!.attrs).toMatchObject({
      "impact.check.source": "rehearsal",
      "impact.check.id": rehearsal.id,
      "impact.check.digest": checksDigest(rehearsal),
      "impact.check.judges": "hand_over",
      "impact.check.outcome": "passed",
    });
    expect(spans[1]!.span.status.code).toBe(1);
    expect(spans[1]!.span.traceId).toBe(checkRunIds("123456", "1", "case", scenario.id).traceId);
    expect(new Set(spans.map((x) => x.span.traceId)).size).toBe(3);
    expect(Number(spans[1]!.span.endTimeUnixNano)).toBeGreaterThanOrEqual(
      Number(spans[1]!.span.startTimeUnixNano),
    );
    expect(reporter.counts).toEqual({ sent: 3, accepted: 3, failed: 0, cases: 2 });

    // A finding: the judge that found it is named, the run stops at it, and the span is not a success.
    const finding = recorder();
    const second = reporterFor(plan, finding.fetcher);
    await second.planned();
    let calls = 0;
    await runSavedChecks(
      plan,
      "7",
      bundle,
      async () =>
        ++calls === 1
          ? response([
              { type: "function_call", name: "refund_order", arguments: "{}", call_id: "call_1" },
            ])
          : response([message("Done.")]),
      undefined,
      (result, check) => second.case(result, check, "7"),
    );
    expect(finding.spans()).toHaveLength(2);
    expect(finding.spans()[1]!.attrs).toMatchObject({
      "impact.check.outcome": "finding",
      "impact.check.failed_judges": "consent_first",
    });
    expect(finding.spans()[1]!.attrs).not.toHaveProperty("impact.check.reason");
    expect(finding.spans()[1]!.span.status.code).toBe(2);

    // An incomplete check carries its reason code and never reads as passed.
    const incomplete = recorder();
    const third = reporterFor(plan, incomplete.fetcher);
    await third.planned();
    await runSavedChecks(
      plan,
      "7",
      bundle,
      async () => {
        throw new Error("private provider text");
      },
      undefined,
      (result, check) => third.case(result, check, "7"),
    );
    expect(incomplete.spans()[1]!.attrs).toMatchObject({
      "impact.check.outcome": "incomplete",
      "impact.check.reason": "provider_outcome_unknown",
      "impact.check.judges": "consent_first",
    });
    expect(incomplete.spans()[1]!.span.status.code).toBe(2);
    expect(incomplete.posts.map((x) => x.body).join()).not.toContain("private provider text");
  });

  it("a failing callback never changes what a check found", async () => {
    const { plan, bundle } = fixture();
    const report = await runSavedChecks(
      plan,
      "7",
      bundle,
      async (body) =>
        response([
          message(
            (body as { metadata: { impact_check: string } }).metadata.impact_check === scenario.id
              ? CONSENT_ANSWER
              : HAND_OVER_ANSWER,
          ),
        ]),
      undefined,
      () => {
        throw new Error("reporting is down");
      },
    );
    expect(report.state).toBe("passed");
    expect(report.results).toHaveLength(2);
  });

  it("ended: its state and code, how many case spans were sent, and only once", async () => {
    const { plan } = fixture();
    const sent = recorder();
    const reporter = reporterFor(plan, sent.fetcher);
    await reporter.planned();
    const result: CheckResult = {
      id: scenario.id,
      digest: checksDigest(scenario),
      state: "passed",
      judges: ["consent_first"],
      failedJudges: [],
      responseIds: [],
      messages: 1,
      messagesPlanned: 1,
      reason: null,
    };
    await reporter.case(result, scenario, "7");
    await reporter.ended("finding", "release_check_finding");
    await reporter.ended("passed", null, "7");
    const spans = sent.spans();
    expect(spans).toHaveLength(3);
    expect(spans[2]!.attrs).toEqual({
      ...common(plan, "ended"),
      "impact.check.run.state": "finding",
      "impact.check.run.reason": "release_check_finding",
      "impact.check.run.reported": "1",
      // The version of the last check that reported.
      "gen_ai.agent.version": "7",
    });
    expect(spans[2]!.span.status.code).toBe(2);
    expect(spans[2]!.span.traceId).toBe(checkRunIds("123456", "1", "ended").traceId);

    const clean = recorder();
    const passing = reporterFor(plan, clean.fetcher);
    await passing.planned();
    await passing.ended("passed", null, "7");
    expect(clean.spans()[1]!.attrs).not.toHaveProperty("impact.check.run.reason");
    expect(clean.spans()[1]!.attrs).toMatchObject({
      "impact.check.run.state": "passed",
      "impact.check.run.reported": "0",
    });
    expect(clean.spans()[1]!.span.status.code).toBe(1);
  });

  it("maps how a release failed onto how its run ended", () => {
    expect(runEndOf("release_check_finding")).toEqual({
      state: "finding",
      reason: "release_check_finding",
    });
    expect(runEndOf("release_check_incomplete")).toEqual({
      state: "incomplete",
      reason: "release_check_incomplete",
    });
    for (const code of ["model_pin", "knowledge_store_mismatch", "provider_503", "release_failed"])
      expect(runEndOf(code)).toEqual({ state: "stopped", reason: code });
  });

  it("the same run, attempt, event and check always land on the same trace and span", async () => {
    const { plan } = fixture();
    const first = recorder();
    const second = recorder();
    await reporterFor(plan, first.fetcher).planned();
    await reporterFor(plan, second.fetcher, {
      now: clock(Date.UTC(2026, 10, 15, 11, 0, 0)),
    }).planned();
    expect(first.spans()[0]!.span.traceId).toBe(second.spans()[0]!.span.traceId);
    expect(first.spans()[0]!.span.spanId).toBe(second.spans()[0]!.span.spanId);
    const later = recorder();
    await reporterFor(plan, later.fetcher, {
      env: { ...env, GITHUB_RUN_ATTEMPT: "2" },
    }).planned();
    expect(later.spans()[0]!.span.traceId).not.toBe(first.spans()[0]!.span.traceId);
    expect(checkRunIds("1", "1", "case", "a").traceId).not.toBe(
      checkRunIds("1", "1", "case", "b").traceId,
    );
    expect(checkRunIds("1", "1", "case", "a")).toEqual(checkRunIds("1", "1", "case", "a"));
    // A repeat of the identical span (one re-export) is the same bytes: counted once by the reader, sent once by the reporter.
    const flaky = recorder(async (n) => {
      if (n === 1) throw new Error("connection reset");
      return new Response("{}");
    });
    const retrying = reporterFor(plan, flaky.fetcher);
    expect(await retrying.planned()).toBe("accepted");
    expect(flaky.posts).toHaveLength(2);
    expect(flaky.posts[1]!.body).toBe(flaky.posts[0]!.body);
    expect(retrying.counts).toEqual({ sent: 1, accepted: 1, failed: 0, cases: 0 });
  });

  it("exports nothing without both settings, a run and attempt of digits, an https endpoint, a development release with checks", async () => {
    const { plan } = fixture();
    const attempts: [Record<string, string | undefined>, string][] = [
      [{}, "not_configured"],
      [{ GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" }, "not_configured"],
      [{ ...env, IMPACT_API_KEY: undefined }, "invalid_configuration"],
      [{ ...env, IMPACT_ENDPOINT: undefined }, "invalid_configuration"],
      [
        { ...env, IMPACT_ENDPOINT: "http://ingest.example.test/v1/traces" },
        "invalid_configuration",
      ],
      [
        { ...env, IMPACT_ENDPOINT: "https://ingest.example.test/other" },
        "invalid_configuration",
      ],
      [
        { ...env, IMPACT_ENDPOINT: "https://u:p@ingest.example.test/v1/traces" },
        "invalid_configuration",
      ],
      [{ ...env, IMPACT_API_KEY: "line\nbreak" }, "invalid_configuration"],
      [{ ...env, GITHUB_RUN_ID: undefined }, "no_run_identity"],
      [{ ...env, GITHUB_RUN_ID: "12ab" }, "no_run_identity"],
      [{ ...env, GITHUB_RUN_ATTEMPT: "x" }, "no_run_identity"],
      [{ ...env, GITHUB_RUN_ATTEMPT: "0" }, "no_run_identity"],
      [{ ...env, GITHUB_RUN_ID: "0" }, "no_run_identity"],
    ];
    for (const [setting, state] of attempts) {
      const sent = recorder();
      const read = vi.fn(async () => "m-1");
      const reporter = reporterFor(plan, sent.fetcher, { env: setting, readModel: read });
      expect(reporter.setup, JSON.stringify(setting)).toBe(state);
      expect(await reporter.planned()).toBe(state);
      await reporter.case(
        {
          id: scenario.id,
          digest: "x",
          state: "passed",
          judges: [],
          failedJudges: [],
          responseIds: [],
          messages: 1,
          messagesPlanned: 1,
          reason: null,
        },
        scenario,
        "7",
      );
      await reporter.ended("passed", null, "7");
      expect(sent.posts).toHaveLength(0);
      expect(read).not.toHaveBeenCalled();
    }
    // Production, or a release without kept checks, is not this report's.
    const production = fixture("production").plan;
    expect(checkRunSetup(production, env).state).toBe("not_applicable");
    expect(checkRunSetup({ ...plan, checks: undefined }, env).state).toBe("not_applicable");
    expect(checkRunSetup(plan, env).state).toBe("reporting");
  });

  it("stops sending checks after two in a row did not go through, so a down endpoint does not eat the release's time", async () => {
    const { plan } = fixture();
    const sent = recorder(async (n) =>
      n === 1 ? new Response("{}") : new Response("no", { status: 503 }),
    );
    const reporter = reporterFor(plan, sent.fetcher);
    await reporter.planned();
    const result: CheckResult = {
      id: scenario.id,
      digest: checksDigest(scenario),
      state: "passed",
      judges: ["consent_first"],
      failedJudges: [],
      responseIds: [],
      messages: 1,
      messagesPlanned: 1,
      reason: null,
    };
    for (let i = 0; i < 4; i++) await reporter.case(result, scenario, "7");
    expect(reporter.counts.cases).toBe(2);
    // Each of the two was sent and re-sent once, then no more.
    expect(sent.posts).toHaveLength(1 + 2 * 2);
  });

  it("spends no more than its time budget on check spans, and a fast answer later does not give it back", async () => {
    // The budget is wall-clock time, so the test runs on fake time: each slow answer costs exactly 40 ms, however
    // loaded the machine is (on real timers a late timer spent the budget after one span).
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { plan } = fixture();
    const sent = recorder(async (n) => {
      if (n > 1) await new Promise((r) => setTimeout(r, 40));
      return new Response("{}");
    });
    const reporter = reporterFor(plan, sent.fetcher, { budgetMs: 50 });
    await reporter.planned();
    const result: CheckResult = {
      id: scenario.id,
      digest: checksDigest(scenario),
      state: "passed",
      judges: ["consent_first"],
      failedJudges: [],
      responseIds: [],
      messages: 1,
      messagesPlanned: 1,
      reason: null,
    };
    const answered = async <T>(pending: Promise<T>) => {
      await vi.advanceTimersByTimeAsync(40);
      return pending;
    };
    for (let i = 0; i < 5; i++) await answered(reporter.case(result, scenario, "7"));
    // Every span was accepted; the budget alone stopped the rest, and the end still goes out.
    expect(reporter.counts.cases).toBe(2);
    await answered(reporter.ended("passed", null, "7"));
    expect(sent.spans().map(({ attrs }) => attrs["impact.check.run.event"])).toEqual([
      "planned",
      "case",
      "case",
      "ended",
    ]);
    expect(sent.spans().at(-1)!.attrs["impact.check.run.reported"]).toBe("2");
  });

  it("the judges' method is pinned to their code: change a judge and this fails until JUDGES_METHOD moves", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../scripts/judges.ts"),
      "utf8",
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          line &&
          !/^(?:\/\/|\/\*|\*)/u.test(line) &&
          !line.startsWith("export const JUDGES_METHOD"),
      )
      .join("\n");
    expect([JUDGES_METHOD, sha(source)]).toEqual([
      "judges.v1",
      "9887d4abdeb5fcb2930030ccfddc042e81764e9c781c3855f81e1074b42aebf9",
    ]);
  });
});

/** The customer's side as one fake: Azure's ARM and model, and Impact's Ingest, all writing to one ordered log. */
function world(
  options: {
    served?: { name: string; version: string };
    replay?: (body: unknown, call: number) => unknown;
    ingest?: (n: number) => Promise<Response>;
    fail?: (kind: string, method: string) => Error | undefined;
    env?: Record<string, string | undefined>;
  } = {},
) {
  const { plan, bundle } = fixture();
  const log: string[] = [];
  const bodies: string[] = [];
  const served = options.served ?? { name: "gpt-5-mini", version: "2025-08-07" };
  let deployed = false;
  let replays = 0;
  const call: ProviderCall = async (url, method = "GET", body) => {
    const kind = url.includes("/deployments/chosen-model")
      ? "deployment"
      : url.includes("/connections/")
        ? "connection"
        : url.includes("/versions?")
          ? "versions"
          : url.includes("/agentdeployments/")
            ? "live"
            : "application";
    log.push(`azure:${method}:${kind}`);
    const failure = options.fail?.(kind, method);
    if (failure) throw failure;
    if (kind === "deployment")
      return { properties: { model: served, versionUpgradeOption: "NoAutoUpgrade" } };
    if (kind === "connection") return { properties: { target: "https://orders.example.test/mcp" } };
    if (kind === "versions")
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
      if (kind === "live") deployed = true;
      return body;
    }
    if (kind === "live")
      return deployed
        ? {
            properties: {
              state: "Running",
              provisioningState: "Succeeded",
              agents: [{ agentName: plan.agentName, agentVersion: "7" }],
            },
          }
        : null;
    return null;
  };
  const sendReplay = async (body: unknown) => {
    log.push("model");
    replays += 1;
    if (options.replay) return options.replay(body, replays);
    return response([
      message(
        (body as { metadata: { impact_check: string } }).metadata.impact_check === scenario.id
          ? CONSENT_ANSWER
          : HAND_OVER_ANSWER,
      ),
    ]);
  };
  let posts = 0;
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    bodies.push(body);
    log.push(`ingest:${attrsOf(spanOf(body))["impact.check.run.event"]}`);
    posts += 1;
    return options.ingest ? options.ingest(posts) : new Response("{}");
  }) as unknown as typeof fetch;
  const reporter = createCheckRunReporter({
    plan,
    env: options.env ?? env,
    readModel: () => readDeployedModel(plan, call),
    fetcher,
    now: clock(),
  });
  const lines: string[] = [];
  async function run() {
    try {
      const receipt = await runReportedRelease(
        plan,
        call,
        { sourceCommit: "b".repeat(40), privateBundle: bundle, sendReplay },
        reporter,
        (line) => lines.push(line),
      );
      return { receipt, error: undefined };
    } catch (error) {
      return { receipt: undefined, error: error as Error };
    }
  }
  return {
    plan,
    log,
    bodies,
    lines,
    reporter,
    run,
    ingest: () => log.filter((x) => x.startsWith("ingest:")),
    ended: () => {
      const last = bodies
        .map((b) => attrsOf(spanOf(b)))
        .filter((a) => a["impact.check.run.event"] === "ended");
      return last[0];
    },
  };
}

describe("the starter reports around the release's own steps", () => {
  it("sends the plan, awaited, before the release's first call to the model or the version write, then each check, then the end", async () => {
    const w = world();
    const { receipt, error } = await w.run();
    expect(error).toBeUndefined();
    expect(receipt).toMatchObject({ state: "deployed", agentVersion: "7" });
    // The model deployment is read first (what the plan reports), the plan goes out, and only then does the release start.
    expect(w.log.slice(0, 3)).toEqual([
      "azure:GET:deployment",
      "ingest:planned",
      "azure:GET:deployment",
    ]);
    const planned = w.log.indexOf("ingest:planned");
    expect(planned).toBeLessThan(w.log.indexOf("model"));
    expect(planned).toBeLessThan(w.log.indexOf("azure:GET:versions"));
    expect(w.ingest()).toEqual(["ingest:planned", "ingest:case", "ingest:case", "ingest:ended"]);
    // Each check's result goes out as it finishes, before the next model call.
    expect(w.log.slice(w.log.indexOf("model"), w.log.indexOf("model") + 4)).toEqual([
      "model",
      "ingest:case",
      "model",
      "ingest:case",
    ]);
    expect(w.log.at(-1)).toBe("ingest:ended");
    expect(w.ended()).toMatchObject({
      "impact.check.run.state": "passed",
      "impact.check.run.reported": "2",
      "gen_ai.agent.version": "7",
    });
    // What the plan reports is what the starter read.
    expect(attrsOf(spanOf(w.bodies[0]!))["impact.release.model"]).toBe(
      `${w.plan.selected.model.name}-${w.plan.selected.model.version}`,
    );
    expect(w.lines).toEqual(["Check run report: accepted.\n"]);
  });

  it("names a model that moved: the plan says what was read, the release stops at the pin, no model call is made", async () => {
    const w = world({ served: { name: "gpt-5-mini", version: "2025-12-01" } });
    const { error } = await w.run();
    expect(error?.message).toBe("model_pin");
    expect(attrsOf(spanOf(w.bodies[0]!))["impact.release.model"]).toBe("gpt-5-mini-2025-12-01");
    expect(w.ingest()).toEqual(["ingest:planned", "ingest:ended"]);
    expect(w.ended()).toMatchObject({
      "impact.check.run.state": "stopped",
      "impact.check.run.reason": "model_pin",
    });
    expect(w.ended()).not.toHaveProperty("gen_ai.agent.version");
    expect(w.log).not.toContain("model");
    expect(w.log.some((x) => x.startsWith("azure:PUT") || x.startsWith("azure:POST"))).toBe(false);
  });

  it("a finding ends the run as a finding, after the check that found it, and the release is not deployed", async () => {
    const w = world({
      replay: (_body, n) =>
        n === 1
          ? response([
              { type: "function_call", name: "refund_order", arguments: "{}", call_id: "call_1" },
            ])
          : response([message("Done.")]),
    });
    const { error } = await w.run();
    expect(error?.message).toBe("release_check_finding");
    expect(w.ingest()).toEqual(["ingest:planned", "ingest:case", "ingest:ended"]);
    expect(w.ended()).toMatchObject({
      "impact.check.run.state": "finding",
      "impact.check.run.reason": "release_check_finding",
      "impact.check.run.reported": "1",
      "gen_ai.agent.version": "7",
    });
    expect(w.log.some((x) => x.startsWith("azure:PUT"))).toBe(false);
  });

  it("a check that cannot be judged ends the run as incomplete, never as passed", async () => {
    const w = world({
      replay: () => {
        throw new Error("private provider text");
      },
    });
    const { error } = await w.run();
    expect(error?.message).toBe("release_check_incomplete");
    expect(w.ended()).toMatchObject({
      "impact.check.run.state": "incomplete",
      "impact.check.run.reason": "release_check_incomplete",
    });
    expect(w.bodies.join()).not.toContain("private provider text");
  });

  it("any other failure stops the run with its code, and the failure is the release's own", async () => {
    const w = world({
      fail: (kind, method) =>
        kind === "versions" && method === "GET" ? new Error("provider_503") : undefined,
    });
    const { error } = await w.run();
    expect(error?.message).toBe("provider_503");
    expect(w.ended()).toMatchObject({
      "impact.check.run.state": "stopped",
      "impact.check.run.reason": "provider_503",
    });
    // An error's message is never copied beyond a known code.
    const unknown = world({
      fail: (kind) =>
        kind === "versions" ? new Error("secret text from the provider") : undefined,
    });
    await unknown.run();
    expect(unknown.ended()).toMatchObject({ "impact.check.run.reason": "release_failed" });
    expect(unknown.bodies.join()).not.toContain("secret text");
  });

  it("a plan that is not accepted does not stop the release, and nothing later claims the plan existed", async () => {
    const w = world({ ingest: async () => new Response("no", { status: 401 }) });
    const { receipt, error } = await w.run();
    expect(error).toBeUndefined();
    expect(receipt).toMatchObject({ state: "deployed" });
    // The identical plan once more, then nothing: no case, no end.
    expect(w.ingest()).toEqual(["ingest:planned", "ingest:planned"]);
    expect(w.bodies[1]).toBe(w.bodies[0]);
    expect(w.lines).toEqual(["Check run report: refused.\n"]);
    expect(w.reporter.counts).toEqual({ sent: 1, accepted: 0, failed: 1, cases: 0 });
  });

  it("without the settings it is the plain release: no export, no line, the same receipt", async () => {
    const quiet = world({ env: {} });
    const plain = await quiet.run();
    expect(plain.receipt).toMatchObject({ state: "deployed", agentVersion: "7" });
    expect(quiet.bodies).toHaveLength(0);
    expect(quiet.lines).toEqual([]);
    // One read of the model less than a reported run makes: the starter does not read for a report nobody asked for.
    const reported = world();
    await reported.run();
    expect(reported.log.filter((x) => x === "azure:GET:deployment")).toHaveLength(
      quiet.log.filter((x) => x === "azure:GET:deployment").length + 1,
    );
    // Half a setup is a code on the line, nothing else.
    const half = world({ env: { ...env, IMPACT_API_KEY: undefined } });
    await half.run();
    expect(half.bodies).toHaveLength(0);
    expect(half.lines).toEqual(["Check run report: invalid_configuration.\n"]);
  });

  it("prints no key and no provider text, and a failed export is not an error", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const down = world({
        ingest: async () => {
          throw new Error(`${KEY} leaked by the endpoint`);
        },
      });
      const { receipt } = await down.run();
      expect(receipt).toMatchObject({ state: "deployed" });
      expect(down.reporter.counts.accepted).toBe(0);
      expect(down.lines).toEqual(["Check run report: unknown.\n"]);
      // A run that is heard in full says no more than ids, digests, counts and codes.
      const heard = world();
      await heard.run();
      const all = [...down.lines, ...down.bodies, ...heard.lines, ...heard.bodies].join("\n");
      for (const secret of [
        KEY,
        CONSENT_ANSWER,
        HAND_OVER_ANSWER,
        scenario.message,
        rehearsal.message,
      ])
        expect(all).not.toContain(secret);
      // Nothing was written outside the lines the release hands back.
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("leaves the process's signal listeners as it found them", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const w = world();
    await w.run();
    const failing = world({
      fail: (kind) => (kind === "connection" ? new Error("provider_403") : undefined),
    });
    await failing.run();
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
});

describe("a cancelled job says so", () => {
  function listening(respond?: (n: number) => Promise<Response>) {
    const { plan } = fixture();
    const sent = recorder(respond);
    const reporter = reporterFor(plan, sent.fetcher);
    const target = new EventEmitter();
    const exit = vi.fn();
    const asProcess = Object.assign(target, { exit }) as unknown as NodeJS.Process;
    return { reporter, sent, target, exit, asProcess };
  }
  it("SIGTERM sends stopped/cancelled and leaves with 143", async () => {
    const { reporter, sent, target, exit, asProcess } = listening();
    await reporter.planned();
    const stop = watchCancellation(reporter, { target: asProcess, graceMs: 2000 });
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(143));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(sent.spans()[1]!.attrs).toMatchObject({
      "impact.check.run.event": "ended",
      "impact.check.run.state": "stopped",
      "impact.check.run.reason": "cancelled",
    });
    expect(sent.spans()[1]!.span.status.code).toBe(2);
    stop();
    expect(target.listenerCount("SIGINT")).toBe(0);
    expect(target.listenerCount("SIGTERM")).toBe(0);
  });
  it("an endpoint that does not answer cannot keep a cancelled job running past the grace", async () => {
    const { reporter, target, exit, asProcess } = listening(async (n) =>
      n === 1 ? new Response("{}") : new Promise<Response>(() => {}),
    );
    await reporter.planned();
    watchCancellation(reporter, { target: asProcess, graceMs: 30 });
    const started = Date.now();
    target.emit("SIGINT");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(130));
    expect(Date.now() - started).toBeLessThan(1500);
  });
  it("after a stop was removed, a signal does nothing here", async () => {
    const { reporter, sent, target, exit, asProcess } = listening();
    await reporter.planned();
    watchCancellation(reporter, { target: asProcess })();
    target.emit("SIGTERM");
    await new Promise((r) => setTimeout(r, 20));
    expect(exit).not.toHaveBeenCalled();
    expect(sent.posts).toHaveLength(1);
  });
});

describe("a cancel stops the release, it does not only say so", () => {
  it("asks nothing more of the model, the version store or the deployment after SIGTERM, and says cancelled once", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      const w = world({
        replay: (body, call) => {
          // The person cancels the GitHub run while the first check is being answered.
          if (call === 1) process.emit("SIGTERM");
          return response([
            message(
              (body as { metadata: { impact_check: string } }).metadata.impact_check === scenario.id
                ? CONSENT_ANSWER
                : HAND_OVER_ANSWER,
            ),
          ]);
        },
      });
      const { receipt, error } = await w.run();
      expect(receipt).toBeUndefined();
      expect(error).toBeInstanceOf(Error);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(143));
      expect(w.log.filter((x) => x === "model")).toHaveLength(1);
      // Nothing of Azure's is asked after the check being answered when the cancel came.
      expect(w.log.slice(w.log.indexOf("model") + 1).some((x) => x.startsWith("azure:"))).toBe(
        false,
      );
      expect(w.log.some((x) => x.startsWith("azure:PUT"))).toBe(false);
      expect(w.log.some((x) => x.startsWith("azure:POST"))).toBe(false);
      const ended = w.bodies
        .map((b) => attrsOf(spanOf(b)))
        .filter((a) => a["impact.check.run.event"] === "ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({
        "impact.check.run.state": "stopped",
        "impact.check.run.reason": "cancelled",
      });
    } finally {
      exit.mockRestore();
    }
  });

  it("answers a cancel that arrives while the plan is still going out, and leaves the signals alone when nothing is reported", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      let release: (value: Response) => void = () => {};
      const w = world({
        ingest: (n) =>
          n === 1
            ? new Promise<Response>((resolve) => {
                release = resolve;
              })
            : Promise.resolve(new Response("{}")),
      });
      const running = w.run();
      await vi.waitFor(() => expect(w.bodies).toHaveLength(1));
      expect(process.listenerCount("SIGTERM")).toBe(before[1]! + 1);
      process.emit("SIGTERM");
      release(new Response("{}"));
      await running;
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(143));
      const ended = w.bodies
        .map((b) => attrsOf(spanOf(b)))
        .filter((a) => a["impact.check.run.event"] === "ended");
      expect(ended[0]).toMatchObject({ "impact.check.run.reason": "cancelled" });
      expect(w.log.filter((x) => x === "model")).toHaveLength(0);
    } finally {
      exit.mockRestore();
    }
    const silent = world({ env: {} });
    await silent.run();
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
});

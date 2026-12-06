// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import {
  createEmitter,
  exportInvocation,
  type InvocationObservation,
  observationFromEnv,
} from "../scripts/observe.js";
import type { ReleasePlan } from "../scripts/release.js";
import { createCheckRunReporter } from "../scripts/report.js";

// the sending side: the release workflow proves itself with its GitHub ID token, one fresh token for every
// export, and falls back to a product key only when no token can be had. Nothing secret is printed.
const ENDPOINT = "https://ingest.example.test/v1/traces";
const REQUEST_URL = "https://pipelines.actions.example.test/_apis/oidc/token?api-version=2.0";
const REQUEST_TOKEN = "runner-request-secret";
const KEY = "product-secret-key";
const jwt = (n: number) => `eyJhbGciOiJSUzI1NiJ9.payload${n}payload.signature${n}signature`;
const jobEnv = {
  IMPACT_OTLP_TRACES_ENDPOINT: ENDPOINT,
  ACTIONS_ID_TOKEN_REQUEST_URL: REQUEST_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
  GITHUB_RUN_ID: "123456",
  GITHUB_RUN_ATTEMPT: "1",
};

const plan = {
  environment: "development",
  releaseId: `rel_${"1".repeat(24)}`,
  sourceDigest: "a".repeat(64),
  bundleDigest: "b".repeat(64),
  agentName: "Orders",
  selected: { projectId: "/subscriptions/x/resourceGroups/r/providers/p/accounts/a/projects/d" },
  checks: { digest: "c".repeat(64), ids: ["sample:one"], count: 1 },
  knowledge: null,
} as unknown as ReleasePlan;

/** GitHub's token endpoint and impact.ai's ingest as one fake: what each saw, in order. */
function fakes(
  options: { tokenStatus?: number; ingestStatus?: number; ingestBody?: unknown } = {},
) {
  const tokenRequests: { url: string; authorization: string }[] = [];
  const exports: { authorization: string; body: string }[] = [];
  let issued = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const address = new URL(String(url));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (address.origin === new URL(REQUEST_URL).origin) {
      tokenRequests.push({ url: address.toString(), authorization: headers.Authorization ?? "" });
      if (options.tokenStatus && options.tokenStatus !== 200)
        return new Response("{}", { status: options.tokenStatus });
      issued += 1;
      return Response.json({ value: jwt(issued) });
    }
    exports.push({ authorization: headers.Authorization ?? "", body: String(init?.body) });
    return Response.json(options.ingestBody ?? {}, { status: options.ingestStatus ?? 200 });
  }) as typeof fetch;
  return { fetcher, tokenRequests, exports };
}

const observation: InvocationObservation = {
  agentName: "Orders",
  agentVersion: "7",
  releaseId: `rel_${"1".repeat(24)}`,
  sourceDigest: "a".repeat(64),
  bundleDigest: "b".repeat(64),
  environment: "development",
  projectId: "p",
  responseId: "resp_1",
  completed: true,
  startedAtMs: 1,
  endedAtMs: 2,
};

describe("the starter sends with the workflow's GitHub ID token", () => {
  it("reads the token request from the job's environment, with the endpoint's origin as the audience", () => {
    expect(observationFromEnv(jobEnv)).toEqual({
      endpoint: ENDPOINT,
      productKey: "",
      idToken: { url: REQUEST_URL, token: REQUEST_TOKEN, audience: "https://ingest.example.test" },
    });
    expect(
      observationFromEnv({ ...jobEnv, IMPACT_OIDC_AUDIENCE: "impact-ingest-dev" })?.idToken
        ?.audience,
    ).toBe("impact-ingest-dev");
    // A job that can ask for a token but names no endpoint observes nothing, and says nothing is wrong.
    expect(
      observationFromEnv({
        ACTIONS_ID_TOKEN_REQUEST_URL: REQUEST_URL,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
      }),
    ).toBeUndefined();
  });

  it("asks for a fresh token with every export and sends it as the bearer, never the key", async () => {
    const world = fakes();
    const lines: string[] = [];
    const reporter = createCheckRunReporter({
      plan,
      env: { ...jobEnv, IMPACT_PRODUCT_KEY: KEY },
      readModel: async () => "gpt-5-mini-2025-08-07",
      fetcher: world.fetcher,
      log: (line) => lines.push(line),
    });
    expect(await reporter.planned()).toBe("accepted");
    await reporter.ended("passed", null, "7");
    expect(world.exports.map((sent) => sent.authorization)).toEqual([
      `Bearer ${jwt(1)}`,
      `Bearer ${jwt(2)}`,
    ]);
    for (const request of world.tokenRequests) {
      expect(new URL(request.url).searchParams.get("audience")).toBe("https://ingest.example.test");
      expect(request.authorization).toBe(`bearer ${REQUEST_TOKEN}`);
    }
    expect(world.exports.some((sent) => sent.authorization.includes(KEY))).toBe(false);
    expect(lines).toEqual([
      "impact.ai evidence: sending with this workflow's GitHub token (no product key).",
    ]);
    expect(lines.join("\n")).not.toMatch(/eyJ|runner-request-secret|product-secret-key/u);
  });

  it("falls back to the product key only when no token can be had, and says so", async () => {
    const world = fakes({ tokenStatus: 403 });
    const lines: string[] = [];
    const result = await exportInvocation(
      observation,
      observationFromEnv({ ...jobEnv, IMPACT_PRODUCT_KEY: KEY })!,
      world.fetcher,
      (line) => lines.push(line),
    );
    expect(result.state).toBe("accepted_pending_readback");
    expect(world.exports.map((sent) => sent.authorization)).toEqual([`Bearer ${KEY}`]);
    expect(lines).toEqual([
      "impact.ai evidence: GitHub gave no ID token (status 403).",
      "impact.ai evidence: sending with the product key, the fallback, because no ID token could be had.",
    ]);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("sends nothing when there is neither a token nor a key", async () => {
    const world = fakes({ tokenStatus: 500 });
    const result = await exportInvocation(observation, observationFromEnv(jobEnv)!, world.fetcher);
    expect(result.state).toBe("invalid_configuration");
    expect(world.exports).toHaveLength(0);
  });

  it("logs impact.ai's named refusal of the token, and never an unnamed body", async () => {
    const lines: string[] = [];
    const named = fakes({ ingestStatus: 401, ingestBody: { code: 16, message: "token_expired" } });
    const refused = await exportInvocation(
      observation,
      observationFromEnv(jobEnv)!,
      named.fetcher,
      (line) => lines.push(line),
    );
    expect(refused.state).toBe("refused");
    expect(lines).toContain(
      "impact.ai evidence: impact.ai refused the workflow's GitHub token: token_expired.",
    );
    const other: string[] = [];
    const strange = fakes({ ingestStatus: 403, ingestBody: { message: `Echo ${jwt(1)} please` } });
    await exportInvocation(observation, observationFromEnv(jobEnv)!, strange.fetcher, (line) =>
      other.push(line),
    );
    expect(other.join("\n")).toContain("answered 403 to the workflow's GitHub token");
    expect(other.join("\n")).not.toContain("Echo");
  });

  it("the runtime's emitter uses a token too when it runs in a job, and its key otherwise in silence", async () => {
    const inJob = fakes();
    const emitter = createEmitter(observationFromEnv(jobEnv), inJob.fetcher);
    emitter.emit(observation);
    await emitter.flush();
    expect(inJob.exports.map((sent) => sent.authorization)).toEqual([`Bearer ${jwt(1)}`]);
    const outside = fakes();
    const lines: string[] = [];
    const own = createEmitter(
      observationFromEnv({ IMPACT_OTLP_TRACES_ENDPOINT: ENDPOINT, IMPACT_PRODUCT_KEY: KEY }),
      outside.fetcher,
      3000,
      (line) => lines.push(line),
    );
    own.emit(observation);
    await own.flush();
    expect(outside.exports.map((sent) => sent.authorization)).toEqual([`Bearer ${KEY}`]);
    expect(outside.tokenRequests).toHaveLength(0);
    expect(lines).toEqual([]);
  });
});

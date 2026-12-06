// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATTEMPT_FORMAT,
  type Attempt,
  attemptProblems,
  CHECK_NAME,
  confirmationProblems,
  finish,
  imageTagOf,
  PIN_FORMAT,
  prepare,
  RECEIPT_FORMAT,
  RELEASE_FORMAT,
  RUNTIME,
  releaseIdOf,
  resourceAttributes,
  SERVICES,
  validatePin,
} from "../scripts/application.ts";

// The formats and the stamp are a contract with impact.ai's service, which reads what this action writes. They are spelled out
// here, and the service's own tests keep its side equal.
const APPLICATION_RELEASE_FORMAT = "impact-application-release/v1";
const APPLICATION_ATTEMPT_FORMAT = "impact-application-attempt/v1";
const APPLICATION_PIN_FORMAT = "impact-application-production/v1";
const RELEASE_STAMP = {
  serviceVersion: "service.version",
  releaseId: "impact.release.id",
  releaseVersion: "impact.release.version",
  environment: "deployment.environment.name",
  cloudProvider: "cloud.provider",
  cloudPlatform: "cloud.platform",
};
const CONTAINER_APPS_CLOUD = { provider: "azure", platform: "azure_container_apps" };
/** `rel_` and the first 24 hex characters of the SHA-256 of "<owner/repository>|<commit>". */
const applicationReleaseId = (repository: string, commit: string) =>
  `rel_${createHash("sha256").update(`${repository}|${commit}`).digest("hex").slice(0, 24)}`;
const validAttempt = (value: unknown) => {
  expect(attemptProblems(value)).toEqual([]);
  return value;
};
const validConfirmation = (value: unknown) => {
  expect(confirmationProblems(value)).toEqual([]);
  return value;
};
const validPin = (value: unknown) => {
  expect(validatePin(value)).toBeTruthy();
  return value;
};

// A merge to `development` runs the customer's own workflow (federated sign-in, provision, deploy). It builds both
// images and deploys a new Container Apps revision of each to Development, and impact.ai holds no release credential. This half
// is the release action's, `kind: application`: prepare names the release and opens its check run; the workflow deploys;
// finish confirms what it deployed in the check run impact.ai reads. Only GitHub is called, with the job's own token.
const SCRIPT = fileURLToPath(
  new URL("../scripts/application.ts", import.meta.url),
);
const REPOSITORY = "customer/support-agent";
const SHA = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const DEV_SHA = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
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

/** GitHub's REST API as the job's token reaches it: the check runs it writes and the runs it reads. */
function github(options: { runs?: Record<number, unknown>; refuseChecks?: boolean } = {}) {
  const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
  const checks = new Map<number, Record<string, unknown>>();
  const fetcher = async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({
      method: init.method ?? "GET",
      url,
      auth: new Headers(init.headers).get("authorization"),
      body,
    });
    const path = new URL(url).pathname;
    const answer = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status });
    if (path === `/repos/${REPOSITORY}/check-runs` && init.method === "POST") {
      if (options.refuseChecks) return answer(403, { message: "Resource not accessible" });
      const id = 5000 + checks.size;
      const check = { id, ...body, app: { slug: "github-actions" } };
      checks.set(id, check);
      return answer(201, check);
    }
    const update = new RegExp(`^/repos/${REPOSITORY}/check-runs/([0-9]+)$`, "u").exec(path);
    if (update && init.method === "PATCH") {
      const found = checks.get(Number(update[1]));
      if (!found) return answer(404, {});
      Object.assign(found, body);
      return answer(200, found);
    }
    const read = new RegExp(`^/repos/${REPOSITORY}/actions/runs/([0-9]+)$`, "u").exec(path);
    if (read && init.method === "GET") {
      const found = options.runs?.[Number(read[1])];
      return found ? answer(200, found) : answer(404, {});
    }
    return answer(404, {});
  };
  return { calls, checks, fetcher };
}
// sample, no tests run, an empty list of tests, one service; every other variant is refused.
const ACCEPTED_CONFIRMATIONS = [true, true, true, true, ...Array(26).fill(false)];
// a valid attempt, one without services, one whose version is a string.
const ACCEPTED_ATTEMPTS = [true, false, false];
const receiptOf = (version: number, commit: string, overrides: Record<string, unknown> = {}) => ({
  format: RECEIPT_FORMAT,
  services: SERVICES.map((name) => ({
    name,
    image: `acr.azurecr.io/agent-sample/${name}:${imageTagOf(version, commit)}`,
    revision: `ca-${name}-x7k2--v${version}`,
  })),
  tests: [{ suite: "backend", command: "bun test", passed: 42, total: 42 }],
  ...overrides,
});
const fencedOf = (summary: unknown) =>
  JSON.parse(/^```json\n([\s\S]+)\n```$/u.exec(String(summary))![1]!);

describe("the release action, kind application: prepare in Development", () => {
  it("names version N as the run number, the release id, the image tag and the stamp, and passes the Azure ids through", async () => {
    const gh = github();
    const prepared = await prepare("development", run(), async () => "", gh.fetcher);
    // The action and impact.ai compute the same id: `rel_` and 24 hex of sha256("<owner/repo>|<commit>").
    const releaseId = applicationReleaseId(REPOSITORY, SHA);
    expect(releaseIdOf(REPOSITORY, SHA)).toBe(releaseId);
    expect(releaseId).toMatch(/^rel_[0-9a-f]{24}$/u);
    expect(prepared.outputs).toEqual({
      "client-id": IDS.AZURE_CLIENT_ID,
      "tenant-id": IDS.AZURE_TENANT_ID,
      "subscription-id": IDS.AZURE_SUBSCRIPTION_ID,
      "release-mode": "deploy",
      version: "7",
      "release-id": releaseId,
      "image-tag": "v7-1a2b3c4",
      "revision-suffix": "v7",
      "resource-attributes": `service.version=7,impact.release.id=${releaseId},impact.release.version=7,deployment.environment.name=development,cloud.provider=azure,cloud.platform=azure_container_apps`,
      "backend-image": "",
      "frontend-image": "",
    });
    // The stamp is the shared contract's, attribute by attribute.
    const stamp = Object.fromEntries(
      prepared.outputs["resource-attributes"]!.split(",").map((pair) => pair.split("=")),
    );
    expect(stamp).toEqual({
      [RELEASE_STAMP.serviceVersion]: "7",
      [RELEASE_STAMP.releaseId]: releaseId,
      [RELEASE_STAMP.releaseVersion]: "7",
      [RELEASE_STAMP.environment]: "development",
      [RELEASE_STAMP.cloudProvider]: CONTAINER_APPS_CLOUD.provider,
      [RELEASE_STAMP.cloudPlatform]: CONTAINER_APPS_CLOUD.platform,
    });
    // The containers read the release from their env, which azd passes on from the job's.
    expect(prepared.exported).toMatchObject({
      IMPACT_RELEASE_ID: releaseId,
      IMPACT_RELEASE_VERSION: "7",
      IMPACT_RELEASE_ENVIRONMENT: "development",
      IMPACT_APPLICATION_CHECK_RUN_ID: "5000",
    });
  });

  it("opens the check run impact.ai reads as in progress, with the job's own token, and impact.ai's read says releasing", async () => {
    const gh = github();
    await prepare("development", run(), async () => "", gh.fetcher);
    expect(gh.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST https://api.github.com/repos/${REPOSITORY}/check-runs`,
    ]);
    expect(gh.calls[0]!.auth).toBe("Bearer job-token");
    const opened = gh.checks.get(5000)!;
    expect(opened).toMatchObject({
      name: CHECK_NAME,
      head_sha: SHA,
      status: "in_progress",
      external_id: "impact-release:88001:1",
    });
    const attempt = fencedOf((opened.output as { summary: string }).summary);
    expect(validAttempt(attempt)).toEqual(attempt);
    // impact.ai reads this body as `releasing` (its own tests keep that reading); here the body must be a valid attempt.
    expect(attemptProblems(attempt)).toEqual([]);
  });

  it("goes on when the check cannot be opened, saying so; and stops by name without the environment's Azure ids", async () => {
    const warned: string[] = [];
    const refused = github({ refuseChecks: true });
    const prepared = await prepare(
      "development",
      run(),
      async () => "",
      refused.fetcher,
      (line) => warned.push(line),
    );
    expect(prepared.checkRunId).toBeNull();
    expect(prepared.exported).not.toHaveProperty("IMPACT_APPLICATION_CHECK_RUN_ID");
    expect(warned).toHaveLength(1);
    const gh = github();
    await expect(
      prepare("development", run({ AZURE_CLIENT_ID: "" }), async () => "", gh.fetcher),
    ).rejects.toMatchObject({ reason: "azure_client_id_missing" });
    await expect(
      prepare("development", run({ AZURE_TENANT_ID: "not-a-guid" }), async () => "", gh.fetcher),
    ).rejects.toMatchObject({ reason: "azure_tenant_id_invalid" });
    // The check was opened first, so finish can say the attempt failed.
    expect(gh.checks.size).toBe(2);
  });
});

describe("the release action, kind application: finish", () => {
  const prepared = async () => {
    const gh = github();
    const done = await prepare("development", run(), async () => "", gh.fetcher);
    return { gh, env: run(done.exported as Record<string, string>) };
  };

  it("completes the check with the confirmation, which the shared contract's strict schema accepts", async () => {
    const { gh, env } = await prepared();
    const done = await finish(
      "development",
      env,
      async () => JSON.stringify(receiptOf(7, SHA)),
      gh.fetcher,
    );
    expect(done).toEqual({ conclusion: "success", reason: null, checkRunId: 5000 });
    const check = gh.checks.get(5000)!;
    expect(check).toMatchObject({ status: "completed", conclusion: "success" });
    const confirmation = fencedOf((check.output as { summary: string }).summary);
    expect(validConfirmation(confirmation)).toEqual({
      format: APPLICATION_RELEASE_FORMAT,
      provider: "azure",
      runtime: "container-apps",
      environment: "development",
      releaseId: releaseIdOf(REPOSITORY, SHA),
      version: 7,
      sourceCommit: SHA,
      runId: 88001,
      action: "release",
      services: receiptOf(7, SHA).services,
      tests: [{ suite: "backend", command: "bun test", passed: 42, total: 42 }],
    });
    // Written in place, by the id prepare kept: one check per run.
    expect(gh.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
    expect(gh.checks.size).toBe(1);
  });

  it("fails the step and the check by name when the receipt is missing or wrong, never confirming it", async () => {
    const cases: [string, () => Promise<string>][] = [
      [
        "receipt_missing",
        async () => {
          throw Object.assign(new Error("absent"), { code: "ENOENT" });
        },
      ],
      ["receipt_unreadable", async () => "{not json"],
      ["receipt_format", async () => JSON.stringify({ ...receiptOf(7, SHA), format: "other" })],
      ["receipt_unknown_field", async () => JSON.stringify({ ...receiptOf(7, SHA), secret: "x" })],
      ["receipt_invalid:image_tag:backend", async () => JSON.stringify(receiptOf(6, SHA))],
      [
        "receipt_invalid:revision:backend",
        async () =>
          JSON.stringify(
            receiptOf(7, SHA, {
              services: SERVICES.map((name) => ({
                name,
                image: `acr.azurecr.io/x/${name}:v7-1a2b3c4`,
                revision: `ca-${name}--v6`,
              })),
            }),
          ),
      ],
      [
        "receipt_invalid:services_repeated",
        async () =>
          JSON.stringify(
            receiptOf(7, SHA, {
              services: [receiptOf(7, SHA).services[0], receiptOf(7, SHA).services[0]],
            }),
          ),
      ],
      ["receipt_invalid:tests", async () => JSON.stringify(receiptOf(7, SHA, { tests: null }))],
    ];
    for (const [reason, read] of cases) {
      const { gh, env } = await prepared();
      const done = await finish("development", env, read, gh.fetcher);
      expect(done, reason).toMatchObject({ conclusion: "failure", reason });
      const check = gh.checks.get(5000)!;
      expect(check).toMatchObject({ status: "completed", conclusion: "failure" });
      const said = fencedOf((check.output as { summary: string }).summary);
      expect(said.format).toBe(APPLICATION_ATTEMPT_FORMAT);
      expect(attemptProblems(said)).toEqual([]);
    }
  });

  it("confirms without prepare's check id by creating a completed one, and refuses an attempt that is not this run's", async () => {
    const gh = github();
    const done = await finish(
      "development",
      run(),
      async () => JSON.stringify(receiptOf(7, SHA)),
      gh.fetcher,
    );
    expect(done.conclusion).toBe("success");
    expect(gh.calls.map((call) => call.method)).toEqual(["POST"]);
    expect(gh.checks.get(5000)).toMatchObject({
      status: "completed",
      conclusion: "success",
      external_id: "impact-release:88001:1",
    });
    const { env } = await prepared();
    await expect(
      finish("development", { ...env, GITHUB_RUN_NUMBER: "8" }, async () => "{}", gh.fetcher),
    ).rejects.toMatchObject({ reason: "attempt_not_this_run" });
    await expect(
      finish(
        "development",
        {
          ...env,
          IMPACT_APPLICATION_ATTEMPT: env.IMPACT_APPLICATION_ATTEMPT!.replace('"azure"', '"aws"'),
        },
        async () => "{}",
        gh.fetcher,
      ),
    ).rejects.toMatchObject({ reason: "attempt_not_this_run" });
    await expect(finish("production", run(), async () => "{}", gh.fetcher)).rejects.toMatchObject({
      reason: "attempt_missing",
    });
  });
});

describe("the release action, kind application: prepare in Production", () => {
  const releaseId = releaseIdOf(REPOSITORY, DEV_SHA);
  const tag = imageTagOf(4, DEV_SHA);
  const pin = {
    format: PIN_FORMAT,
    action: "promote",
    version: 4,
    releaseId,
    sourceRunId: 77004,
    images: {
      backend: `acr.azurecr.io/agent-sample/backend:${tag}`,
      frontend: `acr.azurecr.io/agent-sample/frontend:${tag}`,
    },
  };
  const developmentRun = {
    id: 77004,
    run_number: 4,
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/azure-development.yml",
    head_branch: "development",
    event: "push",
    head_sha: DEV_SHA,
    repository: { full_name: REPOSITORY },
    head_repository: { full_name: REPOSITORY },
  };

  it("runs the pinned version after reading its successful Development run, and outputs the verified images", async () => {
    expect(validPin(pin)).toEqual(pin);
    const gh = github({ runs: { 77004: developmentRun } });
    const prepared = await prepare(
      "production",
      run({ GITHUB_RUN_NUMBER: "3", GITHUB_RUN_ID: "99003" }),
      async () => JSON.stringify(pin),
      gh.fetcher,
    );
    expect(prepared.attempt).toEqual({
      format: ATTEMPT_FORMAT,
      provider: "azure",
      runtime: "container-apps",
      environment: "production",
      releaseId,
      version: 4,
      sourceCommit: DEV_SHA,
      runId: 99003,
      action: "promote",
    });
    expect(prepared.outputs).toMatchObject({
      version: "4",
      "release-id": releaseId,
      "image-tag": tag,
      "backend-image": pin.images.backend,
      "frontend-image": pin.images.frontend,
    });
    expect(prepared.outputs["resource-attributes"]).toContain(
      "deployment.environment.name=production",
    );
    // Production's confirmation names the Development commit and runs no tests.
    const done = await finish(
      "production",
      run({ GITHUB_RUN_NUMBER: "3", GITHUB_RUN_ID: "99003", ...prepared.exported }),
      async () =>
        JSON.stringify({
          format: RECEIPT_FORMAT,
          services: SERVICES.map((name) => ({
            name,
            image: pin.images[name],
            revision: `ca-${name}-p--v4`,
          })),
        }),
      gh.fetcher,
    );
    expect(done.conclusion).toBe("success");
    const confirmation = fencedOf((gh.checks.get(5000)!.output as { summary: string }).summary);
    expect(validConfirmation(confirmation)).toMatchObject({
      environment: "production",
      version: 4,
      sourceCommit: DEV_SHA,
      action: "promote",
      tests: null,
    });
  });

  it("refuses a pin whose run is not a successful Development run of this repository, or whose release or images are not that run's", async () => {
    const refusal = async (runs: Record<number, unknown>, pinned: unknown = pin) => {
      const gh = github({ runs });
      try {
        await prepare("production", run(), async () => JSON.stringify(pinned), gh.fetcher);
        return "prepared";
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
    };
    expect(await refusal({})).toBe("production_run_unavailable");
    for (const changed of [
      { conclusion: "failure" },
      { run_number: 5 },
      { head_branch: "main" },
      { path: ".github/workflows/azure-production.yml" },
      { event: "workflow_dispatch" },
      { head_repository: { full_name: "fork/support-agent" } },
    ])
      expect(await refusal({ 77004: { ...developmentRun, ...changed } })).toBe(
        "production_run_not_development",
      );
    expect(await refusal({ 77004: { ...developmentRun, head_sha: "f".repeat(40) } })).toBe(
      "production_pin_release_mismatch",
    );
    expect(
      await refusal(
        { 77004: developmentRun },
        { ...pin, images: { ...pin.images, frontend: "acr.azurecr.io/x/frontend:latest" } },
      ),
    ).toBe("production_pin_image_mismatch");
    expect(await refusal({ 77004: developmentRun }, { ...pin, extra: 1 })).toBe(
      "production_pin_invalid",
    );
    expect(() => validatePin({ ...pin, format: "impact-agent-production/v1" })).toThrow();
  });
});

describe("the action's formats are the shared contract's", () => {
  const sample = {
    format: RELEASE_FORMAT,
    provider: "azure",
    runtime: "container-apps",
    environment: "development",
    releaseId: releaseIdOf(REPOSITORY, SHA),
    version: 7,
    sourceCommit: SHA,
    runId: 88001,
    action: "release",
    services: receiptOf(7, SHA).services,
    tests: [{ suite: "backend", command: "bun test", passed: 42, total: 42 }],
  };
  it("names the same formats, runtime and services", () => {
    expect(RELEASE_FORMAT).toBe(APPLICATION_RELEASE_FORMAT);
    expect(ATTEMPT_FORMAT).toBe(APPLICATION_ATTEMPT_FORMAT);
    expect(PIN_FORMAT).toBe(APPLICATION_PIN_FORMAT);
    expect([...SERVICES]).toEqual(["backend", "frontend"]);
    expect(RUNTIME).toEqual({
      provider: "azure",
      runtime: "container-apps",
      cloudPlatform: CONTAINER_APPS_CLOUD.platform,
    });
  });

  it("accepts and refuses exactly what impact.ai's strict schemas accept and refuse", () => {
    const variants: unknown[] = [
      sample,
      { ...sample, tests: null },
      { ...sample, tests: [] },
      { ...sample, services: sample.services.slice(0, 1) },
      { ...sample, services: [] },
      { ...sample, services: [...sample.services, sample.services[0]] },
      { ...sample, extra: true },
      { ...sample, format: "impact-application-release/v2" },
      { ...sample, provider: "" },
      { ...sample, provider: "a".repeat(41) },
      { ...sample, environment: "staging" },
      { ...sample, releaseId: "rel_123" },
      { ...sample, version: 0 },
      { ...sample, version: 1.5 },
      { ...sample, version: 10_000_001 },
      { ...sample, sourceCommit: SHA.toUpperCase() },
      { ...sample, runId: 0 },
      { ...sample, action: "deploy" },
      { ...sample, tests: undefined },
      { ...sample, services: [{ ...sample.services[0], name: "worker" }] },
      { ...sample, services: [{ ...sample.services[0], revision: "Upper--v7" }] },
      { ...sample, services: [{ ...sample.services[0], image: "" }] },
      { ...sample, services: [{ ...sample.services[0], extra: 1 }] },
      { ...sample, tests: [{ suite: "Backend", command: "x", passed: 1, total: 1 }] },
      { ...sample, tests: [{ suite: "backend", command: "", passed: 1, total: 1 }] },
      { ...sample, tests: [{ suite: "backend", command: "x", passed: -1, total: 1 }] },
      { ...sample, tests: Array.from({ length: 11 }, () => sample.tests[0]) },
      null,
      [],
      "text",
    ];
    // The verdicts the service's own schemas gave each of these when this action took them over: accepted or refused.
    const accepted = ACCEPTED_CONFIRMATIONS;
    expect(variants.map((value) => confirmationProblems(value).length === 0)).toEqual(accepted);
    const { services: _s, tests: _t, ...attempt } = { ...sample, format: ATTEMPT_FORMAT };
    expect(
      [attempt, { ...attempt, services: [] }, { ...attempt, version: "7" }].map(
        (value) => attemptProblems(value).length === 0,
      ),
    ).toEqual(ACCEPTED_ATTEMPTS);
    expect(resourceAttributes(sample as unknown as Attempt)).not.toContain("service.name");
  });
});

describe("the scripts load as the job loads them", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const each of scratch.splice(0)) rmSync(each, { recursive: true, force: true });
  });

  it("runs prepare and finish under Node's own type stripping, writing the step's outputs and environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "application-action-"));
    scratch.push(dir);
    const output = join(dir, "output");
    const env = join(dir, "env");
    writeFileSync(output, "");
    writeFileSync(env, "");
    // No token: the check cannot be opened, which prepare says and goes on; nothing leaves this machine.
    const base = { ...process.env, ...run({ GH_TOKEN: "" }), GITHUB_WORKSPACE: dir };
    const prepared = spawnSync(
      process.execPath,
      [SCRIPT, "prepare", "--environment", "development"],
      {
        env: { ...base, GITHUB_OUTPUT: output, GITHUB_ENV: env },
        encoding: "utf8",
      },
    );
    expect(prepared.status, prepared.stderr).toBe(0);
    expect(prepared.stdout).toContain("::warning::");
    expect(readFileSync(output, "utf8")).toContain("image-tag=v7-1a2b3c4\n");
    expect(readFileSync(output, "utf8")).toContain(`client-id=${IDS.AZURE_CLIENT_ID}\n`);
    expect(readFileSync(env, "utf8")).toContain("IMPACT_RELEASE_VERSION=7\n");
    const finished = spawnSync(
      process.execPath,
      [SCRIPT, "finish", "--environment", "development"],
      {
        env: base,
        encoding: "utf8",
      },
    );
    // No receipt and no token: the step fails, naming only its own reason.
    expect(finished.status).toBe(1);
    expect(finished.stderr).toBe("application release failed: github_token_missing\n");
    const wrong = spawnSync(process.execPath, [SCRIPT, "deploy", "--environment", "development"], {
      env: base,
      encoding: "utf8",
    });
    expect(wrong.stderr).toBe("application release failed: arguments\n");
  });
});

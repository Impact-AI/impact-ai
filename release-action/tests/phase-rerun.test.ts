// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as azurePhase from "../scripts/phase.js";

// GitHub's Re-run works after a release that provably never started a write, and stays reconciliation-only after any
// attempt that may have. The phase artifact is the first witness; when it cannot be downloaded, GitHub's own record of the
// earlier attempts' jobs (the full-deploy step "skipped" = never started) is the second. Found by the first real release of a customer repository, 19 Nov 2026.
const root = resolve(import.meta.dirname, "..");
const FULL = "Deploy and verify one immutable version";
const RECONCILE = "Reconcile an earlier attempt without writing a version";
type Conclusion = string | null;
type Steps = readonly (readonly [string, Conclusion])[];
const jobs = (
  attempt: number,
  steps: Steps,
  over: Record<string, unknown> = {},
  more: Record<string, unknown>[] = [],
) => ({
  total_count: 1 + more.length,
  jobs: [
    {
      name: "deploy",
      run_attempt: attempt,
      status: "completed",
      conclusion: "failure",
      steps: steps.map(([name, conclusion], index) => ({
        name,
        number: index + 1,
        status: conclusion === null ? "in_progress" : "completed",
        conclusion,
      })),
      ...over,
    },
    ...more,
  ],
});
// What GitHub recorded on 19 Nov for the first attempt: failed at the inspect step, so the deploy step never started.
const failedBeforeDeploy: Steps = [
  ["Set up job", "success"],
  ["Preserve a conservative phase before any provider authority", "success"],
  ["Inspect the exact merged definition before obtaining Azure authority", "failure"],
  ["Run azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906", "skipped"],
  [FULL, "skipped"],
  [RECONCILE, "skipped"],
  ["Retain content-free attempt phase and check evidence", "success"],
];
// The second attempt: the artifact was gone, so the step ran in reconcile mode and found nothing.
const reconciledAndFoundNothing: Steps = [
  ["Set up job", "success"],
  ["Preserve a conservative phase before any provider authority", "success"],
  ["Run azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906", "success"],
  [FULL, "skipped"],
  [RECONCILE, "failure"],
  ["Retain content-free attempt phase and check evidence", "success"],
];
const withFull = (conclusion: Conclusion): Steps =>
  failedBeforeDeploy.map(([name, was]) => [name, name === FULL ? conclusion : was] as const);

const env = (attempt: number, over: Record<string, string | undefined> = {}) => ({
  GH_TOKEN: "token-value",
  GITHUB_REPOSITORY: "customer/agent",
  GITHUB_RUN_ID: "44587666242",
  GITHUB_RUN_ATTEMPT: String(attempt),
  GITHUB_SHA: "c".repeat(40),
  GITHUB_JOB: "deploy",
  IMPACT_FULL_DEPLOY_STEP: FULL,
  ...over,
});
/** A fetch that answers each attempt's jobs page from a map; a number is an HTTP status. */
const github = (attempts: Record<number, unknown>) => {
  const urls: string[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const text = String(url);
    urls.push(text);
    const attempt = Number(/\/attempts\/([0-9]+)\/jobs/u.exec(text)?.[1]);
    const answer = attempts[attempt];
    if (answer instanceof Error) throw answer;
    if (typeof answer === "number") return new Response("{}", { status: answer });
    return new Response(JSON.stringify(answer ?? {}), { status: answer === undefined ? 404 : 200 });
  });
  return { fetcher: fetcher as unknown as typeof fetch, urls, calls: fetcher };
};
const noWait = async () => {};
/** A GitHub Actions expression, spelled so no source linter takes it for a stray template placeholder. */
const expression = (inner: string) => `$\u007b{ ${inner} }}`;

describe("re-run after a release that never wrote", () => {
  const phase = azurePhase;
  it("deploys again when every earlier attempt skipped the full-deploy step, the 19 Nov shape included", async () => {
    const one = github({ 1: jobs(1, failedBeforeDeploy) });
    await expect(phase.earlierAttemptsNeverWrote(env(2), one.fetcher, noWait)).resolves.toBe(true);
    expect(one.urls).toEqual([
      "https://api.github.com/repos/customer/agent/actions/runs/44587666242/attempts/1/jobs?per_page=100",
    ]);
    const three = github({
      1: jobs(1, failedBeforeDeploy),
      2: jobs(2, reconciledAndFoundNothing),
    });
    // The reconcile step of attempt 2 ran and failed; it is not a full-deploy step and does not by itself make the run uncertain.
    await expect(phase.earlierAttemptsNeverWrote(env(3), three.fetcher, noWait)).resolves.toBe(
      true,
    );
    expect(three.urls.map((url) => /attempts\/([0-9]+)/u.exec(url)?.[1])).toEqual(["1", "2"]);
    expect(three.calls.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: "Bearer token-value" },
      redirect: "error",
    });
  });

  it.each([
    ["failure", "failure"],
    ["success", "success"],
    ["cancelled", "cancelled"],
    ["still running or unrecorded", null],
  ] as const)("stays reconciliation-only when the full-deploy step %s", async (_label, value) => {
    const api = github({ 1: jobs(1, withFull(value)) });
    await expect(phase.earlierAttemptsNeverWrote(env(2), api.fetcher, noWait)).resolves.toBe(false);
  });

  it("stays reconciliation-only when any one of several earlier attempts may have written", async () => {
    const api = github({
      1: jobs(1, failedBeforeDeploy),
      2: jobs(2, withFull("failure")),
      3: jobs(3, reconciledAndFoundNothing),
    });
    await expect(phase.earlierAttemptsNeverWrote(env(4), api.fetcher, noWait)).resolves.toBe(false);
  });

  it("stays reconciliation-only on any doubt", async () => {
    const good = jobs(1, failedBeforeDeploy);
    const cases: [string, Record<string, string | undefined>, Record<number, unknown>][] = [
      ["no token", { GH_TOKEN: undefined }, { 1: good }],
      ["an empty token", { GH_TOKEN: "" }, { 1: good }],
      ["no step name to look for", { IMPACT_FULL_DEPLOY_STEP: undefined }, { 1: good }],
      ["a renamed step", { IMPACT_FULL_DEPLOY_STEP: "Deploy" }, { 1: good }],
      ["another job's name", { GITHUB_JOB: "release" }, { 1: good }],
      ["a repository that is not owner/name", { GITHUB_REPOSITORY: "customer" }, { 1: good }],
      ["a run id that is not a number", { GITHUB_RUN_ID: "../x" }, { 1: good }],
      [
        "an API address that is not https",
        { GITHUB_API_URL: "http://api.example.test" },
        { 1: good },
      ],
      ["no earlier attempt to read (attempt 1)", { GITHUB_RUN_ATTEMPT: "1" }, {}],
      ["a missing attempt record", {}, {}],
      ["an HTTP 403", {}, { 1: 403 }],
      ["an HTTP 404", {}, { 1: 404 }],
      ["a network error", {}, { 1: new TypeError("fetch failed") }],
      ["a body that is not a jobs list", {}, { 1: { message: "ok" } }],
      ["a jobs list cut short (more jobs than returned)", {}, { 1: { ...good, total_count: 101 } }],
      ["no job of that name", {}, { 1: jobs(1, failedBeforeDeploy, { name: "other" }) }],
      [
        "two jobs of that name",
        {},
        { 1: jobs(1, failedBeforeDeploy, {}, [{ ...(good.jobs[0] as object) }]) },
      ],
      ["a job of another attempt", {}, { 1: jobs(7, failedBeforeDeploy) }],
      ["a job still running", {}, { 1: jobs(1, failedBeforeDeploy, { status: "in_progress" }) }],
      ["a job with no steps", {}, { 1: jobs(1, []) }],
      ["the step twice", {}, { 1: jobs(1, [...failedBeforeDeploy, [FULL, "failure"]] as Steps) }],
      [
        "the step missing",
        {},
        {
          1: jobs(
            1,
            failedBeforeDeploy.filter(([name]) => name !== FULL),
          ),
        },
      ],
    ];
    for (const [label, over, attempts] of cases) {
      const attempt = Number(over.GITHUB_RUN_ATTEMPT ?? 2);
      const api = github(attempts);
      expect(
        await phase.earlierAttemptsNeverWrote(env(attempt, over), api.fetcher, noWait),
        label,
      ).toBe(false);
    }
  });

  it("retries a server error, then gives up as doubt", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      return calls < 3
        ? new Response("{}", { status: 502 })
        : new Response(JSON.stringify(jobs(1, failedBeforeDeploy)), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(phase.earlierAttemptsNeverWrote(env(2), flaky, noWait)).resolves.toBe(true);
    expect(calls).toBe(3);
    const down = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    await expect(phase.earlierAttemptsNeverWrote(env(2), down, noWait)).resolves.toBe(false);
  });

  it("never reads a client error twice", async () => {
    const api = github({ 1: 403 });
    await phase.earlierAttemptsNeverWrote(env(2), api.fetcher, noWait);
    expect(api.urls).toHaveLength(1);
  });

  it("a record this action wrote is valid whatever run it names; anything else is not", () => {
    const record = phase.phaseRecord("prewrite", {
      GITHUB_RUN_ID: "1",
      GITHUB_SHA: "a",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(phase.isPhaseRecord(record)).toBe(true);
    for (const bad of [
      undefined,
      null,
      "prewrite",
      [],
      {},
      { ...record, format: "other" },
      { ...record, phase: "done" },
      { ...record, runAttempt: "1" },
      { ...record, runId: 1 },
    ])
      expect(phase.isPhaseRecord(bad)).toBe(false);
  });

  it("a step's declared mode can narrow what the files allow, never widen it", () => {
    // No declaration (local use): the files decide.
    expect(phase.releaseMode(undefined, false)).toBe(false);
    expect(phase.releaseMode(undefined, true)).toBe(true);
    // Declared reconcile never writes, even if the files would allow it.
    expect(phase.releaseMode("reconcile", false)).toBe(true);
    expect(phase.releaseMode("reconcile", true)).toBe(true);
    expect(phase.releaseMode("deploy", false)).toBe(false);
    // A deploy step that the files hold to reconcile refuses instead of silently reconciling inside the full-deploy step.
    expect(() => phase.releaseMode("deploy", true)).toThrow("release_mode");
    expect(() => phase.releaseMode("both", false)).toThrow("release_mode");
    // In GitHub Actions a missing declaration is a refusal.
    expect(() => phase.releaseMode(undefined, false, true)).toThrow("release_mode");
    expect(() => phase.releaseMode("", true, true)).toThrow("release_mode");
  });
});

describe("phase.ts init as the workflow runs it", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const run = (
    _starter: "azure",
    attempt: number,
    options: {
      jobs?: Record<number, unknown>;
      previous?: unknown;
      token?: boolean;
    } = {},
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "phase-"));
    roots.push(dir);
    // A stand-in for GitHub's API, preloaded into the real process: it answers from a map and records what it was asked.
    writeFileSync(
      join(dir, "stub.mjs"),
      `import { appendFileSync } from "node:fs";
const pages = JSON.parse(process.env.STUB_JOBS ?? "{}");
globalThis.fetch = async (url) => {
  appendFileSync(process.env.STUB_LOG, String(url) + "\\n");
  const page = pages[/attempts\\/([0-9]+)\\//.exec(String(url))?.[1]];
  return new Response(JSON.stringify(page ?? {}), { status: page === undefined ? 404 : 200 });
};
`,
    );
    if (options.previous !== undefined) {
      mkdirSync(join(dir, "previous-phase"));
      writeFileSync(join(dir, "previous-phase", "phase.json"), JSON.stringify(options.previous));
    }
    const output = join(dir, "github-output.txt");
    const result = execFileSync(
      process.execPath,
      ["--import", join(dir, "stub.mjs"), join(root, "scripts/phase.ts"), "init"],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          ...env(attempt, {
            GH_TOKEN: options.token === false ? undefined : "token-value",
          }),
          GITHUB_OUTPUT: output,
          STUB_JOBS: JSON.stringify(options.jobs ?? {}),
          STUB_LOG: join(dir, "asked.txt"),
        },
      },
    );
    const read = (path: string) =>
      existsSync(join(dir, path)) ? JSON.parse(readFileSync(join(dir, path), "utf8")) : undefined;
    return {
      stdout: result,
      mode: /^mode=(.*)$/mu.exec(readFileSync(output, "utf8"))?.[1],
      out: read("out/phase.json"),
      previous: read("previous-phase/phase.json"),
      asked: existsSync(join(dir, "asked.txt"))
        ? readFileSync(join(dir, "asked.txt"), "utf8").trim().split("\n")
        : [],
    };
  };

  it(
    "the first attempt deploys and asks GitHub nothing",
    () => {
      const starter = "azure" as const;
      const result = run(starter, 1);
      expect(result.mode).toBe("deploy");
      expect(result.out).toMatchObject({ phase: "prewrite", runAttempt: 1 });
      expect(result.asked).toEqual([]);
    },
  );

  it(
    "the 19 Nov shape (artifact gone, attempt 1 failed before deploy) re-runs as a deploy, and release.ts reads the same answer",
    async () => {
      const starter = "azure" as const;
      const phase = azurePhase;
      const result = run(starter, 2, { jobs: { 1: jobs(1, failedBeforeDeploy) } });
      expect(result.mode).toBe("deploy");
      expect(result.out).toMatchObject({ phase: "prewrite", runAttempt: 2 });
      // The synthetic record names attempt 1 of this run and commit, so release.ts's own reading (reconcileOnly) agrees.
      expect(result.previous).toMatchObject({
        phase: "prewrite",
        runAttempt: 1,
        runId: "44587666242",
        workflowCommit: "c".repeat(40),
      });
      expect(
        phase.reconcileOnly(2, result.previous, {
          runId: "44587666242",
          workflowCommit: "c".repeat(40),
        }),
      ).toBe(false);
      expect(result.stdout).toContain("deploy");
      // And attempt 3, after an attempt 2 that reconciled and found nothing, deploys too.
      const third = run(starter, 3, {
        jobs: { 1: jobs(1, failedBeforeDeploy), 2: jobs(2, reconciledAndFoundNothing) },
      });
      expect(third.mode).toBe("deploy");
    },
  );

  it(
    "an attempt whose deploy step ran stays reconciliation-only, and so does every later one",
    () => {
      const starter = "azure" as const;
      const ran = run(starter, 2, { jobs: { 1: jobs(1, withFull("failure")) } });
      expect(ran.mode).toBe("reconcile");
      expect(ran.out).toMatchObject({ phase: "version_write_started", runAttempt: 2 });
      expect(ran.previous).toBeUndefined();
      // Attempt 2's own record (artifact available) says version_write_started: no API call, still reconcile.
      const later = run(starter, 3, {
        previous: ran.out,
        jobs: { 1: jobs(1, withFull("failure")) },
      });
      expect(later.mode).toBe("reconcile");
      expect(later.asked).toEqual([]);
      // Attempt 2's artifact lost too: attempt 1's step still shows the doubt.
      const lost = run(starter, 3, {
        jobs: { 1: jobs(1, withFull("failure")), 2: jobs(2, reconciledAndFoundNothing) },
      });
      expect(lost.mode).toBe("reconcile");
    },
  );

  it(
    "no token, an unreachable record or a corrupt artifact is reconciliation-only",
    () => {
      const starter = "azure" as const;
      expect(run(starter, 2, { token: false, jobs: { 1: jobs(1, failedBeforeDeploy) } }).mode).toBe(
        "reconcile",
      );
      expect(run(starter, 2).mode).toBe("reconcile");
      const corrupt = run(starter, 2, { previous: "not a record" });
      expect(corrupt.mode).toBe("reconcile");
    },
  );

  it(
    "a valid artifact is believed without asking GitHub, whichever way it points",
    () => {
      const starter = "azure" as const;
      const record = (phase: string, runAttempt = 1) => ({
        format: "impact-agent-release-phase/v1",
        runId: "44587666242",
        runAttempt,
        workflowCommit: "c".repeat(40),
        phase,
      });
      const open = run(starter, 2, { previous: record("prewrite") });
      expect(open.mode).toBe("deploy");
      expect(open.asked).toEqual([]);
      for (const phase of ["version_write_started", "version_write_confirmed"]) {
        const closed = run(starter, 2, {
          previous: record(phase),
          jobs: { 1: jobs(1, failedBeforeDeploy) },
        });
        expect(closed.mode, phase).toBe("reconcile");
        expect(closed.asked, phase).toEqual([]);
      }
      // A well-formed record of another attempt or run is not a proof of anything, and GitHub is not asked to overrule it.
      const foreign = run(starter, 3, {
        previous: record("prewrite", 1),
        jobs: { 1: jobs(1, failedBeforeDeploy), 2: jobs(2, reconciledAndFoundNothing) },
      });
      expect(foreign.mode).toBe("reconcile");
      expect(foreign.asked).toEqual([]);
    },
  );
});

describe("the action keeps the two modes apart", () => {
  // What GitHub's job record names is the customer's own deploy step, so the caller's two steps decide the mode and the
  // action holds one release step per environment. These read the action's side of that.
  const action = readFileSync(join(root, "action.yml"), "utf8");
  const actionSteps = action
    .split(/^ {4}- /mu)
    .slice(1)
    .map((raw) => ({ raw, name: /^name: (.*)$/mu.exec(raw)?.[1] }));
  const FULL = {
    development: "Deploy and verify one immutable version",
    production: "Apply only the reviewed Production release or rollback",
  } as const;

  it("prepare reads GitHub's job record with the job's token and watches for the caller's deploy step by name", () => {
    const init = actionSteps.find(
      (step) => step.name === "Preserve a conservative phase before any provider authority",
    );
    expect(init?.raw).toContain("id: phase");
    expect(init?.raw).toContain(`GH_TOKEN: ${expression("github.token")}`);
    expect(init?.raw).toContain('run: node "$ACTION_PATH/scripts/phase.ts" init');
    expect(init?.raw).toContain("if: inputs.mode == 'prepare'");
    for (const name of Object.values(FULL)) expect(init?.raw).toContain(name);
  });

  it("every call that can write a version is the one release step of its environment, in the two modes after the login", () => {
    const writers = actionSteps.filter((step) =>
      /scripts\/release\.ts"[^\n]*--source-commit/u.test(step.raw),
    );
    expect(writers).toHaveLength(2);
    for (const step of writers) {
      expect(step.raw).toContain(`IMPACT_RELEASE_MODE: ${expression("inputs.mode")}`);
      expect(step.raw).toContain(
        "if: (inputs.mode == 'deploy' || inputs.mode == 'reconcile') && inputs.environment == ",
      );
    }
    const at = (needle: string) => action.indexOf(needle);
    expect(at("Release the reviewed pin in Production")).toBeLessThan(
      at("Retain the verified source bundle"),
    );
    expect(at("Retain the verified source bundle")).toBeLessThan(
      at("Publish the content-free exact release confirmation"),
    );
    const retained = actionSteps.find((step) =>
      step.raw.includes(`-attempt-${expression("github.run_attempt")}`),
    );
    expect(retained?.raw).toContain("if: always() && inputs.mode == 'finish'");
  });

  it("release.ts takes its mode from the workflow step through releaseMode, and requires it in GitHub Actions", () => {
    const text = readFileSync(join(root, "scripts/release.ts"), "utf8");
    expect(text).toMatch(/const \{[^}]*\breleaseMode\b[^}]*\} = await import\("\.\/phase\.ts"\)/u);
    const call = /const resumeOnly = releaseMode\(([\s\S]*?)\n {2}\);/u.exec(text)?.[1] ?? "";
    expect(call).toContain("process.env.IMPACT_RELEASE_MODE");
    expect(call).toContain("reconcileOnly(");
    expect(call).toContain('process.env.GITHUB_ACTIONS === "true" && action !== "verify"');
    // The old, mode-blind call is gone: nothing else computes resumeOnly.
    expect(text.match(/resumeOnly = /gu)).toHaveLength(1);
    expect(text).toContain("release_mode");
  });
});

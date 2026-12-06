// SPDX-License-Identifier: Apache-2.0

/**
 * Content-free durable attempt phase. Unknown version writes remain unknown across reruns.
 *
 * `init` also decides, once, how this attempt may run and tells the workflow: `mode=deploy` (a version may be written) or
 * `mode=reconcile` (read and adopt only). The workflow has one step per mode, so a step's conclusion in GitHub's own
 * record of an earlier attempt says whether that attempt could have written: the full-deploy step "skipped" means it
 * never started. That record is the second witness when the previous attempt's phase artifact cannot be downloaded.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
export interface Phase {
  format: "impact-agent-release-phase/v1";
  runId: string;
  runAttempt: number;
  workflowCommit: string;
  phase: "prewrite" | "version_write_started" | "version_write_confirmed";
}
export type Mode = "deploy" | "reconcile";
const PHASES = ["prewrite", "version_write_started", "version_write_confirmed"];
/** A record this starter wrote: right format and field types, whatever run or attempt it names. */
export function isPhaseRecord(value: unknown): value is Phase {
  const record = value as Partial<Phase> | null | undefined;
  return (
    typeof record === "object" &&
    record !== null &&
    record.format === "impact-agent-release-phase/v1" &&
    typeof record.runId === "string" &&
    typeof record.workflowCommit === "string" &&
    Number.isSafeInteger(record.runAttempt) &&
    typeof record.phase === "string" &&
    PHASES.includes(record.phase)
  );
}
export function reconcileOnly(
  attempt: number,
  previous: unknown,
  identity: { runId: string; workflowCommit: string },
) {
  if (attempt === 1) return false;
  const prior = previous as Phase | undefined;
  return !(
    prior?.format === "impact-agent-release-phase/v1" &&
    prior.phase === "prewrite" &&
    prior.runId === identity.runId &&
    prior.workflowCommit === identity.workflowCommit &&
    prior.runAttempt === attempt - 1
  );
}
/**
 * Whether this release step is reconciliation-only. The workflow's step names its mode (`IMPACT_RELEASE_MODE`) and GitHub
 * records which step ran, so the name must be true: a step declared `reconcile` never writes a version, and one declared
 * `deploy` refuses when the phase files say reconcile (the two can never disagree). In GitHub Actions the mode is required.
 */
export function releaseMode(
  declared: string | undefined,
  filesSayReconcile: boolean,
  required = false,
): boolean {
  if (declared === undefined || declared === "") {
    if (required) throw new Error("release_mode");
    return filesSayReconcile;
  }
  if (declared !== "deploy" && declared !== "reconcile") throw new Error("release_mode");
  if (declared === "deploy" && filesSayReconcile) throw new Error("release_mode");
  return filesSayReconcile || declared === "reconcile";
}
export function phaseRecord(
  phase: Phase["phase"],
  env: Record<string, string | undefined> = process.env,
): Phase {
  const runId = env.GITHUB_RUN_ID ?? "local";
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT ?? "1");
  const workflowCommit = env.GITHUB_SHA ?? "local";
  return { format: "impact-agent-release-phase/v1", runId, runAttempt, workflowCommit, phase };
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * One page of GitHub's jobs for a run attempt says the full-deploy step never started. Anything short of exactly that is
 * "not shown": a failed, cancelled, running or successful step, a step or job that is missing, renamed or twice there,
 * a job from another attempt, or a list that is not the whole one.
 */
export function stepNeverStarted(
  page: unknown,
  want: { attempt: number; job: string; step: string },
): boolean {
  if (!object(page) || !Array.isArray(page.jobs)) return false;
  if (!Number.isSafeInteger(page.total_count) || page.jobs.length !== page.total_count)
    return false;
  const jobs = page.jobs.filter((job) => object(job) && job.name === want.job);
  const job = jobs[0];
  if (jobs.length !== 1 || !object(job)) return false;
  if (job.run_attempt !== want.attempt || job.status !== "completed" || !Array.isArray(job.steps))
    return false;
  const steps = job.steps.filter((step) => object(step) && step.name === want.step);
  const step = steps[0];
  return (
    steps.length === 1 &&
    object(step) &&
    step.status === "completed" &&
    step.conclusion === "skipped"
  );
}
/**
 * True only when GitHub's record of every earlier attempt shows the full-deploy step skipped, so none of them can have
 * started a version write. Any doubt (no token, an unreadable or partial answer, a missing step) is false: the caller
 * then stays reconciliation-only. It never throws.
 */
export async function earlierAttemptsNeverWrote(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<boolean> {
  try {
    const token = env.GH_TOKEN;
    const repository = env.GITHUB_REPOSITORY ?? "";
    const runId = env.GITHUB_RUN_ID ?? "";
    const api = env.GITHUB_API_URL ?? "https://api.github.com";
    const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? "");
    const job = env.GITHUB_JOB ?? "";
    const step = env.IMPACT_FULL_DEPLOY_STEP ?? "";
    if (!token || !job || !step) return false;
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repository) || !/^[0-9]+$/u.test(runId)) return false;
    if (!api.startsWith("https://")) return false;
    if (!Number.isSafeInteger(attempt) || attempt < 2 || attempt > 100) return false;
    for (let earlier = 1; earlier < attempt; earlier++) {
      const url = `${api.replace(/\/+$/u, "")}/repos/${repository}/actions/runs/${runId}/attempts/${earlier}/jobs?per_page=100`;
      let page: unknown;
      for (let tries = 1; ; tries++) {
        try {
          const response = await fetcher(url, {
            headers: {
              accept: "application/vnd.github+json",
              authorization: `Bearer ${token}`,
              "user-agent": "impact-agent-release-starter",
              "x-github-api-version": "2022-11-28",
            },
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
          });
          if (response.ok) {
            page = await response.json();
            break;
          }
          if (response.status < 500 && response.status !== 429) return false;
        } catch {
          /* A network failure is retried, then treated as doubt. */
        }
        if (tries >= 3) return false;
        await sleep(1_000 * tries);
      }
      if (!stepNeverStarted(page, { attempt: earlier, job, step })) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? "1");
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("attempt");
  if (process.argv[2] === "previous") {
    await appendFile(process.env.GITHUB_OUTPUT ?? "phase-output.txt", `previous=${attempt - 1}\n`);
    return;
  }
  let previous: unknown;
  try {
    previous = JSON.parse(await readFile("previous-phase/phase.json", "utf8"));
  } catch {
    /* Missing state is uncertain. */
  }
  let proven = false;
  if (attempt > 1 && !isPhaseRecord(previous) && (await earlierAttemptsNeverWrote())) {
    // GitHub shows no earlier attempt started a write: say so in the one place the release step also reads.
    previous = phaseRecord("prewrite", {
      ...process.env,
      GITHUB_RUN_ATTEMPT: String(attempt - 1),
    });
    await mkdir("previous-phase", { recursive: true });
    await writeFile("previous-phase/phase.json", `${JSON.stringify(previous)}\n`, { mode: 0o600 });
    proven = true;
  }
  const only = reconcileOnly(attempt, previous, {
    runId: process.env.GITHUB_RUN_ID ?? "local",
    workflowCommit: process.env.GITHUB_SHA ?? "local",
  });
  const mode: Mode = only ? "reconcile" : "deploy";
  await mkdir("out", { recursive: true });
  await writeFile(
    "out/phase.json",
    `${JSON.stringify(phaseRecord(only ? "version_write_started" : "prewrite"))}\n`,
    { mode: 0o600 },
  );
  await appendFile(process.env.GITHUB_OUTPUT ?? "phase-output.txt", `mode=${mode}\n`);
  process.stdout.write(
    `attempt ${attempt}: ${mode}${proven ? " (no earlier attempt started a write, from GitHub's job record)" : ""}\n`,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(() => {
    process.stderr.write("attempt_phase_unavailable\n");
    process.exitCode = 1;
  });

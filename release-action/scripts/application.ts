// SPDX-License-Identifier: Apache-2.0

/**
 * The release steps of an application made from Agent on Azure 0.2.0, which the
 * release action runs with `kind: application`. The customer's own workflow builds both images, runs `azd provision` and
 * `azd deploy` (Development) or deploys the pinned images (Production), and runs the application's own tests. These steps
 * only name the release and say what was deployed:
 *
 *   prepare  names the version (the Development workflow's run number, or the Production pin's), the release id, the image
 *            tag and the span stamp; passes the environment's Azure ids (its GitHub variables, which `azd pipeline config`
 *            sets) through for azure/login; and opens the check run `impact.ai / release confirmed` on the run's commit as
 *            in progress, so impact.ai can say which version is being released.
 *   finish   reads `out/application-receipt.json`, which the workflow wrote (each service's image and Container Apps
 *            revision, from `az containerapp show`, and the test counts), and completes that check run with the
 *            confirmation as fenced JSON. A missing or wrong receipt completes it as failed, and the step fails.
 *
 * impact.ai holds no release credential: the check run is written with the job's own GitHub token and read through
 * impact.ai's App. The formats are the ones impact.ai's service reads, which this file cannot import
 * (the action ships no dependencies); `tests/application.test.ts` keeps the formats fixed.
 * Node 26 under type stripping, no dependencies. Nothing here is secret, and nothing secret is printed.
 */
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CHECK_NAME = "impact.ai / release confirmed";
export const RELEASE_FORMAT = "impact-application-release/v1";
export const ATTEMPT_FORMAT = "impact-application-attempt/v1";
export const RECEIPT_FORMAT = "impact-application-receipt/v1";
export const PIN_FORMAT = "impact-application-production/v1";
export const PIN_PATH = "releases/production.json";
export const RECEIPT_PATH = "out/application-receipt.json";
export const DEVELOPMENT_WORKFLOW = ".github/workflows/azure-development.yml";
/** The one runtime an application release names, and what its spans say for `cloud.provider` and `cloud.platform`. */
export const RUNTIME = Object.freeze({
  provider: "azure",
  runtime: "container-apps",
  cloudPlatform: "azure_container_apps",
});
export const SERVICES = Object.freeze(["backend", "frontend"] as const);
const API = "https://api.github.com";
const API_VERSION = "2026-03-10";

export type Environment = "development" | "production";
export type Service = (typeof SERVICES)[number];
/** What one run releases, named before anything is deployed: the check run's summary while it runs and when it fails. */
export interface Attempt {
  format: typeof ATTEMPT_FORMAT;
  provider: string;
  runtime: string;
  environment: Environment;
  releaseId: string;
  version: number;
  sourceCommit: string;
  runId: number;
  action: "release" | "promote" | "rollback";
}
export interface TestSuite {
  suite: string;
  command: string;
  passed: number;
  total: number;
}
export interface Confirmation extends Omit<Attempt, "format"> {
  format: typeof RELEASE_FORMAT;
  services: { name: Service; image: string; revision: string }[];
  tests: TestSuite[] | null;
}
export interface ProductionPin {
  format: typeof PIN_FORMAT;
  action: "promote" | "rollback";
  version: number;
  releaseId: string;
  sourceRunId: number;
  images: { backend: string; frontend: string };
}
/** The run this job is, from GitHub's own variables. */
export interface RunContext {
  repository: string;
  sha: string;
  runId: number;
  runNumber: number;
  runAttempt: number;
  token: string;
}

export class ApplicationFailure extends Error {
  // An explicit field, not a parameter property: Node's type stripping, which runs this file in the workflow, does not transform it.
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const RELEASE_ID = /^rel_[0-9a-f]{24}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const REVISION = /^[a-z0-9][a-z0-9-]{0,99}$/u;
const SUITE = /^[a-z][a-z0-9-]{0,39}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const text = (value: unknown, min: number, max: number) =>
  typeof value === "string" && value.length >= min && value.length <= max;
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** The release id: the same for Development and Production, as it names the repository and the commit the images came from. */
export const releaseIdOf = (repository: string, sourceCommit: string) =>
  `rel_${createHash("sha256").update(`${repository}|${sourceCommit}`).digest("hex").slice(0, 24)}`;
/** The image tag both services are built and deployed with: `v<version>-<short commit>`. */
export const imageTagOf = (version: number, sourceCommit: string) =>
  `v${version}-${sourceCommit.slice(0, 7)}`;
/** The Container Apps revision suffix of a version. */
export const revisionSuffixOf = (version: number) => `v${version}`;

/**
 * The stamp every span of both services carries, as OTEL_RESOURCE_ATTRIBUTES writes it. `service.name` is each service's
 * own and `impact.release.revision` is read at run time from CONTAINER_APP_REVISION, so neither is here.
 */
export function resourceAttributes(
  attempt: Pick<Attempt, "version" | "releaseId" | "environment">,
) {
  return [
    `service.version=${attempt.version}`,
    `impact.release.id=${attempt.releaseId}`,
    `impact.release.version=${attempt.version}`,
    `deployment.environment.name=${attempt.environment}`,
    `cloud.provider=${RUNTIME.provider}`,
    `cloud.platform=${RUNTIME.cloudPlatform}`,
  ].join(",");
}

/** This run, from GitHub's variables; anything not of its shape is refused by name. */
export function runContext(env: Record<string, string | undefined>): RunContext {
  const number = (name: string) => {
    const value = env[name] ?? "";
    if (!/^[1-9][0-9]{0,15}$/u.test(value))
      throw new ApplicationFailure(`${name.toLowerCase()}_invalid`);
    return Number(value);
  };
  const repository = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  if (!REPOSITORY.test(repository)) throw new ApplicationFailure("github_repository_invalid");
  if (!COMMIT.test(sha)) throw new ApplicationFailure("github_sha_invalid");
  return {
    repository,
    sha,
    runId: number("GITHUB_RUN_ID"),
    runNumber: number("GITHUB_RUN_NUMBER"),
    runAttempt: number("GITHUB_RUN_ATTEMPT"),
    token: env.GH_TOKEN ?? "",
  };
}

/** Development: version N is this workflow's run number, built from this run's own commit. */
export function developmentAttempt(context: RunContext): Attempt {
  return {
    format: ATTEMPT_FORMAT,
    provider: RUNTIME.provider,
    runtime: RUNTIME.runtime,
    environment: "development",
    releaseId: releaseIdOf(context.repository, context.sha),
    version: context.runNumber,
    sourceCommit: context.sha,
    runId: context.runId,
    action: "release",
  };
}

/** `releases/production.json`, exactly as the shared contract's `applicationProductionPin` reads it. */
export function validatePin(input: unknown): ProductionPin {
  const images = record(input) ? input.images : undefined;
  if (
    !record(input) ||
    !onlyKeys(input, ["format", "action", "version", "releaseId", "sourceRunId", "images"]) ||
    input.format !== PIN_FORMAT ||
    (input.action !== "promote" && input.action !== "rollback") ||
    !count(input.version, 1, 10_000_000) ||
    typeof input.releaseId !== "string" ||
    !RELEASE_ID.test(input.releaseId) ||
    !count(input.sourceRunId, 1, Number.MAX_SAFE_INTEGER) ||
    !record(images) ||
    !onlyKeys(images, ["backend", "frontend"]) ||
    !text(images.backend, 1, 300) ||
    !text(images.frontend, 1, 300)
  )
    throw new ApplicationFailure("production_pin_invalid");
  return input as unknown as ProductionPin;
}

/**
 * Production runs only what a successful Development run of this repository built: the pin's run is that run (GitHub's own
 * record, read with the job's token), its run number is the pin's version, its commit gives the pin's release id, and the
 * pinned images carry that version's tag. Production rebuilds nothing.
 */
export function productionAttempt(pin: ProductionPin, run: unknown, context: RunContext): Attempt {
  const repository = (value: unknown) =>
    record(value) && typeof value.full_name === "string" ? value.full_name : null;
  if (
    !record(run) ||
    run.id !== pin.sourceRunId ||
    run.run_number !== pin.version ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    run.path !== DEVELOPMENT_WORKFLOW ||
    run.head_branch !== "development" ||
    run.event !== "push" ||
    repository(run.repository) !== context.repository ||
    repository(run.head_repository) !== context.repository ||
    typeof run.head_sha !== "string" ||
    !COMMIT.test(run.head_sha)
  )
    throw new ApplicationFailure("production_run_not_development");
  const sourceCommit = run.head_sha;
  if (releaseIdOf(context.repository, sourceCommit) !== pin.releaseId)
    throw new ApplicationFailure("production_pin_release_mismatch");
  const tag = imageTagOf(pin.version, sourceCommit);
  for (const service of SERVICES)
    if (!pin.images[service].endsWith(`:${tag}`))
      throw new ApplicationFailure("production_pin_image_mismatch");
  return {
    format: ATTEMPT_FORMAT,
    provider: RUNTIME.provider,
    runtime: RUNTIME.runtime,
    environment: "production",
    releaseId: pin.releaseId,
    version: pin.version,
    sourceCommit,
    runId: context.runId,
    action: pin.action,
  };
}

/** The environment's Azure ids, from its GitHub variables (the job's env); each is required and must be a GUID. */
export function azureIds(env: Record<string, string | undefined>) {
  const id = (name: string) => {
    const value = env[name] ?? "";
    if (value === "") throw new ApplicationFailure(`${name.toLowerCase()}_missing`);
    if (!GUID.test(value)) throw new ApplicationFailure(`${name.toLowerCase()}_invalid`);
    return value;
  };
  return {
    clientId: id("AZURE_CLIENT_ID"),
    tenantId: id("AZURE_TENANT_ID"),
    subscriptionId: id("AZURE_SUBSCRIPTION_ID"),
  };
}

/** What is wrong with an attempt, read back from the job's environment; nothing when it is one. */
export function attemptProblems(value: unknown): string[] {
  if (!record(value)) return ["attempt: not an object"];
  const problems: string[] = [];
  if (
    !onlyKeys(value, [
      "format",
      "provider",
      "runtime",
      "environment",
      "releaseId",
      "version",
      "sourceCommit",
      "runId",
      "action",
    ])
  )
    problems.push("attempt: unknown field");
  if (value.format !== ATTEMPT_FORMAT) problems.push("attempt: format");
  problems.push(...commonProblems(value));
  return problems;
}

function commonProblems(value: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (!text(value.provider, 1, 40)) problems.push("provider");
  if (!text(value.runtime, 1, 40)) problems.push("runtime");
  if (value.environment !== "development" && value.environment !== "production")
    problems.push("environment");
  if (typeof value.releaseId !== "string" || !RELEASE_ID.test(value.releaseId))
    problems.push("releaseId");
  if (!count(value.version, 1, 10_000_000)) problems.push("version");
  if (typeof value.sourceCommit !== "string" || !COMMIT.test(value.sourceCommit))
    problems.push("sourceCommit");
  if (!count(value.runId, 1, Number.MAX_SAFE_INTEGER)) problems.push("runId");
  if (!["release", "promote", "rollback"].includes(value.action as string)) problems.push("action");
  return problems;
}

/**
 * What is wrong with a confirmation, field by field, exactly as the shared contract's strict `applicationReleaseConfirmation`
 * reads it (a test runs both on the same values); nothing when it is one.
 */
export function confirmationProblems(value: unknown): string[] {
  if (!record(value)) return ["confirmation: not an object"];
  const problems: string[] = [];
  if (
    !onlyKeys(value, [
      "format",
      "provider",
      "runtime",
      "environment",
      "releaseId",
      "version",
      "sourceCommit",
      "runId",
      "action",
      "services",
      "tests",
    ])
  )
    problems.push("unknown field");
  if (value.format !== RELEASE_FORMAT) problems.push("format");
  problems.push(...commonProblems(value));
  const services = value.services;
  if (!Array.isArray(services) || services.length < 1 || services.length > SERVICES.length)
    problems.push("services");
  else
    services.forEach((service: unknown, i) => {
      if (
        !record(service) ||
        !onlyKeys(service, ["name", "image", "revision"]) ||
        !SERVICES.includes(service.name as Service) ||
        !text(service.image, 1, 300) ||
        typeof service.revision !== "string" ||
        !REVISION.test(service.revision)
      )
        problems.push(`services[${i}]`);
    });
  const tests = value.tests;
  if (tests !== null && (!Array.isArray(tests) || tests.length > 10)) problems.push("tests");
  else if (Array.isArray(tests))
    tests.forEach((suite: unknown, i) => {
      if (
        !record(suite) ||
        !onlyKeys(suite, ["suite", "command", "passed", "total"]) ||
        typeof suite.suite !== "string" ||
        !SUITE.test(suite.suite) ||
        !text(suite.command, 1, 80) ||
        !count(suite.passed, 0, 1_000_000) ||
        !count(suite.total, 0, 1_000_000)
      )
        problems.push(`tests[${i}]`);
    });
  return problems;
}

/**
 * The confirmation of an attempt from the receipt the workflow wrote. The receipt says what is deployed; the attempt says
 * which release it is. Each service must run this version's image tag and revision suffix, each service at most once, and
 * Development must say its tests (Production reruns none). Anything else is refused by name.
 */
export function confirmationOf(attempt: Attempt, receipt: unknown): Confirmation {
  if (!record(receipt) || receipt.format !== RECEIPT_FORMAT)
    throw new ApplicationFailure("receipt_format");
  if (!onlyKeys(receipt, ["format", "services", "tests"]))
    throw new ApplicationFailure("receipt_unknown_field");
  const services = Array.isArray(receipt.services) ? receipt.services : null;
  const { format: _attempt, ...named } = attempt;
  const confirmation = {
    ...named,
    format: RELEASE_FORMAT,
    services: services as Confirmation["services"],
    tests:
      attempt.environment === "development"
        ? ((receipt.tests ?? undefined) as Confirmation["tests"])
        : null,
  } as Confirmation;
  const problems = confirmationProblems(confirmation);
  if (problems.length > 0) throw new ApplicationFailure(`receipt_invalid:${problems[0]}`);
  if (attempt.environment === "development" && confirmation.tests === null)
    throw new ApplicationFailure("receipt_invalid:tests");
  if (new Set(confirmation.services.map((service) => service.name)).size !== services!.length)
    throw new ApplicationFailure("receipt_invalid:services_repeated");
  const tag = imageTagOf(attempt.version, attempt.sourceCommit);
  const suffix = new RegExp(`--${revisionSuffixOf(attempt.version)}(?:-[a-z0-9]+)?$`, "u");
  for (const service of confirmation.services) {
    if (!service.image.endsWith(`:${tag}`))
      throw new ApplicationFailure(`receipt_invalid:image_tag:${service.name}`);
    if (!suffix.test(service.revision))
      throw new ApplicationFailure(`receipt_invalid:revision:${service.name}`);
  }
  return confirmation;
}

const environmentName = (environment: Environment) =>
  environment === "development" ? "Development" : "Production";
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
async function github(
  fetcher: Fetch,
  context: RunContext,
  method: string,
  path: string,
  body?: unknown,
) {
  if (!context.token) throw new ApplicationFailure("github_token_missing");
  return fetcher(`${API}${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      Authorization: `Bearer ${context.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": API_VERSION,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
/** A check run GitHub says this job's token wrote on this commit: GitHub Actions' own, never another App's. */
async function ownCheck(response: Response, context: RunContext, status: number) {
  if (response.status !== status) {
    await response.body?.cancel();
    return null;
  }
  const written = (await response.json()) as {
    id?: unknown;
    app?: { slug?: unknown };
    head_sha?: unknown;
  };
  return written.app?.slug === "github-actions" &&
    written.head_sha === context.sha &&
    Number.isSafeInteger(written.id)
    ? (written.id as number)
    : null;
}

/** Opens the run's check as in progress, naming the attempt: impact.ai reads it as "version N is being released". */
export async function openCheck(attempt: Attempt, context: RunContext, fetcher: Fetch = fetch) {
  const response = await github(
    fetcher,
    context,
    "POST",
    `/repos/${context.repository}/check-runs`,
    {
      name: CHECK_NAME,
      head_sha: context.sha,
      status: "in_progress",
      external_id: `impact-release:${context.runId}:${context.runAttempt}`,
      output: {
        title: `Version ${attempt.version} is being released to ${environmentName(attempt.environment)}`,
        summary: fenced(attempt),
      },
    },
  );
  return ownCheck(response, context, 201);
}

/**
 * Completes the run's check: `success` with the confirmation, or `failure` with the attempt. The check opened by prepare is
 * written in place; without one (prepare could not open it), a completed one is created.
 */
export async function completeCheck(
  attempt: Attempt,
  context: RunContext,
  outcome: { confirmation: Confirmation } | { failed: string },
  checkRunId: number | null,
  fetcher: Fetch = fetch,
) {
  const named = environmentName(attempt.environment);
  const body = {
    status: "completed",
    conclusion: "confirmation" in outcome ? "success" : "failure",
    output:
      "confirmation" in outcome
        ? {
            title: `Version ${attempt.version} released to ${named}`,
            summary: fenced(outcome.confirmation),
          }
        : {
            title: `Version ${attempt.version}'s release to ${named} failed`,
            summary: fenced(attempt),
          },
  };
  if (checkRunId !== null) {
    const updated = await ownCheck(
      await github(
        fetcher,
        context,
        "PATCH",
        `/repos/${context.repository}/check-runs/${checkRunId}`,
        body,
      ),
      context,
      200,
    );
    if (updated === checkRunId) return updated;
  }
  const created = await ownCheck(
    await github(fetcher, context, "POST", `/repos/${context.repository}/check-runs`, {
      name: CHECK_NAME,
      head_sha: context.sha,
      external_id: `impact-release:${context.runId}:${context.runAttempt}`,
      ...body,
    }),
    context,
    201,
  );
  if (created === null) throw new ApplicationFailure("confirmation_unpublished");
  return created;
}

export interface Prepared {
  readonly attempt: Attempt;
  readonly checkRunId: number | null;
  /** The step's outputs, by name. */
  readonly outputs: Readonly<Record<string, string>>;
  /** What the later steps of the job read from its environment, by name. */
  readonly exported: Readonly<Record<string, string>>;
}

/**
 * Prepare: the attempt, its check opened (a failure to open it is said and does not stop the release; finish creates one),
 * then the Azure ids, which a release cannot do without. Development needs no file; Production reads the pin and its run.
 */
export async function prepare(
  environment: Environment,
  env: Record<string, string | undefined>,
  readPin: () => Promise<string>,
  fetcher: Fetch = fetch,
  warn: (line: string) => void = () => {},
): Promise<Prepared> {
  const context = runContext(env);
  let attempt: Attempt;
  let images: ProductionPin["images"] | null = null;
  if (environment === "development") attempt = developmentAttempt(context);
  else {
    let pin: ProductionPin;
    try {
      pin = validatePin(JSON.parse(await readPin()));
    } catch (error) {
      throw error instanceof ApplicationFailure
        ? error
        : new ApplicationFailure("production_pin_unreadable");
    }
    const response = await github(
      fetcher,
      context,
      "GET",
      `/repos/${context.repository}/actions/runs/${pin.sourceRunId}`,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApplicationFailure("production_run_unavailable");
    }
    attempt = productionAttempt(pin, await response.json(), context);
    images = pin.images;
  }
  let checkRunId: number | null = null;
  try {
    checkRunId = await openCheck(attempt, context, fetcher);
  } catch {
    checkRunId = null;
  }
  if (checkRunId === null)
    warn(
      "impact.ai cannot be told this version is being released: the check run could not be opened. The release goes on, and the last step confirms it.",
    );
  const ids = azureIds(env);
  const tag = imageTagOf(attempt.version, attempt.sourceCommit);
  return {
    attempt,
    checkRunId,
    outputs: {
      "client-id": ids.clientId,
      "tenant-id": ids.tenantId,
      "subscription-id": ids.subscriptionId,
      "release-mode": "deploy",
      version: String(attempt.version),
      "release-id": attempt.releaseId,
      "image-tag": tag,
      "revision-suffix": revisionSuffixOf(attempt.version),
      "resource-attributes": resourceAttributes(attempt),
      "backend-image": images?.backend ?? "",
      "frontend-image": images?.frontend ?? "",
    },
    exported: {
      IMPACT_RELEASE_ID: attempt.releaseId,
      IMPACT_RELEASE_VERSION: String(attempt.version),
      IMPACT_RELEASE_ENVIRONMENT: attempt.environment,
      IMPACT_APPLICATION_ATTEMPT: JSON.stringify(attempt),
      ...(checkRunId === null ? {} : { IMPACT_APPLICATION_CHECK_RUN_ID: String(checkRunId) }),
    },
  };
}

/**
 * The attempt finish completes: the one prepare kept in the job's environment, which must still be this run's. Without it,
 * Development's is named again from the run itself; Production's cannot be (its pin was not verified), so nothing is said.
 */
export function finishAttempt(
  environment: Environment,
  env: Record<string, string | undefined>,
  context: RunContext,
): Attempt | null {
  const kept = env.IMPACT_APPLICATION_ATTEMPT;
  if (kept) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(kept);
    } catch {
      throw new ApplicationFailure("attempt_unreadable");
    }
    if (attemptProblems(parsed).length > 0) throw new ApplicationFailure("attempt_invalid");
    const attempt = parsed as Attempt;
    if (
      attempt.environment !== environment ||
      attempt.runId !== context.runId ||
      attempt.provider !== RUNTIME.provider ||
      attempt.runtime !== RUNTIME.runtime ||
      attempt.releaseId !== releaseIdOf(context.repository, attempt.sourceCommit) ||
      (environment === "development" &&
        (attempt.version !== context.runNumber ||
          attempt.sourceCommit !== context.sha ||
          attempt.action !== "release")) ||
      (environment === "production" && attempt.action === "release")
    )
      throw new ApplicationFailure("attempt_not_this_run");
    return attempt;
  }
  return environment === "development" ? developmentAttempt(context) : null;
}

/**
 * Finish: the receipt becomes the confirmation and completes the check; a missing or wrong receipt completes it as failed
 * and fails the step, naming why. Returns what it published.
 */
export async function finish(
  environment: Environment,
  env: Record<string, string | undefined>,
  readReceipt: () => Promise<string>,
  fetcher: Fetch = fetch,
): Promise<{ conclusion: "success" | "failure"; reason: string | null; checkRunId: number }> {
  const context = runContext(env);
  const attempt = finishAttempt(environment, env, context);
  if (!attempt) throw new ApplicationFailure("attempt_missing");
  const kept = env.IMPACT_APPLICATION_CHECK_RUN_ID ?? "";
  const checkRunId = /^[1-9][0-9]{0,15}$/u.test(kept) ? Number(kept) : null;
  let outcome: { confirmation: Confirmation } | { failed: string };
  try {
    let receipt: unknown;
    try {
      receipt = JSON.parse(await readReceipt());
    } catch (error) {
      throw new ApplicationFailure(
        (error as { code?: string })?.code === "ENOENT" ? "receipt_missing" : "receipt_unreadable",
      );
    }
    outcome = { confirmation: confirmationOf(attempt, receipt) };
  } catch (error) {
    outcome = { failed: error instanceof ApplicationFailure ? error.reason : "receipt_invalid" };
  }
  const id = await completeCheck(attempt, context, outcome, checkRunId, fetcher);
  return "confirmation" in outcome
    ? { conclusion: "success", reason: null, checkRunId: id }
    : { conclusion: "failure", reason: outcome.failed, checkRunId: id };
}

async function main() {
  const [command, flag, environment] = process.argv.slice(2);
  if (
    (command !== "prepare" && command !== "finish") ||
    flag !== "--environment" ||
    (environment !== "development" && environment !== "production")
  )
    throw new ApplicationFailure("arguments");
  const workspace = process.env.GITHUB_WORKSPACE ?? ".";
  if (command === "prepare") {
    const prepared = await prepare(
      environment,
      process.env,
      () => readFile(resolve(workspace, PIN_PATH), "utf8"),
      fetch,
      (line) => process.stdout.write(`::warning::${line}\n`),
    );
    process.stdout.write(
      `Version ${prepared.attempt.version} of ${prepared.attempt.releaseId} in ${environment}: images tagged ${prepared.outputs["image-tag"]}.\n`,
    );
    if (process.env.GITHUB_OUTPUT)
      await appendFile(
        process.env.GITHUB_OUTPUT,
        Object.entries(prepared.outputs)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
      );
    if (process.env.GITHUB_ENV)
      await appendFile(
        process.env.GITHUB_ENV,
        Object.entries(prepared.exported)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
      );
    return;
  }
  const done = await finish(environment, process.env, () =>
    readFile(resolve(workspace, RECEIPT_PATH), "utf8"),
  );
  if (done.conclusion === "failure") {
    process.stdout.write(
      `::error::The release was not confirmed (${done.reason}): impact.ai shows it as failed.\n`,
    );
    process.exitCode = 1;
  } else process.stdout.write("The release is confirmed to impact.ai.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error: unknown) => {
    // Only a reason this file named reaches the log: never a provider's answer or a value of the environment.
    process.stderr.write(
      `application release failed: ${error instanceof ApplicationFailure ? error.reason : "unexpected"}\n`,
    );
    process.exitCode = 1;
  });

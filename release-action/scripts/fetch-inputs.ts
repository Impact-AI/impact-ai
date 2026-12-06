// SPDX-License-Identifier: Apache-2.0

/**
 * The release job fetches its own private inputs. Run by the workflow after `azure/login`, with this job's own
 * Azure identity: it asks impact.ai for the check bundle with the job's GitHub OIDC token, writes it once to this
 * environment's private `release-inputs` container with the same blob name and `If-None-Match: *` as `upload-knowledge.ts`,
 * and records the receipt by digest, so the release continues exactly as with a receipt a person set.
 *
 * Never run for a receipt that is already set (`IMPACT_KNOWLEDGE_RECEIPT`), and never without a token: then it says so and
 * leaves the person's route (`upload-knowledge.ts`) as the fallback. It never logs the bundle, a document name or the token.
 * Node 26, no dependencies.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { KnowledgeReceipt } from "./release.js";
import { inputsAddress } from "./release.ts";
import type { KnowledgeBundle } from "./upload-knowledge.js";
import {
  publishPrivateBundle,
  requireOwnInputs,
  uploadKnowledge,
  validateKnowledge,
} from "./upload-knowledge.ts";

const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const CONTAINER = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/release-inputs$/u;
const PROBLEM = "https://problems.impact.ai/";

/** What the job is told, all of it in its own workflow file and the runner's environment; nothing a person sets as a secret. */
export interface InputsEnvironment {
  /** GitHub gives the job these two when it may ask for an OIDC token (`permissions: id-token: write`). */
  ACTIONS_ID_TOKEN_REQUEST_URL?: string | undefined;
  ACTIONS_ID_TOKEN_REQUEST_TOKEN?: string | undefined;
  /**
   * Overrides of impact.ai's route for this product and the audience its tokens are for. Normally unset: the release marker
   * (`agent/release.json`, `inputsAt`) names both, written by impact.ai's own pull request (`inputsAddress`).
   */
  IMPACT_INPUTS_URL?: string | undefined;
  IMPACT_INPUTS_AUDIENCE?: string | undefined;
  /** A receipt a person already set: the fetch is not needed and is not made. */
  IMPACT_KNOWLEDGE_RECEIPT?: string | undefined;
  IMPACT_REPLAY_CONTAINER_URL?: string | undefined;
}

/** A refusal or failure of the fetch, named, in the words the workflow's log prints. Never a value. */
export class InputsFetchFailure extends Error {
  // Explicit fields, not parameter properties: Node's type stripping, which runs this file in the workflow, does not transform them.
  readonly reason: string;
  readonly detail: string | undefined;
  constructor(reason: string, detail?: string) {
    super(reason);
    this.reason = reason;
    this.detail = detail;
  }
}

export type FetchedInputs =
  | { state: "skipped"; reason: "receipt_present" | "no_token" | "no_inputs" | "reused" }
  | { state: "fetched" | "recovered"; receipt: KnowledgeReceipt };

export interface FetchDependencies {
  fetcher: typeof fetch;
  /** An access token for an Azure audience, under this job's own identity. */
  getToken: (audience: string) => string;
  save: (value: unknown) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
}

/** The token GitHub issues this job for impact.ai's audience. Its text is held in memory for one request and never logged. */
async function jobToken(env: InputsEnvironment, audience: string, fetcher: typeof fetch) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
  if (url.protocol !== "https:") throw new InputsFetchFailure("token_request_origin");
  url.searchParams.set("audience", audience);
  const response = await fetcher(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!response.ok) throw new InputsFetchFailure("token_request_refused", String(response.status));
  const value = ((await response.json()) as { value?: unknown }).value;
  if (typeof value !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(value))
    throw new InputsFetchFailure("token_request_invalid");
  return value;
}

/** The refusal impact.ai named, read from its problem: `inputs_commit`, `inputs_expired`, ... never an unnamed status. */
async function refusalOf(response: Response) {
  let type = "";
  let detail = "";
  try {
    const problem = (await response.json()) as { type?: unknown; detail?: unknown };
    type = typeof problem.type === "string" ? problem.type : "";
    detail = typeof problem.detail === "string" ? problem.detail : "";
  } catch {
    /* the status is all there is */
  }
  const code = type.startsWith(PROBLEM) ? type.slice(PROBLEM.length) : `status_${response.status}`;
  return { code: /^[a-z0-9_]{1,64}$/u.test(code) ? code : `status_${response.status}`, detail };
}

/**
 * The blob this job wrote earlier, found by the release id's name and the digest impact.ai recorded for the bytes it handed
 * over: each version of `<releaseId>.json` is read and the one whose SHA-256 is that digest is the one. Its bytes are the
 * bundle again, and its versioned address is the replay receipt's.
 */
export async function findEarlierBlob(
  container: string,
  releaseId: string,
  digest: string,
  getToken: () => string,
  fetcher: typeof fetch,
): Promise<{ bundle: unknown; replayUrl: string; sha256: string }> {
  if (!CONTAINER.test(container)) throw new InputsFetchFailure("private_bundle_container");
  const headers = () => ({
    Authorization: `Bearer ${getToken()}`,
    "x-ms-version": "2023-11-03",
    "x-ms-date": new Date().toUTCString(),
  });
  const listing = await fetcher(
    `${container}?restype=container&comp=list&include=versions&prefix=${encodeURIComponent(`${releaseId}.json`)}`,
    { redirect: "error", signal: AbortSignal.timeout(60_000), headers: headers() },
  );
  if (!listing.ok) throw new InputsFetchFailure("earlier_blob_unlisted", String(listing.status));
  const xml = await listing.text();
  const versions = [...xml.matchAll(/<VersionId>([^<]{1,100})<\/VersionId>/gu)].map((m) => m[1]!);
  for (const version of versions.reverse()) {
    const blob = await fetcher(
      `${container}/${releaseId}.json?versionid=${encodeURIComponent(version)}`,
      {
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
        headers: headers(),
      },
    );
    if (!blob.ok) continue;
    const body = await blob.text();
    if (hash(body) === digest)
      return {
        bundle: JSON.parse(body),
        replayUrl: `${container}/${releaseId}.json?versionid=${encodeURIComponent(version)}`,
        sha256: digest,
      };
  }
  throw new InputsFetchFailure("earlier_blob_not_found");
}

/** The completed vector store an earlier run of this job made for these documents, by the metadata the uploader writes. */
async function findEarlierStore(
  bundle: KnowledgeBundle,
  documentsDigest: string,
  request: (resource: string) => Promise<unknown>,
): Promise<string | null> {
  const listed = (await request("vector_stores?limit=100&order=desc")) as {
    data?: {
      id?: string;
      status?: string;
      metadata?: Record<string, string>;
      file_counts?: { completed?: number; total?: number; in_progress?: number };
    }[];
  };
  const found = (listed.data ?? []).find(
    (store) =>
      store.metadata?.impact_release === bundle.releaseId &&
      store.metadata?.impact_source === bundle.sourceDigest &&
      store.metadata?.impact_documents === documentsDigest &&
      store.status === "completed" &&
      store.file_counts?.completed === bundle.documents.length &&
      store.file_counts?.total === bundle.documents.length &&
      store.file_counts?.in_progress === 0 &&
      /^vs_[A-Za-z0-9_-]+$/u.test(store.id ?? ""),
  );
  return found?.id ?? null;
}

export async function fetchInputs(
  options: {
    env: InputsEnvironment;
    environment: "development" | "production";
    /** The checked-out definition: `agent/agent.json`, `agent/release.json` and `agent/checks.json`. */
    root: string;
  },
  deps: FetchDependencies,
): Promise<FetchedInputs> {
  const { env, environment } = options;
  if (env.IMPACT_KNOWLEDGE_RECEIPT) return { state: "skipped", reason: "receipt_present" };
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    return { state: "skipped", reason: "no_token" };
  const markerText = await readFile(resolve(options.root, "agent/release.json"), "utf8");
  // The marker names the route and the audience (impact.ai wrote them); a variable, where set, overrides. A marker that names
  // none, from before they were written, and no variable: the job asks nothing, and the person's receipt is the fallback.
  const address = inputsAddress(markerText, env);
  if (!address) return { state: "skipped", reason: "no_token" };
  const manifest = JSON.parse(await readFile(resolve(options.root, "agent/agent.json"), "utf8"));
  const marker = JSON.parse(markerText);
  if (manifest.checks?.required !== true) return { state: "skipped", reason: "no_inputs" };
  // A change that keeps an earlier release's receipt is issued no bundle: it runs on that receipt.
  if (marker.inputsFrom !== undefined) {
    try {
      requireOwnInputs(marker);
    } catch {
      return { state: "skipped", reason: "reused" };
    }
  }
  const binding = manifest.target?.[environment];
  const parts = String(binding?.projectId ?? "").split("/");
  if (
    !/^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\//u.test(binding?.projectId ?? "") ||
    parts.length < 11
  )
    throw new InputsFetchFailure("project_id");
  const endpoint = `https://${parts[8]}.services.ai.azure.com/api/projects/${parts[10]}`;
  if (binding.endpoint !== endpoint) throw new InputsFetchFailure("project_endpoint");
  const container = env.IMPACT_REPLAY_CONTAINER_URL ?? "";
  if (!CONTAINER.test(container)) throw new InputsFetchFailure("private_bundle_container");
  if (!/^rel_[0-9a-f]{24}$/u.test(marker.releaseId)) throw new InputsFetchFailure("release_marker");
  const storage = () => deps.getToken("https://storage.azure.com");
  const request = async (resource: string, method = "GET", body?: unknown) => {
    const form = body instanceof FormData;
    const response = await deps.fetcher(`${endpoint}/openai/v1/${resource}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: {
        Authorization: `Bearer ${deps.getToken("https://ai.azure.com")}`,
        ...(form ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new InputsFetchFailure("knowledge_provider_failed", String(response.status));
    return response.json();
  };
  const token = await jobToken(env, address.audience, deps.fetcher);
  const asked = await deps.fetcher(address.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ releaseId: marker.releaseId }),
  });
  const publicChecks = JSON.parse(
    await readFile(resolve(options.root, "agent/checks.json"), "utf8"),
  );
  const { validatePrivateBundle } = await import("./checks.ts");
  const expected = {
    releaseId: marker.releaseId,
    sourceDigest: marker.sourceDigest,
    digest: manifest.checks.digest,
    count: manifest.checks.count,
    ids: publicChecks.ids,
  };
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (asked.status === 409) {
    const refusal = await refusalOf(asked);
    if (refusal.code !== "inputs_already_handed_over")
      throw new InputsFetchFailure(refusal.code, refusal.detail);
    // An earlier run of this job already has the bundle: find its blob by release id and digest and go on from there.
    const digest = /receipt_digest=([0-9a-f]{64})/u.exec(refusal.detail)?.[1];
    if (!digest) throw new InputsFetchFailure("receipt_digest_missing");
    const earlier = await findEarlierBlob(
      container,
      marker.releaseId,
      digest,
      storage,
      deps.fetcher,
    );
    const bundle = validateKnowledge(earlier.bundle, marker) as KnowledgeBundle;
    validatePrivateBundle(bundle, expected);
    const documentsDigest = hash(
      JSON.stringify(bundle.documents.map(({ name, sha256 }) => ({ name, sha256 }))),
    );
    const vectorStoreId = bundle.documents.length
      ? await findEarlierStore(bundle, documentsDigest, request)
      : null;
    if (bundle.documents.length && !vectorStoreId)
      throw new InputsFetchFailure("earlier_store_not_found");
    const receipt: KnowledgeReceipt = {
      format: "impact-agent-knowledge-receipt/v1",
      state: "completed",
      releaseId: bundle.releaseId,
      sourceDigest: bundle.sourceDigest,
      environment,
      projectId: binding.projectId,
      vectorStoreId,
      documentsDigest,
      documentCount: bundle.documents.length,
      replay: {
        blobUrl: earlier.replayUrl,
        sha256: earlier.sha256,
        checksDigest: manifest.checks.digest,
        checkCount: bundle.checks?.length ?? 0,
      },
    };
    await deps.save(receipt);
    return { state: "recovered", receipt };
  }
  if (!asked.ok) {
    const refusal = await refusalOf(asked);
    throw new InputsFetchFailure(refusal.code, refusal.detail);
  }
  const body = await asked.text();
  const sent = asked.headers.get("x-impact-receipt-digest");
  if (sent !== hash(body)) throw new InputsFetchFailure("bundle_digest");
  const bundle = validateKnowledge(JSON.parse(body), marker);
  validatePrivateBundle(bundle, expected);
  const receipt = await uploadKnowledge(
    bundle,
    environment,
    binding,
    request,
    deps.save,
    wait,
    () => publishPrivateBundle(container, bundle, storage, deps.fetcher),
  );
  return { state: "fetched", receipt };
}

async function main() {
  const args = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    const value = process.argv[i + 1];
    if (!key?.startsWith("--") || !value || args.has(key)) throw new Error("arguments");
    args.set(key, value);
  }
  const environment = args.get("--environment");
  if (environment !== "development" && environment !== "production")
    throw new Error("environment_required");
  const path = args.get("--receipt");
  if (!path) throw new Error("receipt_path_required");
  const token = (audience: string) =>
    execFileSync(
      "az",
      [
        "account",
        "get-access-token",
        "--resource",
        audience,
        "--query",
        "accessToken",
        "-o",
        "tsv",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  let started = false;
  const result = await fetchInputs(
    {
      env: process.env as InputsEnvironment,
      environment,
      root: args.get("--definition-root") ?? ".",
    },
    {
      fetcher: fetch,
      getToken: token,
      save: async (value) => {
        // Never overwrite an earlier attempt's progress: the first write is exclusive, later ones are this attempt's own.
        await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, {
          mode: 0o600,
          ...(started ? {} : { flag: "wx" }),
        });
        started = true;
      },
    },
  );
  if (result.state === "skipped") {
    process.stdout.write(
      result.reason === "receipt_present"
        ? "The check inputs come from the receipt set in this environment.\n"
        : result.reason === "no_token"
          ? "No GitHub OIDC token can be had for impact.ai: the check inputs come from the receipt a person sets (the fallback).\n"
          : result.reason === "reused"
            ? "This change keeps its earlier release's receipt.\n"
            : "This release has no check inputs.\n",
    );
    return;
  }
  // The next steps read the receipt from this file, as they would from the variable a person sets.
  if (process.env.GITHUB_ENV)
    await appendFile(process.env.GITHUB_ENV, `IMPACT_KNOWLEDGE_RECEIPT_FILE=${resolve(path)}\n`);
  process.stdout.write(
    `Check inputs ${result.state === "fetched" ? "fetched from impact.ai and stored" : "found from the earlier fetch"} in ${environment}'s private container. Receipt recorded by digest.\n`,
  );
}
/** The words a failed fetch prints: a code and, for impact.ai's refusals, its own sentence; never a token or bundle byte. */
export function safeFetchDiagnostic(error: unknown): string {
  if (error instanceof InputsFetchFailure)
    return `inputs_fetch_failed: ${error.reason}${error.detail && !/[\r\n]/u.test(error.detail) ? ` (${error.detail.slice(0, 300)})` : ""}`;
  return "inputs_fetch_failed";
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    process.stderr.write(`${safeFetchDiagnostic(error)}\n`);
    process.exitCode = 1;
  });

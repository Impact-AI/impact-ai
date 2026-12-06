// SPDX-License-Identifier: Apache-2.0

/** Opt-in OTLP/HTTP observation of one real invocation boundary; never native internal spans. */
import { randomBytes } from "node:crypto";

/**
 * Where a GitHub Actions job asks for its OIDC token: the runner's request address and bearer, which a job
 * with `id-token: write` has, and the audience impact.ai's ingest accepts. Never a Product key.
 */
export interface IdTokenRequest {
  url: string;
  token: string;
  audience: string;
}
export interface ObservationConfig {
  endpoint: string;
  /** The fallback for a runtime that is not a GitHub job (the customer's own): used only when no token can be had. */
  productKey: string;
  /** Present in a GitHub job that may request an OIDC token; a fresh token is asked for with every export. */
  idToken?: IdTokenRequest;
  /** Bounded request deadline in ms; production calls use a short one, qualification keeps 20s. */
  timeoutMs?: number;
  /** `impact.observation.profile`; production calls use `azure_invocation_boundary`. */
  profile?: string;
}

/** The audience impact.ai's ingest accepts: `IMPACT_OIDC_AUDIENCE`, else the origin of the trace endpoint. */
export function oidcAudience(env: Record<string, string | undefined>, endpoint: string) {
  const named = env.IMPACT_OIDC_AUDIENCE;
  if (named) return named;
  try {
    return new URL(endpoint).origin;
  } catch {
    return "";
  }
}

/**
 * The settings by the names the Impact SDK reads, each with the name this action read before 1.2.0. The earlier name is
 * read only when the new one is unset, until the kit's 1.0.0.
 */
export const EARLIER_NAMES = {
  IMPACT_ENDPOINT: "IMPACT_OTLP_TRACES_ENDPOINT",
  IMPACT_API_KEY: "IMPACT_PRODUCT_KEY",
} as const;
type Setting = keyof typeof EARLIER_NAMES;

/** A setting by its name, else by its earlier name. An empty value counts as unset. */
export function setting(
  env: { readonly [name in Setting | (typeof EARLIER_NAMES)[Setting]]?: string | undefined },
  name: Setting,
): string | undefined {
  return env[name] || env[EARLIER_NAMES[name]] || undefined;
}

/**
 * What the export step observes. The endpoint is `IMPACT_ENDPOINT`, impact.ai's trace endpoint; the credential is the
 * job's own GitHub OIDC token when the job can request one (`ACTIONS_ID_TOKEN_REQUEST_URL` and
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN`), and `IMPACT_API_KEY` only as the fallback. Nothing is observed without an endpoint,
 * and a key without one is half a setup, invalid, never silently dropped.
 */
export function observationFromEnv(env: Record<string, string | undefined>) {
  const endpoint = setting(env, "IMPACT_ENDPOINT");
  const productKey = setting(env, "IMPACT_API_KEY");
  if (!endpoint && !productKey) return undefined;
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const audience = oidcAudience(env, endpoint ?? "");
  return {
    endpoint: endpoint ?? "",
    productKey: productKey ?? "",
    ...(url && token && audience ? { idToken: { url, token, audience } } : {}),
  };
}

/** A line for the workflow log: which credential was used, or the named refusal. Never a token, a key or a body. */
export type ObservationLog = (line: string) => void;
const reasonPattern = /^[a-z_]{1,40}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/u;
const told = new WeakMap<object, Set<string>>();

/** Says a line once per configuration, so a run of fifty exports leaves one line for each fact. */
function say(config: object, log: ObservationLog | undefined, line: string) {
  if (!log) return;
  const seen = told.get(config) ?? new Set<string>();
  told.set(config, seen);
  if (seen.has(line)) return;
  seen.add(line);
  log(line);
}

export interface ExportCredential {
  kind: "token" | "key";
  value: string;
}

/**
 * The credential for one export: a fresh GitHub OIDC token (one per export, so none outlives its few minutes), else the
 * product key, else nothing. The log says which, once, and why a token could not be had.
 */
export async function exportCredential(
  config: ObservationConfig,
  fetcher: typeof fetch,
  log?: ObservationLog,
): Promise<ExportCredential | null> {
  const request = config.idToken;
  if (request) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:") throw new Error("not_https");
      url.searchParams.set("audience", request.audience);
      const response = await fetcher(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        headers: { Authorization: `bearer ${request.token}`, Accept: "application/json" },
      });
      const body = (await response.json()) as { value?: unknown };
      if (
        response.status === 200 &&
        typeof body.value === "string" &&
        tokenPattern.test(body.value)
      ) {
        say(
          config,
          log,
          "impact.ai evidence: sending with this workflow's GitHub token (no product key).",
        );
        return { kind: "token", value: body.value };
      }
      say(config, log, `impact.ai evidence: GitHub gave no ID token (status ${response.status}).`);
    } catch {
      say(config, log, "impact.ai evidence: GitHub's ID token could not be requested.");
    }
  }
  if (config.productKey && !/[\r\n]/u.test(config.productKey)) {
    // Said only where a token was tried: a runtime that is not a GitHub job has only its key and prints nothing.
    if (request)
      say(
        config,
        log,
        "impact.ai evidence: sending with the product key, the fallback, because no ID token could be had.",
      );
    return { kind: "key", value: config.productKey };
  }
  return null;
}

/** The named reason of a refusal (`{ "message": "token_expired" }`), or null when the answer holds none. */
export async function refusalReason(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { message?: unknown };
    return typeof body.message === "string" && reasonPattern.test(body.message)
      ? body.message
      : null;
  } catch {
    return null;
  }
}

/** Tells the log why impact.ai refused the credential it was sent, by name. */
export async function noteRefusal(
  config: ObservationConfig,
  credential: ExportCredential,
  response: Response,
  log?: ObservationLog,
) {
  // A key-only runtime keeps its silence; a token, or a key used after a token failed, says what impact.ai answered.
  if (!log || response.status === 200 || (credential.kind === "key" && !config.idToken)) return;
  const reason = await refusalReason(response);
  const what = credential.kind === "token" ? "the workflow's GitHub token" : "the product key";
  say(
    config,
    log,
    reason
      ? `impact.ai evidence: impact.ai refused ${what}: ${reason}.`
      : `impact.ai evidence: impact.ai answered ${response.status} to ${what}.`,
  );
}
export interface InvocationObservation {
  agentName: string;
  agentVersion: string;
  releaseId: string;
  sourceDigest: string;
  bundleDigest: string;
  environment: "development" | "production";
  projectId: string;
  responseId: string;
  completed: boolean;
  startedAtMs: number;
  endedAtMs: number;
}
export function invocationSpan(
  value: InvocationObservation,
  profile = "azure_qualification_invocation_boundary",
) {
  const attributes = {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.id": value.agentName,
    "gen_ai.agent.name": value.agentName,
    "gen_ai.agent.version": value.agentVersion,
    "gen_ai.response.id": value.responseId,
    "impact.release.id": value.releaseId,
    "impact.release.source_digest": value.sourceDigest,
    "impact.release.bundle_digest": value.bundleDigest,
    "deployment.environment.name": value.environment,
    "azure.project.id": value.projectId,
    "impact.observation.profile": profile,
  };
  const span = {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    name: "invoke_agent",
    kind: 3,
    startTimeUnixNano: String(BigInt(value.startedAtMs) * 1_000_000n),
    endTimeUnixNano: String(BigInt(Math.max(value.endedAtMs, value.startedAtMs)) * 1_000_000n),
    attributes: Object.entries(attributes).map(([key, text]) => ({
      key,
      value: { stringValue: text },
    })),
    status: { code: value.completed ? 1 : 2 },
  };
  return {
    span,
    request: {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "impact-azure-qualification" } },
            ],
          },
          scopeSpans: [
            { scope: { name: "impact.azure.qualification", version: "1" }, spans: [span] },
          ],
        },
      ],
    },
  };
}
export async function exportInvocation(
  value: InvocationObservation,
  config: ObservationConfig,
  fetcher: typeof fetch = fetch,
  log?: ObservationLog,
) {
  const { span, request } = invocationSpan(value, config.profile);
  const evidence = { traceId: span.traceId, spanId: span.spanId, nativeInternalSpans: false };
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpoint);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.pathname !== "/v1/traces" ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password ||
      !(config.productKey || config.idToken) ||
      /[\r\n]/u.test(config.productKey)
    )
      throw new Error("invalid_configuration");
  } catch {
    return { ...evidence, state: "invalid_configuration" as const };
  }
  try {
    const credential = await exportCredential(config, fetcher, log);
    if (!credential) return { ...evidence, state: "invalid_configuration" as const };
    const response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(config.timeoutMs ?? 20_000),
      headers: {
        Authorization: `Bearer ${credential.value}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    });
    if (response.status !== 200) {
      await noteRefusal(config, credential, response, log);
      return { ...evidence, state: "refused" as const };
    }
    const result = (await response.json()) as {
      partialSuccess?: { rejectedSpans?: string | number };
    };
    if (result.partialSuccess?.rejectedSpans && String(result.partialSuccess.rejectedSpans) !== "0")
      return { ...evidence, state: "refused" as const };
    return { ...evidence, state: "accepted_pending_readback" as const };
  } catch {
    // A failed export never retries the actual Azure invocation or prints provider errors/key material.
    return { ...evidence, state: "unknown" as const };
  }
}

/**
 * Production export: never awaited by the call, bounded by a short deadline, errors swallowed and counted. A serverless
 * runtime may freeze a pending export after the response; `flush()` lets a handler await it before returning.
 */
export function createEmitter(
  config: ObservationConfig | undefined,
  fetcher: typeof fetch = fetch,
  timeoutMs = 3_000,
  log?: ObservationLog,
) {
  const counts = { emitted: 0, accepted: 0, failed: 0 };
  const pending = new Set<Promise<void>>();
  return {
    counts,
    emit(value: InvocationObservation): void {
      if (!config) return;
      counts.emitted += 1;
      const job = exportInvocation(
        value,
        { profile: "azure_invocation_boundary", timeoutMs, ...config },
        fetcher,
        log,
      )
        .then((result) => {
          if (result.state === "accepted_pending_readback") counts.accepted += 1;
          else counts.failed += 1;
        })
        .catch(() => {
          counts.failed += 1;
        })
        .finally(() => pending.delete(job));
      pending.add(job);
    },
    async flush() {
      await Promise.allSettled([...pending]);
    },
  };
}

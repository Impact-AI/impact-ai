// SPDX-License-Identifier: Apache-2.0

/**
 * The job's own Azure setup, read from the release marker. impact.ai reads the Azure setup's outputs through the
 * read-only Azure connection and writes the non-secret ones into `agent/release.json` (`azure.<environment>`): the tenant, the
 * subscription, the release identity's client ID, the private `release-inputs` container and impact.ai's trace endpoint. So a
 * person sets no GitHub variable for them.
 *
 * Run first in the job, for the job's environment. It prints nothing secret (there is none here) and exports, for the steps that
 * follow: `client-id`, `tenant-id`, `subscription-id`, `replay-container-url` and `otlp-traces-endpoint` as step outputs, and
 * the last two also as the environment variables the starter's scripts read (`IMPACT_REPLAY_CONTAINER_URL` and
 * `IMPACT_ENDPOINT`). A GitHub variable of the same name, where set, overrides the marker's value (the fallback, and the way to point somewhere else); a marker from before it carried these
 * fields works through the variables alone. Nothing is validated away silently: a value that is not what it should be is
 * refused, and the job stops before it asks Azure for anything.
 * Node 26, no dependencies.
 */

import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setting } from "./observe.ts";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CONTAINER = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/release-inputs$/u;
const TRACES = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/v1\/traces$/u;

/** The variables a person may still set: each overrides what the marker carries. */
export interface SetupVariables {
  AZURE_CLIENT_ID?: string | undefined;
  AZURE_TENANT_ID?: string | undefined;
  AZURE_SUBSCRIPTION_ID?: string | undefined;
  IMPACT_REPLAY_CONTAINER_URL?: string | undefined;
  IMPACT_ENDPOINT?: string | undefined;
  /** The earlier name of `IMPACT_ENDPOINT`, read when it is unset. */
  IMPACT_OTLP_TRACES_ENDPOINT?: string | undefined;
}

export interface EnvironmentSetup {
  readonly clientId: string;
  readonly tenantId: string;
  readonly subscriptionId: string;
  readonly replayContainerUrl: string;
  readonly otlpTracesEndpoint: string;
  /** Which of the five came from the marker and which from a variable, by output name, for the job's log. */
  readonly from: Readonly<Record<string, "marker" | "variable" | "none">>;
}

export class SetupFailure extends Error {
  // An explicit field, not a parameter property: Node's type stripping, which runs this file in the workflow, does not transform it.
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * What the marker names for one environment (nothing for a marker from before, or one that does not parse), then each value as
 * the variable overrides it. A value that is set but not of its shape is refused by name, never used.
 */
export function environmentSetup(
  markerText: string | undefined,
  environment: "development" | "production",
  variables: SetupVariables,
): EnvironmentSetup {
  let named: Record<string, unknown> = {};
  try {
    named = record(record(record(JSON.parse(markerText ?? "null")).azure)[environment]);
  } catch {
    /* a marker that does not parse names nothing */
  }
  const pick = (
    output: string,
    variable: string | undefined,
    marker: unknown,
    shape: RegExp,
  ): { value: string; from: "marker" | "variable" | "none" } => {
    const value = variable || (typeof marker === "string" ? marker : "");
    if (value === "") return { value: "", from: "none" };
    if (!shape.test(value)) throw new SetupFailure(`${output}_invalid`);
    return { value, from: variable ? "variable" : "marker" };
  };
  const client = pick("client-id", variables.AZURE_CLIENT_ID, named.clientId, GUID);
  const tenant = pick("tenant-id", variables.AZURE_TENANT_ID, named.tenantId, GUID);
  const subscription = pick(
    "subscription-id",
    variables.AZURE_SUBSCRIPTION_ID,
    named.subscriptionId,
    GUID,
  );
  const container = pick(
    "replay-container-url",
    variables.IMPACT_REPLAY_CONTAINER_URL,
    named.inputsContainerUrl,
    CONTAINER,
  );
  const traces = pick(
    "otlp-traces-endpoint",
    setting(variables, "IMPACT_ENDPOINT"),
    named.tracesEndpoint,
    TRACES,
  );
  return {
    clientId: client.value,
    tenantId: tenant.value,
    subscriptionId: subscription.value,
    replayContainerUrl: container.value,
    otlpTracesEndpoint: traces.value,
    from: {
      "client-id": client.from,
      "tenant-id": tenant.from,
      "subscription-id": subscription.from,
      "replay-container-url": container.from,
      "otlp-traces-endpoint": traces.from,
    },
  };
}

/** What the job's log says of where each value came from. Names only. */
export function setupLines(setup: EnvironmentSetup): string[] {
  return Object.entries(setup.from).map(([name, from]) =>
    from === "none"
      ? `${name}: not set. Set its GitHub variable, or let impact.ai's pull request carry it.`
      : `${name}: from ${from === "marker" ? "the release marker (impact.ai's pull request)" : "the GitHub variable"}.`,
  );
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
  const root = args.get("--definition-root") ?? ".";
  const markerText = await readFile(resolve(root, "agent/release.json"), "utf8").catch(
    () => undefined,
  );
  const setup = environmentSetup(markerText, environment, process.env as SetupVariables);
  for (const line of setupLines(setup)) process.stdout.write(`${line}\n`);
  const outputs = {
    "client-id": setup.clientId,
    "tenant-id": setup.tenantId,
    "subscription-id": setup.subscriptionId,
    "replay-container-url": setup.replayContainerUrl,
    "otlp-traces-endpoint": setup.otlpTracesEndpoint,
  };
  if (process.env.GITHUB_OUTPUT)
    await appendFile(
      process.env.GITHUB_OUTPUT,
      Object.entries(outputs)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
  // The scripts that follow read these two from the environment, as they did from the variables.
  if (process.env.GITHUB_ENV)
    await appendFile(
      process.env.GITHUB_ENV,
      `IMPACT_REPLAY_CONTAINER_URL=${setup.replayContainerUrl}\nIMPACT_ENDPOINT=${setup.otlpTracesEndpoint}\n`,
    );
  if (!setup.otlpTracesEndpoint)
    process.stdout.write(
      "::warning::impact.ai's trace endpoint is not known to this job, so the checks cannot report to impact.ai. Re-prepare the release with the Azure connection, or set IMPACT_ENDPOINT in this environment.\n",
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `setup-environment failed: ${error instanceof SetupFailure ? error.reason : "unexpected"}\n`,
    );
    process.exit(1);
  });
}

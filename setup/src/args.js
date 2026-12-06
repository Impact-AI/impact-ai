// SPDX-License-Identifier: Apache-2.0

// The command line: flags, the impact.ai origin, and the help text.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** The package's version, from its package.json. */
export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** What the command calls itself in the start request (`client`) and in its User-Agent. */
export const CLIENT = `@impactai/setup/${VERSION}`;

// PLACEHOLDER: the production app's origin, used when neither --url nor IMPACT_URL names one. Confirm it before the
// first release to npm; every other environment passes --url.
export const PRODUCTION_ORIGIN_PLACEHOLDER = "https://app.impact.ai";

export const AGENT_CHOICES = ["claude", "codex", "cursor"];

export class UsageError extends Error {}

export function usage() {
  return `Connect the application in this folder to impact.ai.

Usage: npx @impactai/setup [options]

It signs you in through the browser, writes one ingest key to .env, hands the instrumentation to the coding agent
installed on this computer (Claude Code, Codex or Cursor), runs the application once, and finishes when impact.ai has
received and checked its first trace.

Options:
  --url <origin>      impact.ai's address (default: IMPACT_URL, or ${PRODUCTION_ORIGIN_PLACEHOLDER})
  --agent <name>      the coding agent to use: claude, codex or cursor (default: the first installed, in that order)
  -y, --yes           answer yes to every question, for a run without a terminal
  -h, --help          show this help
  -v, --version       show the version

Exit codes:
  0  set up, and the first trace was checked
  3  set up, but no checked trace arrived in time
  1  failed: not allowed, stopped, the agent failed, or the run failed
  2  usage error
`;
}

function loopback(hostname) {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The origin to talk to, from --url or IMPACT_URL: https, or http on this computer only (the answers carry secrets).
 * @param {string} value
 * @returns {string}
 */
export function parseOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`--url: ${JSON.stringify(value)} is not an address (for example https://app.example.com)`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname))) {
    throw new UsageError(`--url: ${url.origin} must start with https:// (http:// only for this computer)`);
  }
  return url.origin;
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @returns {{ origin: string, agent: string | null, yes: boolean, help: boolean, version: boolean }}
 */
export function parse(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        url: { type: "string" },
        agent: { type: "string" },
        yes: { type: "boolean", short: "y" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  const agent = values.agent ?? null;
  if (agent !== null && !AGENT_CHOICES.includes(agent)) {
    throw new UsageError(`--agent: ${JSON.stringify(agent)} is not one of ${AGENT_CHOICES.join(", ")}`);
  }
  const help = Boolean(values.help);
  const version = Boolean(values.version);
  const origin = help || version ? "" : parseOrigin(values.url ?? env.IMPACT_URL ?? PRODUCTION_ORIGIN_PLACEHOLDER);
  return { origin, agent, yes: Boolean(values.yes), help, version };
}

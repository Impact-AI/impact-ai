// SPDX-License-Identifier: Apache-2.0

// The client side of the setup protocol with impact.ai, an OAuth 2.0 Device Authorization flow (RFC 8628): start a
// setup without credentials, collect its result once a signed-in person has allowed it in the browser, then report
// steps and read the setup's status with the setup token. impact.ai owns the protocol; this client reads only the
// fields it names and ignores the rest.

import { CLIENT } from "./args.js";

/** impact.ai could not be reached: no connection, a timeout, or a redirect (never followed, the answers carry secrets). */
export class Unreachable extends Error {}

function why(error) {
  const cause = error?.cause;
  if (cause?.code) return cause.code;
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "no answer in time";
  return error?.message || "no connection";
}

/**
 * Where the API answers for an app origin. A hosted impact.ai serves its API on the app host's own `api.` host, as the
 * app does; a stack on this computer serves it under the app's `/api` prefix.
 * @param {string} origin the app's origin, as parseOrigin returned it
 * @returns {string} the API's base, ending before `/v1`
 */
export function apiBase(origin) {
  const url = new URL(origin);
  return url.protocol === "https:" ? `https://api.${url.hostname}${url.port ? `:${url.port}` : ""}` : `${url.origin}/api`;
}

export class Service {
  /**
   * @param {string} origin the app's origin; the API is found from it (apiBase)
   * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options]
   */
  constructor(origin, { fetch = globalThis.fetch, timeoutMs = 15000 } = {}) {
    this.origin = origin;
    this.base = apiBase(origin);
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
  }

  /**
   * @param {string} method
   * @param {string} path
   * @param {{ token?: string, body?: unknown }} [options]
   * @returns {Promise<{ status: number, ok: boolean, body: any }>}
   */
  async request(method, path, { token, body } = {}) {
    const headers = { accept: "application/json", "user-agent": CLIENT };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    let response;
    try {
      response = await this.fetch(new URL(`${this.base}${path}`), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Unreachable(why(error));
    }
    let text = "";
    try {
      text = await response.text();
    } catch (error) {
      throw new Unreachable(why(error));
    }
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, ok: response.ok, body: parsed };
  }

  /** 1. Start a setup: `{ computer, folder, language, client }`, answered 201 with the device code and the allow URL. */
  start({ computer, folder, language }) {
    return this.request("POST", "/v1/setups", { body: { computer, folder, language, client: CLIENT } });
  }

  /** 3. Collect: always 200 with a status, and the result exactly once. */
  collect(deviceCode) {
    return this.request("POST", "/v1/setups/token", { body: { deviceCode } });
  }

  /** 4. Report a step with the setup token: 204. */
  report(setupId, token, step) {
    return this.request("POST", `/v1/setups/${encodeURIComponent(setupId)}/steps`, { token, body: step });
  }

  /** 5. The setup's status with the setup token. */
  status(setupId, token) {
    return this.request("GET", `/v1/setups/${encodeURIComponent(setupId)}`, { token });
  }
}

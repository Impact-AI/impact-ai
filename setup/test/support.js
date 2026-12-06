// SPDX-License-Identifier: Apache-2.0

// What the tests run the command against: a fake impact.ai that speaks the setup protocol, fake coding agents on the
// PATH, and folders of their own. Every name, key and address here is made up.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { main } from "../src/main.js";
import { which } from "../src/processes.js";

export const INGEST_KEY = "fake-ingest-key-4f2a9c";
export const SETUP_TOKEN = "fake-setup-token-77b1";
export const DEVICE_CODE = "fake-device-code-0c3e";
export const ENDPOINT = "https://ingest.example.com/v1/traces";
export const TASK = "Add OpenTelemetry tracing to this application's model calls (a fixture task).";

const temporary = [];

/** A directory that the test run removes at its end. */
export function scratch(prefix = "impact-setup-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

export function cleanUp() {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
}

function readBody(request) {
  return new Promise((resolve) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      text += chunk;
    });
    request.on("end", () => {
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve({ unparsed: text });
      }
    });
  });
}

export function allowedResult(origin, changes = {}) {
  return {
    status: "allowed",
    setupId: "stp_fixture1",
    setupToken: SETUP_TOKEN,
    ingestKey: INGEST_KEY,
    endpoint: ENDPOINT,
    workspace: { name: "Northwind", plan: "a field this client does not know" },
    product: { id: "prd_fixture", name: "Support assistant", contentMode: "full" },
    keyName: "Setup · fixture-laptop · 4 Dec 2026",
    task: TASK,
    progressUrl: `${origin}/setups/stp_fixture1`,
    environment: "development",
    futureField: { ignored: true },
    ...changes,
  };
}

/** A trace received, and then checked, on the second and third status reads. */
export function checkedOnThirdRead(read, { flagged = [] } = {}) {
  const trace = {
    at: "2026-12-04T10:04:00Z",
    operation: "responses.create",
    service: "support-assistant",
    environment: "development",
    captured: "full",
  };
  return {
    steps: {
      signedIn: "2026-12-04T10:01:00Z",
      instrumented: read >= 0 ? "2026-12-04T10:03:10Z" : null,
      running: "2026-12-04T10:03:40Z",
      traceReceived: read >= 1 ? trace : null,
      checked: read >= 2 ? { at: "2026-12-04T10:04:05Z", checks: 14, flagged } : null,
    },
    keyRevoked: false,
    traceUrl: read >= 1 ? "https://app.example.com/traces/tr_fixture" : null,
    end: null,
  };
}

/**
 * A fake impact.ai. `collect` is the sequence of statuses the token route answers; after an `allowed` it answers
 * `collected`, after any other last one it repeats it. `status(read)` answers the status route's nth read once
 * `traceWhen()` holds (before, every step is null); "down" closes the connection instead, 401 refuses the token.
 */
export async function fakeService({
  start = { status: 201 },
  interval = 0,
  collect = ["pending", "slow_down", "allowed"],
  allowed = {},
  status = checkedOnThirdRead,
  statusMode = "ok",
  traceWhen = () => true,
} = {}) {
  const state = { requests: [], steps: [], stepTimes: [], collects: 0, reads: 0, readsSinceTrace: 0 };
  let origin = "";
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    const url = new URL(request.url, "http://fixture");
    state.requests.push({ method: request.method, path: url.pathname, headers: request.headers, body });
    const send = (code, payload) => {
      response.writeHead(code, payload === undefined ? {} : { "content-type": "application/json" });
      response.end(payload === undefined ? undefined : JSON.stringify(payload));
    };
    const authorized = request.headers.authorization === `Bearer ${SETUP_TOKEN}`;
    if (request.method === "POST" && url.pathname === "/api/v1/setups") {
      if (start.status !== 201) return send(start.status, { error: "refused" });
      return send(201, {
        setupId: "stp_fixture1",
        deviceCode: DEVICE_CODE,
        userCode: "WDJB-MJHT",
        allowUrl: start.allowUrl ?? `${origin}/setup/allow?code=WDJB-MJHT`,
        expiresAt: "2026-12-04T10:10:00Z",
        interval,
      });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/setups/token") {
      if (body?.deviceCode !== DEVICE_CODE) return send(400, { error: "unknown device code" });
      const index = state.collects++;
      let answer = collect[Math.min(index, collect.length - 1)];
      if (index >= collect.length && answer === "allowed") answer = "collected";
      return send(200, answer === "allowed" ? allowedResult(origin, allowed) : { status: answer });
    }
    if (request.method === "POST" && url.pathname === "/api/v1/setups/stp_fixture1/steps") {
      if (!authorized) return send(401, { error: "token" });
      state.steps.push(body);
      state.stepTimes.push(Date.now());
      return send(204);
    }
    if (request.method === "GET" && url.pathname === "/api/v1/setups/stp_fixture1") {
      if (statusMode === "down") return request.socket.destroy();
      if (statusMode === 401 || !authorized) return send(401, { error: "token" });
      state.reads++;
      // no trace before the application could have sent one
      if (!traceWhen()) return send(200, { steps: {}, keyRevoked: false, traceUrl: null, end: null });
      return send(200, status(state.readsSinceTrace++));
    }
    return send(404, { error: "no such route" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

const FAKE_AGENT = `#!/usr/bin/env node
// A fake coding agent: records how it was called, then does what FAKE_AGENT_MODE says.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const program = path.basename(process.argv[1]);
if (process.argv[2] === "--version") {
  console.log(process.env.FAKE_GROK_VERSION || "grok 2.1.0");
  process.exit(0);
}
let input = "";
try { input = readFileSync(0, "utf8"); } catch {}
if (process.env.FAKE_AGENT_LOG) {
  appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({
    program, argv: process.argv.slice(2), stdin: input, cwd: process.cwd(),
    key: process.env.IMPACT_API_KEY ?? null, endpoint: process.env.IMPACT_ENDPOINT ?? null,
    dotenv: existsSync(".env") ? readFileSync(".env", "utf8") : null,
  }) + "\\n");
}
const mode = process.env.FAKE_AGENT_MODE || "success";
const done = [
  "Added OpenTelemetry to the model calls.",
  "",
  "- IMPACT-RUN: \`node app.cjs\`",
  "IMPACT-SERVICE: support-assistant",
  "IMPACT-ENVIRONMENT: development",
];
// FAKE_AGENT_MS: how long the agent works before it answers.
if (process.env.FAKE_AGENT_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_AGENT_MS));
if (mode === "error") {
  console.error("the agent could not finish");
  process.exit(4);
}
if (mode === "unsupported") {
  writeFileSync("partial.txt", "what the agent changed");
  console.log(["Go is not something I can instrument here.", "IMPACT-RUN: go run .", "IMPACT-SERVICE: support-assistant", "IMPACT-UNSUPPORTED: Go"].join("\\n"));
  process.exit(0);
}
if (mode === "commit") {
  writeFileSync("instrumentation.txt", "added");
  execFileSync("git", ["add", "instrumentation.txt"]);
  execFileSync("git", ["commit", "-q", "-m", "Add tracing"]);
}
if (mode === "prints-key") console.log("I read .env anyway:\\n" + (existsSync(".env") ? readFileSync(".env", "utf8") : "(no .env)"));
writeFileSync("instrumentation.txt", "added");
console.log((mode === "norun" ? done.filter((line) => !line.includes("IMPACT-RUN")) : done).join("\\n"));
`;

const FAKE_APP = `// The application the fake agent names: records the variables it was given, prints the key (which the command must
// hide), and exits with FAKE_APP_EXIT; with FAKE_APP_SERVE it keeps running until stopped.
const { writeFileSync } = require("node:fs");
writeFileSync("run.json", JSON.stringify({ key: process.env.IMPACT_API_KEY, endpoint: process.env.IMPACT_ENDPOINT, pid: process.pid }));
console.log("the application ran with " + process.env.IMPACT_API_KEY);
if (process.env.FAKE_APP_SERVE) setInterval(() => {}, 1000);
else process.exit(Number(process.env.FAKE_APP_EXIT || 0));
`;

/** git itself: the first program on this computer's PATH that is not a script wrapping it, else the first. */
function gitProgram() {
  const found = [];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = which("git", { PATH: dir });
    if (candidate) found.push(candidate);
  }
  const binary = found.find((candidate) => readFileSync(candidate).subarray(0, 2).toString() !== "#!");
  return binary ?? found[0];
}

/**
 * A PATH with the fake agents named and the tools the tests need (node, git), and nothing else of this computer's:
 * no real coding agent is ever found.
 */
export function fakePath(agents = ["claude", "codex", "grok"]) {
  const bin = scratch("impact-setup-bin-");
  for (const program of agents) {
    const file = path.join(bin, program);
    writeFileSync(file, FAKE_AGENT);
    chmodSync(file, 0o755);
  }
  const tools = scratch("impact-setup-tools-");
  symlinkSync(process.execPath, path.join(tools, "node"));
  symlinkSync(gitProgram(), path.join(tools, "git"));
  return `${bin}${path.delimiter}${tools}`;
}

/** A fake browser that writes the address it was asked to open. */
export function fakeBrowser() {
  const dir = scratch("impact-setup-browser-");
  const file = path.join(dir, "browser");
  writeFileSync(file, `#!/bin/sh\nprintf '%s' "$1" > "${path.join(dir, "opened")}"\n`);
  chmodSync(file, 0o755);
  return { program: file, opened: path.join(dir, "opened") };
}

export function baseEnv(extra = {}) {
  const home = scratch("impact-setup-home-");
  const gitconfig = path.join(home, ".gitconfig");
  writeFileSync(gitconfig, "");
  return {
    PATH: fakePath(),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_AUTHOR_NAME: "Fixture Person",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_NAME: "Fixture Person",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
    BROWSER: "none",
    FAKE_AGENT_LOG: path.join(home, "agent.jsonl"),
    ...extra,
  };
}

function git(cwd, env, ...args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

/**
 * An application folder: a Python manifest and the fake application; with `repository`, a git repository with one
 * commit; `dirty` adds an uncommitted file; `files` adds more.
 */
export function appFolder(env, { repository = true, dirty = false, files = {} } = {}) {
  const dir = path.join(scratch("impact-setup-app-"), "support-assistant");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "requirements.txt"), "openai\n");
  writeFileSync(path.join(dir, "app.cjs"), FAKE_APP);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  if (repository) {
    git(dir, env, "init", "-q", "-b", "main");
    git(dir, env, "config", "core.hooksPath", path.join(dir, ".git", "no-hooks"));
    git(dir, env, "config", "commit.gpgsign", "false");
    git(dir, env, "add", "-A");
    git(dir, env, "commit", "-q", "-m", "The application");
  }
  if (dirty) writeFileSync(path.join(dir, "notes.txt"), "work in progress\n");
  return dir;
}

export function head(dir, env) {
  return git(dir, env, "rev-parse", "HEAD");
}

class Collector extends Writable {
  constructor() {
    super();
    this.text = "";
  }

  _write(chunk, _encoding, callback) {
    this.text += chunk.toString();
    callback();
  }
}

/** Run the command in-process; `second` milliseconds stand for a second of the protocol. */
export async function runSetup(argv, { cwd, env, input = "", second = 2 }) {
  const stdout = new Collector();
  const stderr = new Collector();
  const stdin = new PassThrough();
  stdin.end(input);
  const code = await main(argv, {
    cwd,
    env,
    stdin,
    stdout,
    stderr,
    second,
    signals: null,
    exit: (exitCode) => {
      throw new Error(`exit ${exitCode}`);
    },
  });
  return { code, stdout: stdout.text, stderr: stderr.text, output: stdout.text + stderr.text };
}

// SPDX-License-Identifier: Apache-2.0

// The command from start to end against a fake impact.ai, fake coding agents and folders of its own.

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import {
  DEVICE_CODE,
  ENDPOINT,
  INGEST_KEY,
  SETUP_TOKEN,
  TASK,
  appFolder,
  baseEnv,
  checkedOnThirdRead,
  cleanUp,
  fakeBrowser,
  fakePath,
  fakeService,
  head,
  runSetup,
} from "./support.js";

let service;

afterEach(async () => {
  await service?.close();
  service = undefined;
});
after(cleanUp);

/** Whether a process runs: not gone, and not a zombie waiting for a parent to read its end. */
function alive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch (error) {
    if (error.code === "ENOENT") return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the fake application has run in the folder: its trace can only come after. */
function appRan(dir) {
  return () => existsSync(path.join(dir, "run.json"));
}

function agentCalls(env) {
  if (!existsSync(env.FAKE_AGENT_LOG)) return [];
  return readFileSync(env.FAKE_AGENT_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function noSecretIn(text) {
  for (const secret of [INGEST_KEY, SETUP_TOKEN, DEVICE_CODE]) assert.ok(!text.includes(secret), `a secret was printed:\n${text}`);
}

test("a clean repository is set up and ends checked: key in .env, task to Claude Code, run once, exit 0", async () => {
  const browser = fakeBrowser();
  const env = baseEnv({ BROWSER: browser.program });
  const dir = appFolder(env);
  service = await fakeService({ traceWhen: appRan(dir) });
  const result = await runSetup(["--url", service.origin], { cwd: dir, env, input: "\n" });
  assert.equal(result.code, 0, result.output);

  // started with the computer, the folder and the language, and the allow page opened and printed
  const startRequest = service.state.requests.find((r) => r.path === "/api/v1/setups");
  assert.equal(startRequest.body.folder, "support-assistant");
  assert.equal(startRequest.body.language, "python");
  assert.match(startRequest.body.client, /^@impactai\/setup\/\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  assert.ok(startRequest.body.computer.length > 0 && startRequest.body.computer.length <= 63);
  assert.equal(readFileSync(browser.opened, "utf8"), `${service.origin}/setup/allow?code=WDJB-MJHT`);
  assert.match(result.stdout, /setup\/allow\?code=WDJB-MJHT/);
  assert.equal(service.state.collects, 3, "pending, slow_down, allowed");

  // what was allowed, and the key in .env only
  assert.match(result.stdout, /Workspace {2}Northwind/);
  assert.match(result.stdout, /Product {4}Support assistant/);
  assert.match(result.stdout, /Key {8}Setup · fixture-laptop · 4 Dec 2026/);
  assert.match(result.stdout, /Message text is sent: this Product keeps full content\./);
  assert.equal(
    readFileSync(path.join(dir, ".env"), "utf8"),
    `IMPACT_API_KEY=${INGEST_KEY}\nIMPACT_ENDPOINT=${ENDPOINT}\n`,
  );
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), ".env\n");
  noSecretIn(result.output);

  // the agent got impact.ai's task and the command's request, no key, and Claude Code's narrow permissions
  const [call] = agentCalls(env);
  assert.equal(call.program, "claude");
  assert.ok(call.stdin.startsWith(TASK));
  assert.match(call.stdin, /IMPACT-RUN: </);
  assert.match(call.stdin, /Do not commit, push/);
  assert.equal(call.key, null);
  assert.equal(call.endpoint, null);
  assert.equal(call.dotenv, null, "while the agent works, the folder holds no .env of this setup");
  for (const secret of [INGEST_KEY, SETUP_TOKEN]) assert.ok(!JSON.stringify(call).includes(secret));
  assert.deepEqual(call.argv.slice(0, 5), ["-p", "--permission-mode", "acceptEdits", "--output-format", "text"]);
  assert.ok(call.argv.includes("Bash(pip install *)"));
  assert.ok(call.argv.includes("Read(./.env)"));

  // instrumented, then running with service, environment and command; the run had the two variables
  const steps = service.state.steps;
  assert.deepEqual(steps, [
    { step: "instrumented" },
    { step: "running", service: "support-assistant", environment: "development", command: "node app.cjs" },
  ]);
  const ran = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
  assert.equal(ran.key, INGEST_KEY);
  assert.equal(ran.endpoint, ENDPOINT);
  assert.match(result.stdout, /the application ran with \[ingest key\]/);

  // trace received, then checked, with the trace's address
  assert.match(result.stdout, /Trace received at \d\d:\d\d from support-assistant: responses\.create in development, message text captured\./);
  assert.match(result.stdout, /Checked: 14 checks ran, nothing flagged\n {2}https:\/\/app\.example\.com\/traces\/tr_fixture/);
  for (const request of service.state.requests.filter((r) => r.path.startsWith("/api/v1/setups/stp_"))) {
    assert.equal(request.headers.authorization, `Bearer ${SETUP_TOKEN}`);
  }
});

test("flagged checks are named", async () => {
  service = await fakeService({ status: (read) => checkedOnThirdRead(read, { flagged: ["prompt-injection", "pii"] }) });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /Checked: 14 checks ran, flagged: prompt-injection, pii/);
});

test("a dirty tree names its files and stops on no: nothing changed, no sign-in", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env, { dirty: true });
  writeFileSync(path.join(dir, "draft.py"), "print('draft')\n");
  const result = await runSetup(["--url", service.origin], { cwd: dir, env, input: "n\n" });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /has 2 uncommitted files/);
  assert.match(result.stderr, /^Failed: stopped\. Nothing was changed\.$/m);
  assert.equal(service.state.requests.length, 0);
  assert.ok(!existsSync(path.join(dir, ".env")));
  assert.ok(!existsSync(path.join(dir, ".gitignore")));
  assert.deepEqual(agentCalls(env), []);
});

test("a dirty tree goes on when the person says yes", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env, { dirty: true });
  const result = await runSetup(["--url", service.origin], { cwd: dir, env, input: "y\n\n" });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /has 1 uncommitted file;/);
});

test("without a terminal and without --yes a question is answered no", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env, { dirty: true });
  const result = await runSetup(["--url", service.origin], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Run with --yes/);
  assert.equal(service.state.requests.length, 0);
});

test("a key already in .env is replaced only when the person says so, keeping the other lines", async () => {
  service = await fakeService();
  const env = baseEnv();
  const original = "OPENAI_API_KEY=placeholder-value\nIMPACT_API_KEY=old-key-value\n# a comment\n";
  const dir = appFolder(env, { files: { ".env": original, ".gitignore": "node_modules/\n.env\n" } });

  const refused = await runSetup(["--url", service.origin], { cwd: dir, env, input: "n\n" });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Failed: stopped/);
  assert.equal(readFileSync(path.join(dir, ".env"), "utf8"), original);
  assert.equal(service.state.requests.length, 0);

  const replaced = await runSetup(["--url", service.origin], { cwd: dir, env, input: "y\n\n" });
  assert.equal(replaced.code, 0, replaced.output);
  assert.equal(
    readFileSync(path.join(dir, ".env"), "utf8"),
    `OPENAI_API_KEY=placeholder-value\nIMPACT_API_KEY=${INGEST_KEY}\n# a comment\nIMPACT_ENDPOINT=${ENDPOINT}\n`,
  );
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules/\n.env\n", "already ignored");
});

test("a .gitignore without .env gets it, in a folder outside git too", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env, { repository: false, files: { ".gitignore": "__pycache__/" } });
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), "__pycache__/\n.env\n");
  assert.match(result.stdout, /added \.env to \.gitignore/);
});

for (const [answer, why] of [
  ["denied", /The setup was denied/],
  ["expired", /expired before anyone allowed it/],
]) {
  test(`${answer} ends "Failed: not allowed" with exit 1 and nothing written`, async () => {
    service = await fakeService({ collect: ["pending", answer] });
    const env = baseEnv();
    const dir = appFolder(env);
    const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^Failed: not allowed\./m);
    assert.match(result.stderr, why);
    assert.ok(!existsSync(path.join(dir, ".env")));
    assert.deepEqual(agentCalls(env), []);
  });
}

test("a result already collected hands nothing out again: not allowed", async () => {
  service = await fakeService({ collect: ["collected"] });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed: not allowed\. This setup's result was already collected/);
});

test("nobody allowing within 10 minutes ends not allowed", async () => {
  service = await fakeService({ collect: ["pending"], interval: 5 });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env, second: 1 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed: not allowed\. Nobody allowed the setup within 10 minutes/);
  // asked every 5 seconds for 600: no more than 120 times
  assert.ok(service.state.collects <= 120 && service.state.collects >= 20, String(service.state.collects));
});

test("slow_down adds 5 seconds to the interval", async () => {
  service = await fakeService({ collect: ["slow_down", "slow_down", "pending"], interval: 5 });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env, second: 1 });
  assert.equal(result.code, 1);
  // 5, then 10, then 15 seconds apart for the rest of 600: 5 + 10 + 15 * 39 = 600
  assert.ok(service.state.collects <= 42, String(service.state.collects));
});

test("an allow address on another origin is never opened: exit 1 before anything changes", async () => {
  service = await fakeService({ start: { status: 201, allowUrl: "https://elsewhere.example/setup/allow?code=WDJB-MJHT" } });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /allow address is not on http:\/\/127\.0\.0\.1:\d+, so it was not opened/);
  assert.ok(!service.state.requests.some((r) => r.path === "/api/v1/setups/token"));
});

test("a start refused for too many setups fails with exit 1 before anything changes", async () => {
  service = await fakeService({ start: { status: 429 } });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /too many setups were started from this address/);
});

test("impact.ai unreachable at the start fails with exit 1", async () => {
  service = await fakeService();
  const origin = service.origin;
  await service.close();
  service = undefined;
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed: impact\.ai cannot be reached at http:\/\/127\.0\.0\.1:\d+ \(ECONNREFUSED\)/);
});

test("an agent that fails ends Failed at Instrumented with its exit, reported, exit 1", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "error" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^Failed at Instrumented: Claude Code exited with code 4\./m);
  assert.match(result.stdout, / {2}\| the agent could not finish/);
  assert.deepEqual(service.state.steps, [
    { step: "ended", end: { kind: "failed", at: "instrumented", reason: "Claude Code exited with code 4" } },
  ]);
});

test("an agent that names an unsupported language changes nothing further and points to the exporter route", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "unsupported" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed at Instrumented: Claude Code could not cover Go\. Nothing more was changed/);
  assert.match(result.stderr, /OTEL_EXPORTER_OTLP_TRACES_ENDPOINT {2}the value of IMPACT_ENDPOINT/);
  assert.match(result.stderr, /OTEL_EXPORTER_OTLP_TRACES_HEADERS {3}authorization=Bearer%20<the value of IMPACT_API_KEY>/);
  assert.ok(!existsSync(path.join(dir, "run.json")), "the application was not run");
  assert.ok(existsSync(path.join(dir, "partial.txt")), "the agent's changes stay");
  assert.deepEqual(service.state.steps, [
    { step: "ended", end: { kind: "failed", at: "instrumented", reason: "Claude Code could not cover: Go" } },
  ]);
  noSecretIn(result.output);
});

test("an agent that commits fails the setup: HEAD moved", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "commit" });
  const dir = appFolder(env);
  const before = head(dir, env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.notEqual(head(dir, env), before);
  assert.match(result.stderr, new RegExp(`Failed at Instrumented: Claude Code committed \\(HEAD moved from ${before.slice(0, 12)}`));
  assert.ok(!existsSync(path.join(dir, "run.json")));
  assert.deepEqual(service.state.steps, [
    { step: "ended", end: { kind: "failed", at: "instrumented", reason: "Claude Code committed: HEAD moved" } },
  ]);
});

test("an agent that reads .env finds no key of this setup there: it is written once the agent has finished", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "prints-key" });
  const original = "OPENAI_API_KEY=placeholder-value\n";
  const dir = appFolder(env, { files: { ".env": original, ".gitignore": ".env\n" } });
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  const [call] = agentCalls(env);
  assert.equal(call.dotenv, original, "the agent saw .env as it was, without the setup's key");
  assert.match(result.stdout, /I read \.env anyway:\n {2}\| OPENAI_API_KEY=placeholder-value\n/);
  assert.ok(readFileSync(path.join(dir, ".env"), "utf8").includes(`IMPACT_API_KEY=${INGEST_KEY}`), "written after the agent");
  noSecretIn(result.output);
});

test("a .env that git tracks stops the setup before sign-in: the key would be committed with it", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env, { files: { ".env": "OPENAI_API_KEY=placeholder-value\n" } });
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^Failed: git tracks this folder's \.env, .*git rm --cached \.env.*Nothing was changed\.$/m);
  assert.equal(service.state.requests.length, 0, "no sign-in, so no key was made");
  assert.equal(readFileSync(path.join(dir, ".env"), "utf8"), "OPENAI_API_KEY=placeholder-value\n");
  assert.ok(!existsSync(path.join(dir, ".gitignore")));
  assert.deepEqual(agentCalls(env), []);
});

test("Claude Code comes first when several agents are installed; --agent picks another", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes", "--agent", "codex"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  const [call] = agentCalls(env);
  assert.equal(call.program, "codex");
  assert.deepEqual(call.argv, ["exec", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "-"]);
  assert.ok(call.stdin.startsWith(TASK));
  assert.match(result.stdout, /Coding agent: Codex/);
});

test("Codex outside a git repository skips its repository check, and runs from the folder", async () => {
  service = await fakeService();
  const env = baseEnv({ PATH: fakePath(["codex"]) });
  const dir = appFolder(env, { repository: false });
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  const [call] = agentCalls(env);
  assert.ok(call.argv.includes("--skip-git-repo-check"));
  assert.equal(call.cwd, dir);
});

test("Cursor runs as the Grok Build CLI with dontAsk and narrow allow rules, the task as its prompt", async () => {
  service = await fakeService();
  const env = baseEnv({ PATH: fakePath(["grok"]) });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  const [call] = agentCalls(env);
  assert.equal(call.program, "grok");
  assert.deepEqual(call.argv.slice(0, 2), ["--no-auto-update", "-p"]);
  assert.ok(call.argv[2].startsWith(TASK));
  const flags = call.argv.slice(3);
  assert.deepEqual(flags.slice(0, 6), ["--output-format", "plain", "--permission-mode", "dontAsk", "--sandbox", "workspace"]);
  assert.ok(flags.join(" ").includes("--allow Read --allow Grep --allow Edit --allow Bash(npm install) --allow Bash(npm install *)"));
  assert.ok(flags.join(" ").includes("--deny Bash(git commit *)"));
});

test("a legacy grok or cursor-agent alone is no agent: the person is told how to update, nothing changes", async () => {
  service = await fakeService();
  const env = baseEnv({ PATH: fakePath(["grok", "cursor-agent"]), FAKE_GROK_VERSION: "grok 1.4.2" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed: no coding agent is installed/);
  assert.match(result.stderr, /grok update --channel unified/);
  assert.match(result.stderr, /cursor-agent update --channel grok/);
  assert.equal(service.state.requests.length, 0);
});

test("--agent names an agent that is not installed: exit 1 before sign-in", async () => {
  service = await fakeService();
  const env = baseEnv({ PATH: fakePath(["claude"]) });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes", "--agent", "codex"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed: Codex is not installed/);
  assert.equal(service.state.requests.length, 0);
});

test("no trace in 15 minutes ends with what to check, reports no-trace, exit 3", async () => {
  service = await fakeService({ status: () => ({ steps: { traceReceived: null, checked: null }, end: null }) });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 3, result.output);
  assert.match(result.stdout, /^No trace has arrived in 15 minutes\.$/m);
  assert.match(result.stdout, /reads IMPACT_API_KEY and IMPACT_ENDPOINT/);
  assert.match(result.stdout, /can reach https:\/\/ingest\.example\.com from this computer/);
  assert.match(result.stdout, /Follow this setup at http:\/\/127\.0\.0\.1:\d+\/setups\/stp_fixture1/);
  assert.deepEqual(service.state.steps.at(-1), { step: "ended", end: { kind: "no-trace" } });
  // every 3 seconds for what is left of the 15 minutes
  assert.ok(service.state.reads > 100 && service.state.reads <= 301, String(service.state.reads));
});

test("the 15 minutes count from the run, so a coding agent that takes 10 minutes never shortens them", async () => {
  service = await fakeService({ status: () => ({ steps: { traceReceived: null, checked: null }, end: null }) });
  const second = 2;
  const env = baseEnv({ FAKE_AGENT_MS: String(600 * second) });
  const dir = appFolder(env);
  const began = Date.now();
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env, second });
  assert.equal(result.code, 3, result.output);
  assert.match(result.stdout, /^No trace has arrived in 15 minutes\.$/m);
  const at = (step) => service.state.stepTimes[service.state.steps.findIndex((each) => each.step === step)];
  assert.ok(at("running") - began >= 600 * second, "the agent took its 10 minutes before the run");
  assert.ok(at("ended") - at("running") >= 900 * second, String(at("ended") - at("running")));
});

test("impact.ai unreachable while waiting: retried for the rest of the wait, then exit 3", async () => {
  service = await fakeService({ statusMode: "down" });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 3, result.output);
  assert.match(result.stdout, /impact\.ai cannot be reached \([^)]*\); trying again until/);
  assert.match(result.stdout, /No trace has arrived in 15 minutes: impact\.ai could not be reached until the wait ended\./);
  const reads = service.state.requests.filter((r) => r.method === "GET").length;
  assert.ok(reads > 100, String(reads));
});

test("a trace received but not checked in time ends exit 3 and reports unchecked", async () => {
  service = await fakeService({ status: (read) => checkedOnThirdRead(Math.min(read, 1)) });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 3, result.output);
  assert.match(result.stdout, /Trace received at/);
  assert.match(result.stdout, /The trace that arrived at \d\d:\d\d was not checked in time\./);
  assert.deepEqual(service.state.steps.at(-1), { step: "ended", end: { kind: "unchecked" } });
});

test("a setup token refused while waiting stops the wait: exit 3", async () => {
  service = await fakeService({ statusMode: 401 });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 3, result.output);
  assert.match(result.stdout, /no longer accepts this setup's token/);
});

test("a run that fails before any trace ends Failed at Running, reported, exit 1", async () => {
  service = await fakeService({ status: () => ({ steps: {}, end: null }) });
  const env = baseEnv({ FAKE_APP_EXIT: "2" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /^Failed at Running: node app\.cjs exited with code 2, and no trace arrived\.$/m);
  assert.deepEqual(service.state.steps.at(-1), {
    step: "ended",
    end: { kind: "failed", at: "running", reason: "the run exited with code 2" },
  });
});

test("a run that keeps serving is stopped once its trace is checked", async () => {
  const env = baseEnv({ FAKE_APP_SERVE: "1" });
  const dir = appFolder(env);
  service = await fakeService({ traceWhen: appRan(dir) });
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /Stopping the application the setup started\./);
  const { pid } = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
  let running = alive(pid);
  for (let attempt = 0; attempt < 50 && running; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    running = alive(pid);
  }
  assert.equal(running, false, "the application is still running");
});

test("declining the run stops before it, reported at running, exit 1", async () => {
  service = await fakeService();
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin], { cwd: dir, env, input: "n\n" });
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /Failed: stopped before the run/);
  assert.ok(!existsSync(path.join(dir, "run.json")));
  assert.deepEqual(service.state.steps.at(-1), {
    step: "ended",
    end: { kind: "failed", at: "running", reason: "stopped before the run" },
  });
});

test("an agent that names no run command: the person types one", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "norun" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin], { cwd: dir, env, input: "node app.cjs\ny\n" });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /named no command that runs the application/);
  assert.equal(service.state.steps[1].command, "node app.cjs");
});

test("an agent that names no run command, with --yes: Failed at Running", async () => {
  service = await fakeService();
  const env = baseEnv({ FAKE_AGENT_MODE: "norun" });
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /Failed at Running: no command to run the application/);
});

test("metadata-only Products say so", async () => {
  service = await fakeService({
    allowed: { product: { id: "prd_fixture", name: "Support assistant", contentMode: "metadata" } },
  });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /Message text stays out: this Product keeps metadata only\./);
});

test("a task that holds the key is never handed to the agent", async () => {
  service = await fakeService({ allowed: { task: `Use the key ${INGEST_KEY} directly.` } });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /task for the coding agent held a secret/);
  assert.deepEqual(agentCalls(env), []);
  noSecretIn(result.output);
});

test("an ingest address that is not https is refused before .env is written", async () => {
  service = await fakeService({ allowed: { endpoint: "http://ingest.example.com/v1/traces" } });
  const env = baseEnv();
  const dir = appFolder(env);
  const result = await runSetup(["--url", service.origin, "--yes"], { cwd: dir, env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Failed at Signed in: the ingest address impact\.ai gave is not an https address/);
  assert.ok(!existsSync(path.join(dir, ".env")));
  assert.deepEqual(service.state.steps, [
    { step: "ended", end: { kind: "failed", at: "signed-in", reason: "the ingest address is not https" } },
  ]);
});

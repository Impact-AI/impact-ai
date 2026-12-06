// SPDX-License-Identifier: Apache-2.0

// The parts on their own: flags, the agent's reply, the prompt, .env and .gitignore, the folder, what is printed.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { PRODUCTION_ORIGIN_PLACEHOLDER, UsageError, parse, parseOrigin } from "../src/args.js";
import { INSTALLS, composePrompt, invocation, parseReply } from "../src/agents.js";
import { ensureIgnored, formatValue, holdsKey, readEnvValues, writeEnv } from "../src/dotenv.js";
import { describeChecked, describeTrace } from "../src/main.js";
import { computerName, detectLanguage, folderName } from "../src/project.js";
import { Terminal } from "../src/terminal.js";
import { apiBase } from "../src/service.js";
import { cleanUp, scratch } from "./support.js";

after(cleanUp);

test("the origin: https, or http on this computer only; IMPACT_URL, then the production placeholder", () => {
  assert.equal(parseOrigin("https://app.example.com/some/path"), "https://app.example.com");
  assert.equal(parseOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.equal(parseOrigin("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(parseOrigin("http://[::1]:8080"), "http://[::1]:8080");
  assert.throws(() => parseOrigin("http://app.example.com"), UsageError);
  assert.throws(() => parseOrigin("ftp://app.example.com"), UsageError);
  assert.throws(() => parseOrigin("not an address"), UsageError);
  assert.equal(parse([], {}).origin, PRODUCTION_ORIGIN_PLACEHOLDER);
  assert.equal(parse([], { IMPACT_URL: "https://staging.example.com" }).origin, "https://staging.example.com");
  assert.equal(parse(["--url", "https://dev.example.com"], { IMPACT_URL: "https://staging.example.com" }).origin, "https://dev.example.com");
});

test("the flags", () => {
  assert.deepEqual(parse(["--agent", "cursor", "-y"], {}), {
    origin: PRODUCTION_ORIGIN_PLACEHOLDER,
    agent: "cursor",
    yes: true,
    help: false,
    version: false,
  });
  assert.throws(() => parse(["--agent", "copilot"], {}), UsageError);
  assert.throws(() => parse(["--unknown"], {}), UsageError);
  assert.throws(() => parse(["positional"], {}), UsageError);
  assert.equal(parse(["--help", "--url", "http://not-checked.example.com"], {}).help, true);
});

test("the reply's machine-readable lines, wherever the agent formats them", () => {
  const reply = [
    "I added OpenTelemetry. To run it: `python -m app.smoke`.",
    "```",
    "IMPACT-RUN: python -m app.smoke",
    "```",
    "- **IMPACT-SERVICE**: `support-assistant`",
    "IMPACT-ENVIRONMENT: development",
    "IMPACT-UNSUPPORTED: none",
    "impact-unsupported: <a library or language you could not instrument>",
  ].join("\n");
  assert.deepEqual(parseReply(reply), {
    run: "python -m app.smoke",
    service: "support-assistant",
    environment: "development",
    unsupported: [],
  });
  assert.deepEqual(parseReply("IMPACT-RUN: node a.js\nIMPACT-RUN: node b.js\nIMPACT-UNSUPPORTED: Go\nIMPACT-UNSUPPORTED: Rust\n").unsupported, ["Go", "Rust"]);
  assert.equal(parseReply("IMPACT-RUN: node b.js\n").run, "node b.js");
  assert.deepEqual(parseReply("nothing here"), { run: null, service: null, environment: null, unsupported: [] });
});

test("the prompt is impact.ai's task and the command's request, and asks for the lines it reads", () => {
  const prompt = composePrompt("The task.\n");
  assert.ok(prompt.startsWith("The task.\n\n---\n"));
  for (const line of ["IMPACT-RUN: <", "IMPACT-SERVICE: <", "IMPACT-ENVIRONMENT: <", "IMPACT-UNSUPPORTED: <"]) {
    assert.ok(prompt.includes(`\n${line}`), line);
  }
  assert.match(prompt, /Do not commit, push, create a branch or open a pull request/);
  assert.match(prompt, /writes IMPACT_API_KEY and IMPACT_ENDPOINT to this folder's \.env once you finish/);
  assert.match(prompt, /Do not\n {2}read, print, copy or change \.env/);
});

test("each agent's invocation: non-interactive, narrow, the prompt where the agent reads it", () => {
  const claude = invocation({ id: "claude" }, "PROMPT", { inRepository: true });
  assert.equal(claude.input, "PROMPT");
  assert.ok(!claude.args.includes("PROMPT"));
  assert.ok(!claude.args.some((arg) => /bypass|dangerously/.test(arg) || arg.endsWith("auto")));
  const allowed = claude.args.slice(claude.args.indexOf("--allowedTools") + 1, claude.args.indexOf("--disallowedTools"));
  assert.deepEqual(allowed, INSTALLS.map((command) => `Bash(${command})`));
  assert.deepEqual(claude.args.slice(claude.args.indexOf("--disallowedTools") + 1), [
    "Bash(git commit *)",
    "Bash(git push *)",
    "Bash(gh *)",
    "Read(./.env)",
    "Edit(./.env)",
  ]);
  const codex = invocation({ id: "codex" }, "PROMPT", { inRepository: false });
  assert.equal(codex.input, "PROMPT");
  assert.ok(!codex.args.some((arg) => /danger|yolo|bypass/.test(arg)));
  assert.equal(codex.args.at(-1), "-");
  const cursor = invocation({ id: "cursor" }, "PROMPT", { inRepository: true });
  assert.equal(cursor.args[cursor.args.indexOf("-p") + 1], "PROMPT");
  assert.ok(!cursor.args.some((arg) => /always-approve|yolo|dangerously/.test(arg)));
});

test(".env: the two variables replace their lines or are added, other lines stay, a new file is the owner's only", () => {
  const dir = scratch();
  assert.equal(holdsKey(dir), false);
  writeEnv(dir, { IMPACT_API_KEY: "fixture-key-1", IMPACT_ENDPOINT: "https://ingest.example.com/v1/traces" });
  assert.equal(statSync(path.join(dir, ".env")).mode & 0o777, 0o600);
  assert.equal(holdsKey(dir), true);
  writeFileSync(
    path.join(dir, ".env"),
    "A=1\nexport IMPACT_API_KEY=old\nB=2\nIMPACT_API_KEY=older\r\nIMPACT_ENDPOINT=x",
  );
  writeEnv(dir, { IMPACT_API_KEY: "fixture-key-2", IMPACT_ENDPOINT: "https://ingest.example.com/v1/traces" });
  assert.equal(
    readFileSync(path.join(dir, ".env"), "utf8"),
    "A=1\nIMPACT_API_KEY=fixture-key-2\nB=2\nIMPACT_ENDPOINT=https://ingest.example.com/v1/traces\n",
  );
  assert.deepEqual(readEnvValues(dir, ["IMPACT_API_KEY", "B"]), { IMPACT_API_KEY: "fixture-key-2", B: "2" });
  writeFileSync(path.join(dir, ".env"), "IMPACT_API_KEY=\n");
  assert.equal(holdsKey(dir), false, "an empty value holds no key");
});

test(".env values: plain ones bare, others quoted, never a line break", () => {
  assert.equal(formatValue("abc_DEF-123.x"), "abc_DEF-123.x");
  assert.equal(formatValue("https://ingest.example.com/v1/traces"), "https://ingest.example.com/v1/traces");
  assert.equal(formatValue("has space"), "'has space'");
  assert.equal(formatValue("it's"), '"it\'s"');
  assert.throws(() => formatValue("two\nlines"));
  assert.throws(() => formatValue(""));
  const dir = scratch();
  writeEnv(dir, { IMPACT_API_KEY: "a b", IMPACT_ENDPOINT: 'say "it\'s"' });
  assert.deepEqual(readEnvValues(dir, ["IMPACT_API_KEY", "IMPACT_ENDPOINT"]), {
    IMPACT_API_KEY: "a b",
    IMPACT_ENDPOINT: 'say "it\'s"',
  });
});

test(".gitignore: created, added to, or left as it is when .env is already ignored", () => {
  const dir = scratch();
  assert.equal(ensureIgnored(dir, null), "created");
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), ".env\n");
  assert.equal(ensureIgnored(dir, null), "ignored");
  writeFileSync(path.join(dir, ".gitignore"), "dist");
  assert.equal(ensureIgnored(dir, false), "added");
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), "dist\n.env\n");
  writeFileSync(path.join(dir, ".gitignore"), "*.env\n");
  assert.equal(ensureIgnored(dir, null), "ignored");
  assert.equal(ensureIgnored(dir, true), "ignored");
});

test("the folder: its language from its manifests, its name and the computer's", () => {
  const dir = scratch();
  const python = path.join(dir, "py");
  const js = path.join(dir, "js");
  const other = path.join(dir, "go");
  for (const each of [python, js, other]) mkdirSync(each);
  writeFileSync(path.join(python, "pyproject.toml"), "");
  writeFileSync(path.join(python, "package.json"), "{}");
  writeFileSync(path.join(js, "package.json"), "{}");
  writeFileSync(path.join(other, "go.mod"), "");
  assert.equal(detectLanguage(python), "python");
  assert.equal(detectLanguage(js), "javascript");
  assert.equal(detectLanguage(other), "other");
  assert.equal(folderName(python), "py");
  assert.equal(folderName(path.join(dir, "x".repeat(120))).length, 100);
  assert.equal(computerName("fixture-laptop.example.com"), "fixture-laptop");
  assert.equal(computerName("y".repeat(80)).length, 63);
});

test("what is printed of a trace and its checks", () => {
  const trace = { at: "2026-12-04T10:04:00Z", operation: "chat", service: "svc", environment: "development", captured: "metadata" };
  assert.match(describeTrace(trace), /^Trace received at \d\d:\d\d from svc: chat in development, metadata only\.$/);
  assert.equal(describeChecked({ checks: 1, flagged: [] }), "Checked: 1 check ran, nothing flagged");
  assert.equal(describeChecked({ checks: 14, flagged: ["a", "b"] }), "Checked: 14 checks ran, flagged: a, b");
});

test("the terminal hides every secret it was told of", () => {
  let text = "";
  const sink = { write: (chunk) => (text += chunk) };
  const terminal = new Terminal({ stdin: process.stdin, stdout: sink, stderr: sink, yes: true });
  terminal.secret("fixture-secret-value");
  terminal.line("before fixture-secret-value after");
  terminal.quote("fixture-secret-value");
  assert.equal(text, "before [ingest key] after\n  | [ingest key]\n");
});

test("the API is on the app host's api. host when hosted, and under /api on this computer", () => {
  assert.equal(apiBase("https://app.example.com"), "https://api.app.example.com");
  assert.equal(apiBase("https://app.example.com:8443"), "https://api.app.example.com:8443");
  assert.equal(apiBase("http://localhost:5173"), "http://localhost:5173/api");
  assert.equal(apiBase("http://127.0.0.1:30486"), "http://127.0.0.1:30486/api");
});

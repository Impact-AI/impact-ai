// SPDX-License-Identifier: Apache-2.0

// The command as npx runs it: plain JavaScript started by node, its exit codes the process's own.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { INGEST_KEY, appFolder, baseEnv, cleanUp, fakeService } from "./support.js";

const BIN = fileURLToPath(new URL("../bin/impact-ai-setup.js", import.meta.url));
const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

after(cleanUp);

function run(args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("the package runs its one bin, plain JavaScript with no dependencies", () => {
  assert.deepEqual(PACKAGE.bin, { "impact-ai-setup": "bin/impact-ai-setup.js" });
  assert.equal(PACKAGE.dependencies, undefined);
  assert.equal(PACKAGE.type, "module");
  assert.ok(readFileSync(BIN, "utf8").startsWith("#!/usr/bin/env node\n"));
});

test("--help and --version exit 0; a wrong flag exits 2", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.output, /Usage: npx @impactai\/setup/);
  const version = await run(["--version"]);
  assert.deepEqual(version, { code: 0, output: `${PACKAGE.version}\n` });
  assert.equal((await run(["--agent", "nobody"])).code, 2);
  assert.equal((await run(["--url", "http://app.example.com"])).code, 2);
});

test("the whole setup, as a process, at the protocol's own pace: exit 0", async () => {
  const service = await fakeService({ collect: ["allowed"], status: () => ({
    steps: {
      traceReceived: { at: "2026-12-04T10:04:00Z", operation: "chat", service: "support-assistant", environment: "development", captured: "full" },
      checked: { at: "2026-12-04T10:04:05Z", checks: 3, flagged: [] },
    },
    traceUrl: "https://app.example.com/traces/tr_fixture",
  }) });
  try {
    const env = baseEnv();
    const dir = appFolder(env);
    const result = await run(["--url", service.origin, "--yes"], { cwd: dir, env });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Checked: 3 checks ran, nothing flagged/);
    assert.ok(!result.output.includes(INGEST_KEY));
  } finally {
    await service.close();
  }
});

test("Ctrl-C while waiting for the trace reports where it stopped and exits 1", async () => {
  const service = await fakeService({ collect: ["allowed"], status: () => ({ steps: {}, end: null }) });
  try {
    const env = baseEnv();
    const dir = appFolder(env);
    const child = spawn(process.execPath, [BIN, "--url", service.origin, "--yes"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const closed = new Promise((resolve) => child.on("close", resolve));
    for (let waited = 0; !service.state.steps.some((step) => step.step === "running") && waited < 15000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    child.kill("SIGINT");
    assert.equal(await closed, 1, output);
    assert.match(output, /^Failed: stopped\.$/m);
    assert.deepEqual(service.state.steps.at(-1), {
      step: "ended",
      end: { kind: "failed", at: "running", reason: "stopped by the person running the setup" },
    });
  } finally {
    await service.close();
  }
});

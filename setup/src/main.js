// SPDX-License-Identifier: Apache-2.0

// npx @impactai/setup, run in an application's folder: checks that it may go on, signs in through the browser, writes
// one ingest key to .env, hands one task to the coding agent on this computer, runs the application once, and finishes
// when impact.ai has received and checked its trace. The ingest key goes to .env and to the run's environment only:
// never to the terminal, the agent's task, a log or a commit.
//
// Ends: 0 checked; 3 set up, but no checked trace in time (or impact.ai could not be reached while waiting); 1 failed
// (not allowed, stopped, the agent failed, the run failed); 2 usage.

import path from "node:path";
import { VERSION, UsageError, parse, usage } from "./args.js";
import { AGENTS, composePrompt, findAgent, invocation, parseReply } from "./agents.js";
import { ENDPOINT, KEY, ensureIgnored, holdsKey, readEnvValues, writeEnv } from "./dotenv.js";
import { openBrowser, start } from "./processes.js";
import {
  computerName,
  detectLanguage,
  folderName,
  gitIgnores,
  gitTracks,
  gitState,
  headMoved,
  uncommittedFiles,
} from "./project.js";
import { Service } from "./service.js";
import { Terminal } from "./terminal.js";

export const EXIT = { checked: 0, failed: 1, usage: 2, unchecked: 3 };

// The protocol's times, in seconds.
const ALLOW_WINDOW = 10 * 60; // a setup lives 10 minutes until allowed
const TRACE_WINDOW = 15 * 60; // the command waits for a checked trace at most 15 minutes after the run starts
const STATUS_EVERY = 3;
const SLOW_DOWN = 5;
const RUN_GRACE = 10; // after a run that failed, how long a trace it sent before failing may take to arrive

const STEP_NAMES = { "signed-in": "Signed in", instrumented: "Instrumented", running: "Running" };

/** The command has said how it ended; `code` is its exit code. */
class Ended extends Error {
  constructor(code) {
    super(`ended with ${code}`);
    this.code = code;
  }
}

function clip(text, max = 200) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/** HH:MM in the computer's time zone. */
export function clock(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "--:--";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function isAddress(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname));
  } catch {
    return false;
  }
}

/** The environment without the setup's variables: the agent never holds the key. */
function withoutKeys(env) {
  const copy = { ...env };
  delete copy[KEY];
  delete copy[ENDPOINT];
  return copy;
}

/** Whether an address is on the origin the command was given: the only one it opens in a browser. */
function sameOrigin(address, origin) {
  try {
    return new URL(address).origin === origin;
  } catch {
    return false;
  }
}

export function describeTrace(trace) {
  const captured =
    trace.captured === "full"
      ? "message text captured"
      : trace.captured === "metadata"
        ? "metadata only"
        : trace.captured
          ? `${trace.captured} captured`
          : "";
  const what = [trace.operation, trace.environment ? `in ${trace.environment}` : ""].filter(Boolean).join(" ");
  return `Trace received at ${clock(trace.at)} from ${trace.service || "the application"}${what ? `: ${what}` : ""}${
    captured ? `, ${captured}` : ""
  }.`;
}

export function describeChecked(checked) {
  const count = Number(checked.checks) || 0;
  const flagged = Array.isArray(checked.flagged) ? checked.flagged.filter((name) => typeof name === "string") : [];
  const ran = `${count} ${count === 1 ? "check" : "checks"} ran`;
  return `Checked: ${ran}, ${flagged.length ? `flagged: ${flagged.join(", ")}` : "nothing flagged"}`;
}

function contentLine(product) {
  if (product?.contentMode === "full") return "Message text is sent: this Product keeps full content.";
  if (product?.contentMode === "metadata") return "Message text stays out: this Product keeps metadata only.";
  return null;
}

/**
 * Run the command.
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, stdin?: NodeJS.ReadableStream,
 *           stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, second?: number, fetch?: typeof fetch,
 *           signals?: NodeJS.EventEmitter | null, exit?: (code: number) => void }} [context]
 *   `second` is how many milliseconds a second of the protocol lasts: 1000, except in tests.
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, context = {}) {
  const ctx = {
    env: context.env ?? process.env,
    cwd: context.cwd ?? process.cwd(),
    stdin: context.stdin ?? process.stdin,
    stdout: context.stdout ?? process.stdout,
    stderr: context.stderr ?? process.stderr,
    second: context.second ?? 1000,
    fetch: context.fetch ?? globalThis.fetch,
    signals: context.signals === undefined ? process : context.signals,
    exit: context.exit ?? ((code) => process.exit(code)),
  };
  let options;
  try {
    options = parse(argv, ctx.env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    ctx.stderr.write(`${error.message}\nRun npx @impactai/setup --help for the options.\n`);
    return EXIT.usage;
  }
  if (options.help) {
    ctx.stdout.write(usage());
    return EXIT.checked;
  }
  if (options.version) {
    ctx.stdout.write(`${VERSION}\n`);
    return EXIT.checked;
  }
  return new Setup(options, ctx).run();
}

class Setup {
  constructor(options, ctx) {
    this.options = options;
    this.ctx = ctx;
    this.folder = path.resolve(ctx.cwd);
    this.say = new Terminal({ stdin: ctx.stdin, stdout: ctx.stdout, stderr: ctx.stderr, yes: options.yes });
    this.service = new Service(options.origin, { fetch: ctx.fetch });
    /** The allowed result, once collected: setupId, setupToken, ingestKey, endpoint, task, ... */
    this.setup = null;
    /** The step being attempted once signed in, the `at` of a failure: signed-in, instrumented or running. */
    this.step = null;
    this.ended = false;
    this.processes = new Set();
  }

  seconds(count) {
    return count * this.ctx.second;
  }

  async run() {
    const interrupt = () => {
      this.interrupt();
    };
    this.ctx.signals?.on("SIGINT", interrupt);
    try {
      return await this.steps();
    } catch (error) {
      if (error instanceof Ended) return error.code;
      const at = this.step ? ` at ${STEP_NAMES[this.step]}` : "";
      this.say.error(`Failed${at}: ${error?.message ?? error}`);
      if (this.setup && this.step && !this.ended) {
        await this.end({ kind: "failed", at: this.step, reason: String(error?.message ?? error) });
      }
      return EXIT.failed;
    } finally {
      this.ctx.signals?.removeListener("SIGINT", interrupt);
      for (const running of this.processes) running.stop();
      this.say.close();
    }
  }

  /** Ctrl-C: stop what the command started, report where it stopped, end with 1. A second Ctrl-C ends at once. */
  async interrupt() {
    if (this.interrupted) {
      this.ctx.exit(EXIT.failed);
      return;
    }
    this.interrupted = true;
    for (const running of this.processes) running.stop();
    this.say.error("");
    this.say.error("Failed: stopped.");
    if (this.setup && this.step && !this.ended) {
      await this.end({ kind: "failed", at: this.step, reason: "stopped by the person running the setup" });
    }
    this.ctx.exit(EXIT.failed);
  }

  /** Say why it failed, report the end once signed in, and end with 1. */
  async fail(message, reason, more = []) {
    this.say.error(message);
    for (const line of more) this.say.error(line);
    if (this.setup && this.step && !this.ended) await this.end({ kind: "failed", at: this.step, reason: reason ?? message });
    throw new Ended(EXIT.failed);
  }

  async report(step) {
    try {
      return (await this.service.report(this.setup.setupId, this.setup.setupToken, step)).ok;
    } catch {
      return false;
    }
  }

  async end(end) {
    this.ended = true;
    const reported = end.reason === undefined ? end : { ...end, reason: clip(this.say.redact(end.reason)) };
    await this.report({ step: "ended", end: reported });
  }

  async steps() {
    const { folder } = this;
    const { env } = this.ctx;
    const name = folderName(folder);
    const language = detectLanguage(folder);
    const computer = computerName();
    this.say.line(`impact.ai setup ${VERSION}`);
    this.say.line(`  Folder     ${name} (${language === "other" ? "no Python or JavaScript manifest" : language})`);
    this.say.line(`  Computer   ${computer}`);
    this.say.line(`  impact.ai  ${this.options.origin}`);
    this.say.line();

    // Before anything: a tracked .env, uncommitted work, a key already in .env, a coding agent. Stopping here changes
    // nothing.
    const repository = gitState(folder, env);
    this.repository = repository;
    if (repository && gitTracks(folder, env, ".env")) {
      await this.fail(
        "Failed: git tracks this folder's .env, so the ingest key would be committed with it. Stop tracking it " +
          "(git rm --cached .env), commit that, and run the setup again. Nothing was changed.",
      );
    }
    if (repository) {
      const count = uncommittedFiles(folder, env);
      if (count > 0) {
        this.say.line(
          `This folder's git repository has ${count} uncommitted ${count === 1 ? "file" : "files"}; ` +
            "the coding agent's changes would mix with them.",
        );
        if (!(await this.say.confirm("Go on?"))) await this.fail("Failed: stopped. Nothing was changed.");
      }
    }
    if (holdsKey(folder)) {
      this.say.line(`This folder's .env already holds ${KEY}; the setup writes a new key in its place.`);
      if (!(await this.say.confirm(`Replace ${KEY} in .env?`))) await this.fail("Failed: stopped. Nothing was changed.");
    }
    const found = findAgent(this.options.agent, env);
    if (!found.agent) {
      const missing = this.options.agent ? `${AGENTS[this.options.agent].name} is not installed` : "no coding agent is installed";
      await this.fail(
        `Failed: ${missing}. Install Claude Code, Codex or Cursor's CLI (now the Grok Build CLI, grok), ` +
          "or name an installed one with --agent. Nothing was changed.",
        undefined,
        found.notes,
      );
    }
    this.say.line(`Coding agent: ${found.agent.name}`);
    this.say.line();

    const allowed = await this.signIn({ computer, folder: name, language });
    await this.signedIn(allowed);
    const reply = await this.instrument(found, Boolean(repository));
    return this.runOnce(reply, name);
  }

  /** Start a setup, open its allow page, and collect the result once a person allows it. */
  async signIn(body) {
    let started;
    try {
      started = await this.service.start(body);
    } catch (error) {
      await this.fail(`Failed: impact.ai cannot be reached at ${this.options.origin} (${error.message}). Nothing was changed.`);
    }
    if (!started.ok) {
      const why =
        started.status === 429
          ? "too many setups were started from this address; try again in a few minutes"
          : `impact.ai answered ${started.status}`;
      await this.fail(`Failed: the setup could not start: ${why}. Nothing was changed.`);
    }
    const setup = started.body ?? {};
    if (typeof setup.deviceCode !== "string" || !setup.deviceCode || typeof setup.allowUrl !== "string") {
      await this.fail("Failed: impact.ai's answer held no device code or allow address. Nothing was changed.");
    }
    this.say.secret(setup.deviceCode);
    if (!sameOrigin(setup.allowUrl, this.options.origin)) {
      await this.fail(`Failed: impact.ai's allow address is not on ${this.options.origin}, so it was not opened. Nothing was changed.`);
    }
    let interval = Number.isFinite(setup.interval) && setup.interval >= 0 ? setup.interval : 5;
    const opened = openBrowser(setup.allowUrl, this.ctx.env);
    this.say.line(opened ? "Allow the setup in the browser, or open this address:" : "Open this address in a browser to allow the setup:");
    this.say.line(`  ${setup.allowUrl}`);
    if (typeof setup.userCode === "string") this.say.line(`  Its code is ${setup.userCode}.`);
    this.say.line("An Owner or Admin of the Workspace allows it. Waiting up to 10 minutes...");

    const deadline = Date.now() + this.seconds(ALLOW_WINDOW);
    let unreachable = false;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(this.seconds(interval), remaining));
      let answer;
      try {
        answer = await this.service.collect(setup.deviceCode);
      } catch (error) {
        if (!unreachable) this.say.line(`impact.ai cannot be reached (${error.message}); trying again.`);
        unreachable = true;
        continue;
      }
      unreachable = false;
      if (answer.status === 429) {
        interval += SLOW_DOWN;
        continue;
      }
      if (answer.status >= 500) continue;
      if (!answer.ok) await this.fail(`Failed: not allowed (impact.ai answered ${answer.status}). Nothing was changed.`);
      const status = answer.body?.status;
      if (status === "slow_down") interval += SLOW_DOWN;
      else if (status === "denied") await this.fail("Failed: not allowed. The setup was denied. Nothing was changed.");
      else if (status === "expired") {
        await this.fail("Failed: not allowed. The setup expired before anyone allowed it. Nothing was changed.");
      } else if (status === "collected") {
        await this.fail(
          "Failed: not allowed. This setup's result was already collected, and impact.ai hands it out only once: " +
            "run the command again. Nothing was changed.",
        );
      } else if (status === "allowed") return answer.body;
      // pending, or a status this version does not know: ask again after the interval
    }
    return this.fail("Failed: not allowed. Nobody allowed the setup within 10 minutes. Nothing was changed.");
  }

  /** Hold the result and say what was allowed. The key reaches .env only once the coding agent has finished. */
  async signedIn(allowed) {
    for (const secret of [allowed.ingestKey, allowed.setupToken]) this.say.secret(secret);
    if (typeof allowed.setupId === "string" && typeof allowed.setupToken === "string" && allowed.setupToken) {
      this.setup = allowed;
    }
    this.step = "signed-in";
    const missing = ["setupId", "setupToken", "ingestKey", "endpoint", "task"].filter(
      (field) => typeof allowed[field] !== "string" || !allowed[field],
    );
    if (missing.length) {
      await this.fail(`Failed at Signed in: impact.ai's answer held no ${missing.join(", ")}.`, `the answer held no ${missing.join(", ")}`);
    }
    if (!isAddress(allowed.endpoint)) {
      await this.fail("Failed at Signed in: the ingest address impact.ai gave is not an https address.", "the ingest address is not https");
    }
    if ([allowed.ingestKey, allowed.setupToken].some((secret) => allowed.task.includes(secret))) {
      await this.fail(
        "Failed at Signed in: impact.ai's task for the coding agent held a secret, so it was not handed over.",
        "the agent's task held a secret",
      );
    }
    this.say.line("Signed in.");
    this.say.line(`  Workspace  ${allowed.workspace?.name ?? "-"}`);
    this.say.line(`  Product    ${allowed.product?.name ?? "-"}`);
    this.say.line(`  Key        ${allowed.keyName ?? "-"}`);
    const content = contentLine(allowed.product);
    if (content) this.say.line(`  ${content}`);
    this.say.line();
  }

  /**
   * Write the key to .env (and .env to .gitignore), once the coding agent has finished: while it works, the folder it
   * can read holds no key of this setup.
   */
  async writeKey() {
    try {
      const repository = this.repository;
      const ignored = ensureIgnored(this.folder, repository ? gitIgnores(this.folder, this.ctx.env, ".env") : null);
      writeEnv(this.folder, { [KEY]: this.setup.ingestKey, [ENDPOINT]: this.setup.endpoint });
      const note = { created: "; created .gitignore with .env", added: "; added .env to .gitignore", ignored: "" }[ignored];
      this.say.line(`Wrote ${KEY} and ${ENDPOINT} to .env${note}.`);
    } catch (error) {
      const why = error.code || error.message;
      await this.fail(
        `Failed at Instrumented: could not write .env (${why}). The working tree stays as the agent left it.`,
        `could not write .env (${why})`,
      );
    }
  }

  /** Hand the task to the coding agent and read its reply; it must not commit. */
  async instrument({ agent, path: program }, inRepository) {
    this.step = "instrumented";
    const { args, input } = invocation(agent, composePrompt(this.setup.task), { inRepository });
    const before = gitState(this.folder, this.ctx.env);
    this.say.line(`${agent.name} is adding the instrumentation. This can take a few minutes.`);
    const running = start(program, args, {
      cwd: this.folder,
      env: withoutKeys(this.ctx.env),
      input,
      onLine: (line) => this.say.quote(line),
    });
    this.processes.add(running);
    const result = await running.exited;
    this.processes.delete(running);
    if (result.error) {
      await this.fail(`Failed at Instrumented: ${agent.name} could not start (${result.error}).`, `${agent.name} could not start (${result.error})`);
    }
    if (result.code !== 0) {
      const exit = result.code === null ? `was stopped (${result.signal})` : `exited with code ${result.code}`;
      await this.fail(
        `Failed at Instrumented: ${agent.name} ${exit}. The working tree stays as it left it.`,
        `${agent.name} ${exit}`,
      );
    }
    const after = gitState(this.folder, this.ctx.env);
    if (headMoved(before, after)) {
      await this.fail(
        `Failed at Instrumented: ${agent.name} committed (HEAD moved from ${before.head?.slice(0, 12) ?? "no commit"} to ` +
          `${after.head?.slice(0, 12) ?? "no commit"}), and the setup lets no coding agent commit. Review what it ` +
          "committed with git log -p before you push anything.",
        `${agent.name} committed: HEAD moved`,
      );
    }
    await this.writeKey();
    const reply = parseReply(result.stdout);
    if (reply.unsupported.length) {
      const names = reply.unsupported.join(", ");
      await this.fail(
        `Failed at Instrumented: ${agent.name} could not cover ${names}. Nothing more was changed, and the working ` +
          "tree stays as the agent left it.",
        `${agent.name} could not cover: ${names}`,
        [
          "To send its traces anyway, set an OpenTelemetry exporter by hand, from the two variables in .env:",
          `  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  the value of ${ENDPOINT}`,
          `  OTEL_EXPORTER_OTLP_TRACES_HEADERS   authorization=Bearer%20<the value of ${KEY}>`,
        ],
      );
    }
    await this.report({ step: "instrumented" });
    this.say.line(`Instrumented by ${agent.name}.`);
    return reply;
  }

  /** Run the application once, after the person confirms, and wait for its trace to be received and checked. */
  async runOnce(reply, folder) {
    this.step = "running";
    const service = reply.service ?? folder;
    const environment = reply.environment ?? this.setup.environment ?? "development";
    let command = reply.run;
    if (!command) {
      this.say.line("The coding agent named no command that runs the application.");
      command = await this.say.ask("Which command runs it once, from this folder? (empty to stop)");
      if (!command) {
        await this.fail(
          `Failed at Running: no command to run the application. Run it yourself with ${KEY} and ${ENDPOINT} from .env ` +
            "to send its first trace.",
          "no command to run the application",
        );
      }
    }
    this.say.line(`  Service    ${service}${reply.service ? "" : " (the folder's name: the agent named none)"}`);
    this.say.line(`  Run        ${command}`);
    if (!(await this.say.confirm(`Run it once now, with ${KEY} and ${ENDPOINT} from .env?`, { defaultYes: true }))) {
      await this.fail(
        "Failed: stopped before the run. The instrumentation and .env stay; run the application to send its first trace.",
        "stopped before the run",
      );
    }
    const values = readEnvValues(this.folder, [KEY, ENDPOINT]);
    // The wait counts from here, as impact.ai's does: the coding agent's time never shortens it.
    const runningAt = Date.now();
    await this.report({ step: "running", service, environment, command });
    this.say.line(`Running ${service} in ${environment}: ${command}`);
    const app = start(command, [], {
      cwd: this.folder,
      env: { ...this.ctx.env, [KEY]: values[KEY] ?? this.setup.ingestKey, [ENDPOINT]: values[ENDPOINT] ?? this.setup.endpoint },
      shell: true,
      settleOn: "exit",
      onLine: (line) => this.say.quote(line),
    });
    this.processes.add(app);
    return this.waitForTrace(app, command, runningAt);
  }

  async waitForTrace(app, command, runningAt) {
    const deadline = runningAt + this.seconds(TRACE_WINDOW);
    let runEnd = null;
    app.exited.then((result) => {
      runEnd = { ...result, at: Date.now() };
    });
    let received = null;
    let unreachable = false;
    let stopped = null;
    this.say.line(`Waiting for its first trace, until ${clock(deadline)}.`);
    for (;;) {
      let status = null;
      try {
        const answer = await this.service.status(this.setup.setupId, this.setup.setupToken);
        if (unreachable) this.say.line("impact.ai can be reached again.");
        unreachable = false;
        if (answer.status === 401) {
          stopped = "impact.ai no longer accepts this setup's token: the setup ended or expired.";
          break;
        }
        if (answer.ok) status = answer.body;
      } catch (error) {
        if (!unreachable) this.say.line(`impact.ai cannot be reached (${error.message}); trying again until ${clock(deadline)}.`);
        unreachable = true;
      }
      const steps = status?.steps ?? {};
      if (steps.traceReceived && !received) {
        received = steps.traceReceived;
        this.say.line(describeTrace(received));
      }
      if (steps.checked) {
        this.say.line(describeChecked(steps.checked));
        if (typeof status.traceUrl === "string") this.say.line(`  ${status.traceUrl}`);
        if (!runEnd) this.say.line("Stopping the application the setup started.");
        return EXIT.checked;
      }
      if (status?.keyRevoked) {
        stopped = "The setup's key was revoked in impact.ai.";
        break;
      }
      if (status?.end) {
        stopped = "impact.ai ended this setup.";
        break;
      }
      if (runEnd && runEnd.code !== 0 && !received && Date.now() - runEnd.at >= this.seconds(RUN_GRACE)) {
        const exit = runEnd.error
          ? `could not start (${runEnd.error})`
          : runEnd.code === null
            ? `was stopped (${runEnd.signal})`
            : `exited with code ${runEnd.code}`;
        await this.fail(`Failed at Running: ${command} ${exit}, and no trace arrived.`, `the run ${exit}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(this.seconds(STATUS_EVERY), remaining));
    }
    app.stop();
    const follow = typeof this.setup.progressUrl === "string" ? `Follow this setup at ${this.setup.progressUrl}` : null;
    if (received) {
      this.say.line(`The trace that arrived at ${clock(received.at)} was not checked in time.${stopped ? ` ${stopped}` : ""}`);
      if (!stopped) await this.end({ kind: "unchecked" });
    } else if (stopped) {
      this.say.line(stopped);
    } else {
      this.say.line(
        unreachable
          ? "No trace has arrived in 15 minutes: impact.ai could not be reached until the wait ended."
          : "No trace has arrived in 15 minutes.",
      );
      this.say.line("Check that:");
      this.say.line(`  - the application reads ${KEY} and ${ENDPOINT} (from .env or its environment) when it starts;`);
      this.say.line(`  - it can reach ${new URL(this.setup.endpoint).origin} from this computer;`);
      this.say.line("  - the run makes at least one model call.");
      await this.end({ kind: "no-trace" });
    }
    if (follow) this.say.line(follow);
    return EXIT.unchecked;
  }
}

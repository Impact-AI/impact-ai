// SPDX-License-Identifier: Apache-2.0

// What the person sees and answers. Everything printed passes through the redaction of the secrets the command holds,
// so that the ingest key never reaches the terminal, even when an agent or the application prints it.

const REDACTED = "[ingest key]";

/** Reads a stream one line at a time; null once it has ended. */
class Lines {
  constructor(stream) {
    this.stream = stream;
    this.buffer = "";
    this.queue = [];
    this.waiting = [];
    this.ended = false;
    this.started = false;
  }

  begin() {
    if (this.started) return;
    this.started = true;
    this.stream.setEncoding?.("utf8");
    this.stream.on("data", (chunk) => {
      this.buffer += chunk;
      let at = this.buffer.indexOf("\n");
      while (at !== -1) {
        this.push(this.buffer.slice(0, at).replace(/\r$/, ""));
        this.buffer = this.buffer.slice(at + 1);
        at = this.buffer.indexOf("\n");
      }
    });
    this.stream.on("end", () => {
      if (this.buffer) this.push(this.buffer);
      this.buffer = "";
      this.ended = true;
      for (const resolve of this.waiting.splice(0)) resolve(null);
    });
    this.stream.on("error", () => {
      this.ended = true;
      for (const resolve of this.waiting.splice(0)) resolve(null);
    });
  }

  push(line) {
    const resolve = this.waiting.shift();
    if (resolve) resolve(line);
    else this.queue.push(line);
  }

  next() {
    this.begin();
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.ended) return Promise.resolve(null);
    this.stream.resume?.();
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  close() {
    if (this.started) this.stream.pause?.();
  }
}

export class Terminal {
  /**
   * @param {{ stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream,
   *           yes: boolean }} io
   */
  constructor({ stdin, stdout, stderr, yes }) {
    this.stdout = stdout;
    this.stderr = stderr;
    this.yes = yes;
    this.lines = new Lines(stdin);
    this.secrets = [];
  }

  /** Never print this value again. */
  secret(value) {
    if (typeof value === "string" && value.length >= 4 && !this.secrets.includes(value)) this.secrets.push(value);
  }

  redact(text) {
    let out = String(text);
    for (const secret of this.secrets) out = out.split(secret).join(REDACTED);
    return out;
  }

  line(text = "") {
    this.stdout.write(`${this.redact(text)}\n`);
  }

  error(text) {
    this.stderr.write(`${this.redact(text)}\n`);
  }

  /** A line of another program's output, indented under the command's own. */
  quote(text) {
    this.stdout.write(`  | ${this.redact(text)}\n`);
  }

  /**
   * A yes-or-no question. --yes answers yes; an ended input (no terminal) answers no.
   * @param {string} question
   * @param {{ defaultYes?: boolean }} [options]
   */
  async confirm(question, { defaultYes = false } = {}) {
    const hint = defaultYes ? "[Y/n]" : "[y/N]";
    if (this.yes) {
      this.line(`${question} ${hint} yes (--yes)`);
      return true;
    }
    this.stdout.write(`${this.redact(question)} ${hint} `);
    const answer = await this.lines.next();
    if (answer === null) {
      this.line("");
      this.line("No answer (no terminal): taken as no. Run with --yes to answer yes without a terminal.");
      return false;
    }
    const word = answer.trim().toLowerCase();
    if (word === "") return defaultYes;
    return word === "y" || word === "yes";
  }

  /** A line of text the person types; null without an answer, and with --yes (nobody to type it). */
  async ask(question) {
    if (this.yes) return null;
    this.stdout.write(`${this.redact(question)} `);
    const answer = await this.lines.next();
    return answer === null ? null : answer.trim() || null;
  }

  close() {
    this.lines.close();
  }
}

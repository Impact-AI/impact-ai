// SPDX-License-Identifier: Apache-2.0

// Finding programs, running them with their output read line by line, stopping them, and opening the browser.

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

const WINDOWS = process.platform === "win32";

/**
 * The full path of a program on the PATH, or null.
 * @param {string} command
 * @param {Record<string, string | undefined>} env
 */
export function which(command, env) {
  const directories = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const extensions = WINDOWS ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!WINDOWS) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

function quoteForCmd(arg) {
  return `"${arg.replace(/"/g, '""')}"`;
}

/** The processes of a process group, from ps. */
function groupMembers(group) {
  const listed = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
  if (listed.status !== 0) return [];
  return listed.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, pgid]) => pgid === group && pid > 0)
    .map(([pid]) => pid);
}

/** Calls onLine for each line of a stream, the last one too when it has no line break. */
function eachLine(stream, onLine) {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    let at = pending.indexOf("\n");
    while (at !== -1) {
      onLine(pending.slice(0, at).replace(/\r$/, ""));
      pending = pending.slice(at + 1);
      at = pending.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (pending) onLine(pending.replace(/\r$/, ""));
    pending = "";
  });
}

/**
 * Start a program in a process group of its own (so that it can be stopped with everything it started), its stdin
 * given `input` and closed, its output read line by line.
 * @param {string} file the program, or with `shell` a command line
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string | undefined>, input?: string, shell?: boolean,
 *           onLine?: (line: string, stream: "stdout" | "stderr") => void, settleOn?: "close" | "exit" }} options
 *   settleOn: "close" waits for the output to end too (for a reply that is read whole), "exit" only for the process
 *   (for an application that may leave a child holding its output)
 */
export function start(file, args, { cwd, env, input, shell = false, onLine = () => {}, settleOn = "close" }) {
  let command = file;
  let commandArgs = args;
  let useShell = shell;
  if (!shell && WINDOWS && /\.(?:cmd|bat)$/i.test(file)) {
    // Node runs a .cmd or .bat file only through cmd.exe; the arguments here are the command's own flags.
    command = [quoteForCmd(file), ...args.map(quoteForCmd)].join(" ");
    commandArgs = [];
    useShell = true;
  }
  const child = spawn(command, commandArgs, {
    cwd,
    env,
    shell: useShell,
    detached: !WINDOWS,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  const exited = new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    child.on("error", (error) => settle({ code: null, signal: null, error: error.code || error.message, stdout }));
    child.on(settleOn, (code, signal) => settle({ code, signal, error: null, stdout }));
  });
  eachLine(child.stdout, (line) => {
    stdout += `${line}\n`;
    onLine(line, "stdout");
  });
  eachLine(child.stderr, (line) => onLine(line, "stderr"));
  child.stdin.on("error", () => {});
  child.stdin.end(input ?? "");
  return {
    child,
    exited,
    // Stop the program and what it started in its group, even after the program itself ended (a shell that left
    // the application running).
    stop() {
      if (child.pid === undefined) return;
      if (WINDOWS) {
        if (child.exitCode === null && child.signalCode === null) {
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
        }
        return;
      }
      try {
        process.kill(-child.pid, "SIGTERM");
        return;
      } catch {
        // no such group any more, or a sandbox that refuses signals to a group: each member on its own
      }
      for (const pid of groupMembers(child.pid)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    },
  };
}

/**
 * Open an address in the browser: the program BROWSER names (none: do not open), or the system's opener. Returns
 * whether it tried; the address is printed as well, for a computer without a browser.
 * @param {string} url
 * @param {Record<string, string | undefined>} env
 */
export function openBrowser(url, env) {
  if (!/^https?:\/\//i.test(url)) return false;
  let command;
  let args;
  if (env.BROWSER) {
    if (env.BROWSER === "none") return false;
    command = env.BROWSER;
    args = [url];
  } else if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else if (WINDOWS) {
    command = "rundll32";
    args = ["url.dll,FileProtocolHandler", url];
  } else {
    command = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(command, args, { env, stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

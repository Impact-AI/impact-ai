// SPDX-License-Identifier: Apache-2.0

// What the command tells impact.ai about the folder it runs in, and what it reads from git there.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

/**
 * The application's language, from the manifests in the folder: python, javascript or other.
 * @param {string} folder
 */
export function detectLanguage(folder) {
  if (["pyproject.toml", "requirements.txt", "setup.py"].some((name) => existsSync(path.join(folder, name)))) {
    return "python";
  }
  if (existsSync(path.join(folder, "package.json"))) return "javascript";
  return "other";
}

/** The computer's host name without its domain, at most 63 characters. */
export function computerName(name = hostname()) {
  return (name.split(".")[0] || name || "computer").slice(0, 63);
}

/** The folder's base name, at most 100 characters. */
export function folderName(folder) {
  return (path.basename(path.resolve(folder)) || "folder").slice(0, 100);
}

function git(folder, env, args) {
  const result = spawnSync("git", args, { cwd: folder, env, encoding: "utf8", windowsHide: true });
  if (result.error) return { status: null, stdout: "" };
  return { status: result.status, stdout: result.stdout };
}

/**
 * Where HEAD is, when the folder is in a git repository; null otherwise (or when git is not installed).
 * @returns {{ head: string | null, ref: string | null } | null}
 */
export function gitState(folder, env) {
  const inside = git(folder, env, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return null;
  const head = git(folder, env, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const ref = git(folder, env, ["symbolic-ref", "--quiet", "HEAD"]);
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    ref: ref.status === 0 ? ref.stdout.trim() : null,
  };
}

/** How many files git sees as uncommitted (changed, staged or untracked) in the folder's repository. */
export function uncommittedFiles(folder, env) {
  const status = git(folder, env, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.status !== 0) return 0;
  return status.stdout.split("\n").filter((line) => line.trim()).length;
}

/** Whether git tracks the file (it is in the index), whatever .gitignore says. */
export function gitTracks(folder, env, file) {
  return git(folder, env, ["ls-files", "--error-unmatch", "--", file]).status === 0;
}

/** Whether git ignores the file; null when git cannot say. */
export function gitIgnores(folder, env, file) {
  const check = git(folder, env, ["check-ignore", "--quiet", "--", file]);
  if (check.status === 0) return true;
  if (check.status === 1) return false;
  return null;
}

/** Whether HEAD moved, or switched branch, between two readings. */
export function headMoved(before, after) {
  if (!before || !after) return false;
  return before.head !== after.head || before.ref !== after.ref;
}

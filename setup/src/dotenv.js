// SPDX-License-Identifier: Apache-2.0

// The two variables in the folder's .env, and .env in its .gitignore. The key's value is written to .env and nowhere
// else.

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const KEY = "IMPACT_INGEST_KEY";
export const ENDPOINT = "IMPACT_INGEST_ENDPOINT";

function assignment(name) {
  return new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
}

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Whether the folder's .env already gives IMPACT_INGEST_KEY a value. */
export function holdsKey(folder) {
  const text = readText(path.join(folder, ".env"));
  if (text === null) return false;
  return text.split(/\r?\n/).some((line) => {
    if (!assignment(KEY).test(line)) return false;
    const value = line.slice(line.indexOf("=") + 1).trim();
    return value !== "" && value !== '""' && value !== "''";
  });
}

/** A value as one .env line takes it: bare when it is plain, quoted otherwise; never a line break. */
export function formatValue(value) {
  if (typeof value !== "string" || value === "" || /[\0-\x1f\x7f]/.test(value)) {
    throw new Error("the value is empty or holds a control character");
  }
  if (/^[A-Za-z0-9_.:/@%+=~,-]+$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Set the variables in .env: each replaces its line (the first, and drops any later ones), or is added at the end;
 * every other line stays as it was. A new .env is readable by its owner only.
 * @param {string} folder
 * @param {Record<string, string>} values
 */
export function writeEnv(folder, values) {
  const file = path.join(folder, ".env");
  const before = readText(file);
  const lines = before === null ? [] : before.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const written = new Set();
  const out = [];
  for (const line of lines) {
    const name = Object.keys(values).find((each) => assignment(each).test(line));
    if (!name) {
      out.push(line);
    } else if (!written.has(name)) {
      out.push(`${name}=${formatValue(values[name])}`);
      written.add(name);
    }
  }
  for (const [name, value] of Object.entries(values)) {
    if (!written.has(name)) out.push(`${name}=${formatValue(value)}`);
  }
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    // a new file
  }
  const temporary = path.join(folder, `.env.impact-setup-${process.pid}`);
  writeFileSync(temporary, `${out.join("\n")}\n`, { mode, flag: "w" });
  renameSync(temporary, file);
}

/** The variables the command wrote, read back from .env for the run. */
export function readEnvValues(folder, names) {
  const text = readText(path.join(folder, ".env")) ?? "";
  const found = {};
  for (const line of text.split(/\r?\n/)) {
    for (const name of names) {
      if (name in found || !assignment(name).test(line)) continue;
      let value = line.slice(line.indexOf("=") + 1).trim();
      if (value.length >= 2 && value[0] === "'" && value.endsWith("'")) value = value.slice(1, -1);
      else if (value.length >= 2 && value[0] === '"' && value.endsWith('"')) {
        value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
      }
      found[name] = value;
    }
  }
  return found;
}

const IGNORES_DOTENV = /^\/?(?:\.env|\.env\*|\*\.env|\.env\/?)$/;

/**
 * Make sure .env stays out of commits: add it to the folder's .gitignore unless git (or, outside a repository, the
 * folder's .gitignore) already ignores it.
 * @param {string} folder
 * @param {boolean | null} ignoredByGit what `git check-ignore` says, or null outside a repository
 * @returns {"ignored" | "added" | "created"}
 */
export function ensureIgnored(folder, ignoredByGit) {
  const file = path.join(folder, ".gitignore");
  const text = readText(file);
  if (ignoredByGit === true) return "ignored";
  if (ignoredByGit === null && text !== null && text.split(/\r?\n/).some((line) => IGNORES_DOTENV.test(line.trim()))) {
    return "ignored";
  }
  if (text === null) {
    writeFileSync(file, ".env\n");
    return "created";
  }
  writeFileSync(file, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}.env\n`);
  return "added";
}

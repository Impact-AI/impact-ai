// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// action.yml read as text, without a YAML parser (the folder takes no dependency but vitest): the composite steps with
// the keys the tests look at, the declared inputs and outputs, and the conditions evaluated as GitHub evaluates them.
export const root = resolve(import.meta.dirname, "..");
export const actionText = readFileSync(resolve(root, "action.yml"), "utf8");

export interface Step {
  /** The step's own text, from its first key to the line before the next step. */
  raw: string;
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  /** What `with:` and `env:` hold, one level deep. */
  with: Record<string, string>;
  env: Record<string, string>;
  run?: string;
}

const block = (raw: string, key: string): Record<string, string> => {
  const found: Record<string, string> = {};
  const lines = raw.split("\n");
  const start = lines.findIndex((line) => line === `      ${key}:`);
  if (start < 0) return found;
  for (const line of lines.slice(start + 1)) {
    const m = /^ {8}([A-Za-z][A-Za-z0-9_-]*): (.*)$/u.exec(line);
    if (m) found[m[1]!] = m[2]!;
    else if (!/^ {8,}\S|^\s*$/u.test(line)) break;
  }
  return found;
};

/** A step's `run`: the one-line command, or the lines of a literal block (`|`) without their indentation. */
const runOf = (raw: string): string | undefined => {
  const at = raw.indexOf("\n      run: ");
  if (at < 0) return undefined;
  const rest = raw.slice(at + "\n      run: ".length);
  if (!rest.startsWith("|")) return rest.split("\n")[0]!.trimEnd();
  const body: string[] = [];
  for (const line of rest.split("\n").slice(1)) {
    if (line.trim() !== "" && !line.startsWith("        ")) break;
    body.push(line.slice(8));
  }
  return body.join("\n").trimEnd();
};

export const steps: Step[] = actionText
  .slice(actionText.indexOf("\n  steps:\n") + "\n  steps:\n".length)
  .split(/^ {4}- /mu)
  .slice(1)
  .map((chunk) => {
    // The first key sits after "- "; give every key of the step the same indentation, six spaces.
    const raw = `      ${chunk}`;
    const key = (name: string) => new RegExp(`^ {6}${name}: (.*)$`, "mu").exec(raw)?.[1];
    return {
      raw,
      name: key("name"),
      id: key("id"),
      uses: key("uses")?.replace(/ #.*$/u, ""),
      if: key("if"),
      with: block(raw, "with"),
      env: block(raw, "env"),
      run: runOf(raw),
    };
  });

/** The input names the action declares, each with its required and default lines. */
export const inputs = Object.fromEntries(
  [...actionText.slice(actionText.indexOf("\ninputs:\n"), actionText.indexOf("\noutputs:\n") + 1).matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n| {6}.*\n)+)/gmu)].map(
    (m) => [m[1]!, m[2]!],
  ),
);
/** The output names the action declares, each with the expression it takes its value from. */
export const outputs = Object.fromEntries(
  [...actionText.slice(actionText.indexOf("\noutputs:\n"), actionText.indexOf("\nruns:\n") + 1).matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n| {6}.*\n)+)/gmu)].map(
    (m) => [m[1]!, /^ {4}value: (.*)$/mu.exec(m[2]!)?.[1] ?? ""],
  ),
);

export interface Run {
  mode: string;
  environment: string;
  kind: string;
  attempt: number;
}

type Token = string;
const tokenize = (text: string): Token[] =>
  [...text.matchAll(/\s*('[^']*'|&&|\|\||==|!=|>=|<=|>|<|!|\(|\)|[A-Za-z_][A-Za-z0-9_.]*\(\)|[A-Za-z_][A-Za-z0-9_.]*|[0-9]+)/gu)].map((m) => m[1]!);

/**
 * A composite step's `if`, evaluated as GitHub does for what occurs in action.yml: the inputs, github.run_attempt,
 * always(), string and number literals, comparisons, ! and parentheses. Anything else throws, so a new kind of condition
 * is a decision and not silently read as true.
 */
export function runs(condition: string | undefined, run: Run): boolean {
  if (condition === undefined) return true; // no `if` is success(): a step of a job that has not failed
  const tokens = tokenize(condition);
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++]!;
  const value = (token: string): string | number | boolean => {
    if (token.startsWith("'")) return token.slice(1, -1);
    if (/^[0-9]+$/u.test(token)) return Number(token);
    switch (token) {
      case "inputs.mode":
        return run.mode;
      case "inputs.environment":
        return run.environment;
      case "inputs.kind":
        return run.kind;
      case "github.run_attempt":
        return run.attempt;
      case "always()":
        return true;
      default:
        throw new Error(`action.yml: the condition names ${token}, which these tests do not evaluate: ${condition}`);
    }
  };
  const primary = (): string | number | boolean => {
    const token = take();
    if (token === "(") {
      const inner = or();
      if (take() !== ")") throw new Error(`unbalanced condition: ${condition}`);
      return inner;
    }
    if (token === "!") return !primary();
    return value(token);
  };
  const compare = (): string | number | boolean => {
    const left = primary();
    const op = peek();
    if (op === "==" || op === "!=" || op === ">" || op === "<" || op === ">=" || op === "<=") {
      take();
      const right = primary();
      switch (op) {
        case "==":
          return left === right;
        case "!=":
          return left !== right;
        case ">":
          return Number(left) > Number(right);
        case "<":
          return Number(left) < Number(right);
        case ">=":
          return Number(left) >= Number(right);
        default:
          return Number(left) <= Number(right);
      }
    }
    return left;
  };
  const and = (): string | number | boolean => {
    let left = compare();
    while (peek() === "&&") {
      take();
      const right = compare();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };
  const or = (): string | number | boolean => {
    let left = and();
    while (peek() === "||") {
      take();
      const right = and();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };
  const result = or();
  if (at !== tokens.length) throw new Error(`the condition has more than these tests read: ${condition}`);
  return Boolean(result);
}

/** A GitHub Actions expression, spelled so no source linter takes it for a stray template placeholder. */
export const expression = (inner: string) => `$\u007b{ ${inner} }}`;

/** What a step is called in a list: its name, else the action it uses. */
export const label = (step: Step) => step.name ?? step.uses ?? step.id ?? "(unnamed)";

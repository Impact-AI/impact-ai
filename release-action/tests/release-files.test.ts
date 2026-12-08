// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// What a customer's workflow runs is this folder at one tag: action.yml, the scripts it names and versions.json. These tests
// keep those files consistent with each other, so a release cannot ship an action that names a script it does not carry.
const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const action = read("action.yml");
const scripts = readdirSync(join(root, "scripts")).filter((name) => name.endsWith(".ts"));
const manifest = JSON.parse(read("versions.json")) as {
  format: string;
  latest: string;
  versions: { version: string; date: string; security: boolean; summary: string }[];
};
const VERSION = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;

describe("action.yml and the scripts", () => {
  const used = [...new Set([...action.matchAll(/ACTION_PATH\/scripts\/([A-Za-z0-9.-]+\.ts)/gu)].map((m) => m[1]!))];

  // invoke.ts is the production-call boundary an agent's own code imports, not a step the action runs; it was published
  // with the others and is kept so.
  const LIBRARIES = ["invoke.ts"];

  it("runs only scripts the folder carries, and carries no script that nothing reaches but the libraries", () => {
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(scripts, `${name} is shipped`).toContain(name);
    // A script is reached by action.yml or imported by one that is.
    const reached = new Set(used);
    for (let again = true; again; ) {
      again = false;
      for (const name of [...reached])
        for (const m of read(`scripts/${name}`).matchAll(/from "\.\/([a-z-]+)\.(?:js|ts)"|import\("\.\/([a-z-]+)\.(?:js|ts)"\)/gu)) {
          const next = `${m[1] ?? m[2]}.ts`;
          if (!reached.has(next)) {
            reached.add(next);
            again = true;
          }
        }
    }
    expect([...reached].sort()).toEqual(scripts.filter((name) => !LIBRARIES.includes(name)).sort());
  });

  it("keeps the owner's own preflight script out", () => {
    expect(scripts).not.toContain("preflight.ts");
  });

  it("imports nothing but Node's own modules and its own scripts, so it runs with no install", () => {
    for (const name of scripts)
      for (const m of read(`scripts/${name}`).matchAll(/(?:^|\n)\s*(?:import|export)[^\n]*? from "([^"]+)"|import\("([^"]+)"\)/gu)) {
        const specifier = m[1] ?? m[2]!;
        expect(specifier.startsWith("node:") || specifier.startsWith("./"), `${name} imports ${specifier}`).toBe(true);
      }
  });

  it("loads every script under Node's own type stripping, as the job does", () => {
    for (const name of scripts.filter((each) => !LIBRARIES.includes(each))) {
      const run = spawnSync(process.execPath, [join(root, "scripts", name), "--help-not-an-option"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
        cwd: mkdtempSync(join(tmpdir(), "release-action-load-")), // phase.ts writes out/ where it runs
        timeout: 20000,
      });
      expect(run.stderr, name).not.toMatch(/ERR_MODULE_NOT_FOUND|UNSUPPORTED_TYPESCRIPT|SyntaxError|ERR_REQUIRE/u);
    }
  });

  it("pins the Node.js version the tests run on in mise.toml, and every action by commit", () => {
    const node = /node-version: ([0-9.]+)/u.exec(action)?.[1];
    expect(node).toBeTruthy();
    const mise = resolve(root, "../mise.toml");
    if (existsSync(mise)) expect(readFileSync(mise, "utf8")).toContain(`node = "${node}"`);
    for (const m of action.matchAll(/^\s+(?:- )?uses: (\S+)/gmu)) expect(m[1], m[1]).toMatch(/@[0-9a-f]{40}$/u);
  });
});

describe("versions.json", () => {
  it("is the manifest the action's users read: format, each version a vX.Y.Z with a short summary, latest listed", () => {
    expect(manifest.format).toBe("impact-release-action-versions/v1");
    const seen = new Set<string>();
    for (const each of manifest.versions) {
      expect(each.version).toMatch(VERSION);
      expect(seen.has(each.version), `${each.version} is listed twice`).toBe(false);
      seen.add(each.version);
      expect(each.date).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(typeof each.security).toBe("boolean");
      expect(each.summary.length).toBeGreaterThan(0);
      expect(each.summary.length).toBeLessThanOrEqual(300);
    }
    expect(seen.has(manifest.latest)).toBe(true);
  });

  it("names the newest version as latest, and package.json says the same", () => {
    const number = (version: string) => version.slice(1).split(".").map(Number);
    const newest = [...manifest.versions]
      .map((each) => each.version)
      .sort((a, b) => {
        const [x, y] = [number(a), number(b)];
        return (x[0]! - y[0]!) || (x[1]! - y[1]!) || (x[2]! - y[2]!);
      })
      .at(-1);
    expect(manifest.latest).toBe(newest);
    expect(`v${(JSON.parse(read("package.json")) as { version: string }).version}`).toBe(manifest.latest);
  });
});

describe("the folder's documents", () => {
  it("has the README, the security policy and the release steps", () => {
    for (const name of ["README.md", "SECURITY.md", "RELEASING.md"]) expect(existsSync(join(root, name)), name).toBe(true);
  });

  it("carries the repository's licence, word for word, since a release's file is this folder and nothing else", () => {
    // The release workflow archives release-action/ alone, so the folder holds its own copy (`make licenses` writes it,
    // `make lint-license` compares it, as for the chart and the setup command). Outside the repository, in an unpacked
    // release, there is no root LICENSE to compare with, as there is no mise.toml.
    expect(read("LICENSE")).toContain("Apache License\n                           Version 2.0, January 2004");
    expect(read("package.json")).toContain('"license": "Apache-2.0"');
    const repository = resolve(root, "../LICENSE");
    if (existsSync(join(root, "../mise.toml")) || existsSync(repository))
      expect(read("LICENSE"), "the copy of the repository's LICENSE").toBe(readFileSync(repository, "utf8"));
  });
});

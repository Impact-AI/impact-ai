// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { actionText, expression, inputs, label, outputs, root, type Run, runs, steps } from "./action-file.ts";

// What a customer's workflow gets from action.yml, kind by kind and mode by mode: which steps run, what the action answers
// with, and how an earlier attempt of the run is found again. A step that changes its condition changes what runs in a
// customer's job, so the whole table is written out here and a change to it is a decision in a reviewed pull request.
const read = (path: string) => readFileSync(join(root, path), "utf8");

const CHECK = "Check the inputs";
const NODE = "actions/setup-node";
const APPLICATION_PREPARE = "Name the application release and open its confirmation";
const APPLICATION_FINISH = "Confirm the application release from the workflow's receipt";
const SETUP_DEVELOPMENT = "Read the Azure setup for Development";
const PREVIOUS = "Identify the preceding attempt";
const RECOVER = "Recover the preceding attempt phase";
const PHASE = "Preserve a conservative phase before any provider authority";
const INSPECT = "Inspect the exact merged definition before obtaining Azure authority";
const PIN = "Verify the reviewed pin and its successful customer workflow";
const BUNDLE = "Download the bundle the pin names";
const RECEIPT = "Verify every receipt field against the reviewed pin";
const INSPECT_BUNDLE = "Inspect the immutable bundle";
const SETUP_PRODUCTION = "Read the Azure setup for Production";
const KEEP = "Keep the verified pin for the release step";
const FETCH = "Fetch the private check inputs from impact.ai";
const RELEASE_DEVELOPMENT = "Release one immutable version in Development";
const RELEASE_PRODUCTION = "Release the reviewed pin in Production";
const RETAIN_BUNDLE = "Retain the verified source bundle for explicit promotion";
const PUBLISH = "Publish the content-free exact release confirmation";
const RETAIN_EVIDENCE = "Retain content-free attempt phase and check evidence";

const MODES = ["prepare", "deploy", "reconcile", "finish"] as const;
const ENVIRONMENTS = ["development", "production"] as const;
const KINDS = ["agent", "application"] as const;

/** The steps that run, written out by kind, mode, environment and attempt: the table of this action. */
const expected = (kind: string, mode: string, environment: string, attempt: number): string[] => {
  const production = environment === "production";
  if (kind === "application") {
    if (mode === "prepare") return [CHECK, NODE, APPLICATION_PREPARE];
    if (mode === "finish") return [CHECK, NODE, APPLICATION_FINISH];
    throw new Error("the action refuses kind application in modes deploy and reconcile");
  }
  switch (mode) {
    case "prepare":
      return production
        ? [CHECK, NODE, PREVIOUS, ...(attempt > 1 ? [RECOVER] : []), PHASE, PIN, BUNDLE, RECEIPT, INSPECT_BUNDLE, SETUP_PRODUCTION, KEEP]
        : [CHECK, NODE, SETUP_DEVELOPMENT, PREVIOUS, ...(attempt > 1 ? [RECOVER] : []), PHASE, INSPECT];
    case "finish":
      return [CHECK, RETAIN_EVIDENCE];
    default: // deploy and reconcile run the same steps; the mode is the release script's own input
      return [CHECK, NODE, FETCH, production ? RELEASE_PRODUCTION : RELEASE_DEVELOPMENT, RETAIN_BUNDLE, PUBLISH];
  }
};

/** Runs the first step's own script, as the job's shell does, with the three inputs. */
const check = (environment: string, mode: string, kind: string) => {
  const script = steps.find((step) => step.name === CHECK)!;
  const result = spawnSync("bash", ["-c", script.run!], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ENVIRONMENT: environment, MODE: mode, KIND: kind },
  });
  return { accepted: result.status === 0, stdout: result.stdout };
};

describe("the action's metadata", () => {
  it("is a composite action with the three required and the one optional input, kind defaulting to agent", () => {
    expect(actionText).toMatch(/^runs:\n {2}using: composite\n {2}steps:\n/mu);
    expect(Object.keys(inputs)).toEqual(["environment", "mode", "kind", "product-key"]);
    expect(inputs.environment).toContain("required: true");
    expect(inputs.mode).toContain("required: true");
    expect(inputs.kind).toMatch(/ {4}required: false\n {4}default: agent\n/u);
    expect(inputs["product-key"]).toMatch(/ {4}required: false\n {4}default: ""\n/u);
  });

  // The scripts run in the job under the Node.js that setup-node installs; the tests spawn the Node.js they run on. In CI
  // (mise installs the version of mise.toml) they are the same major version, so what passes here is what a job runs.
  it.skipIf(!process.env.CI)("is tested on the Node.js major version its setup-node step installs", () => {
    const setup = steps.find((step) => step.uses?.startsWith("actions/setup-node@"))!;
    const pinned = Number(/^([0-9]+)\./u.exec(setup.with["node-version"] ?? "")?.[1]);
    expect(Number(process.versions.node.split(".")[0])).toBe(pinned);
  });

  it("names its steps once each and gives no two steps one id", () => {
    const ids = steps.flatMap((step) => (step.id ? [step.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
    // two steps are called alike: the fetch of Development's inputs and of Production's, which exclude each other
    const names = steps.flatMap((step) => (step.name ? [step.name] : []));
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([FETCH]);
  });

  it("pins every action it uses by commit, and runs every script with Node under the pinned version", () => {
    for (const step of steps.filter((each) => each.uses)) expect(step.uses, step.uses).toMatch(/@[0-9a-f]{40}$/u);
    const setup = steps.find((step) => step.uses?.startsWith("actions/setup-node@"))!;
    expect(setup.with["node-version"]).toMatch(/^26\.[0-9]+\.[0-9]+$/u);
  });
});

describe("the check of the inputs", () => {
  it("accepts exactly the environments, modes and kinds the action knows, and kind application only in prepare and finish", () => {
    for (const environment of [...ENVIRONMENTS, "staging", ""])
      for (const mode of [...MODES, "both", ""])
        for (const kind of [...KINDS, "service", ""]) {
          const known = ENVIRONMENTS.includes(environment as never) && MODES.includes(mode as never);
          const kindOk = kind === "agent" || (kind === "application" && (mode === "prepare" || mode === "finish"));
          expect(check(environment, mode, kind).accepted, `${kind} ${environment} ${mode}`).toBe(known && kindOk);
        }
  });

  it("says why it refuses, in a line GitHub shows as an error", () => {
    expect(check("staging", "prepare", "agent").stdout).toContain("::error::environment must be development or production");
    expect(check("development", "plan", "agent").stdout).toContain("::error::mode must be prepare, deploy, reconcile or finish");
    expect(check("development", "deploy", "application").stdout).toContain("kind application runs mode prepare or finish: the workflow deploys");
    expect(check("development", "prepare", "service").stdout).toContain("::error::kind must be agent or application");
  });
});

describe("the step matrix: which steps run for each kind, mode, environment and attempt", () => {
  for (const kind of KINDS)
    for (const mode of MODES)
      for (const environment of ENVIRONMENTS)
        for (const attempt of [1, 2]) {
          const run: Run = { kind, mode, environment, attempt };
          if (!check(environment, mode, kind).accepted) continue; // the first step stops the job; nothing after it runs
          it(`${kind} ${mode} in ${environment}, attempt ${attempt}`, () => {
            const ran = steps.filter((step) => runs(step.if, run)).map((step) => step.name ?? (step.uses?.startsWith("actions/setup-node@") ? NODE : label(step)));
            expect(ran).toEqual(expected(kind, mode, environment, attempt));
          });
        }

  it("never runs an application's step for an agent, nor an agent's step for an application", () => {
    const application = new Set([APPLICATION_PREPARE, APPLICATION_FINISH]);
    for (const mode of MODES)
      for (const environment of ENVIRONMENTS)
        for (const attempt of [1, 2]) {
          const agent = steps.filter((step) => runs(step.if, { kind: "agent", mode, environment, attempt }));
          expect(agent.filter((step) => application.has(step.name ?? ""))).toEqual([]);
          if (mode !== "prepare" && mode !== "finish") continue;
          const own = steps.filter((step) => runs(step.if, { kind: "application", mode, environment, attempt }));
          expect(own.map(label).filter((name) => !application.has(name) && !name.startsWith("actions/") && name !== CHECK)).toEqual([]);
        }
  });

  it("keeps the agent's finish to its evidence and gives Node to no step that runs no script", () => {
    for (const environment of ENVIRONMENTS) {
      const run: Run = { kind: "agent", mode: "finish", environment, attempt: 1 };
      expect(steps.filter((step) => runs(step.if, run)).map(label)).toEqual([CHECK, RETAIN_EVIDENCE]);
    }
    // wherever a script runs, Node is set up first and in the same job step list
    const node = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
    for (const kind of KINDS)
      for (const mode of MODES)
        for (const environment of ENVIRONMENTS) {
          if (!check(environment, mode, kind).accepted) continue;
          const run: Run = { kind, mode, environment, attempt: 2 };
          const scripted = steps.map((step, index) => ({ step, index })).filter(({ step }) => step.run?.includes("scripts/") && runs(step.if, run));
          for (const { step, index } of scripted) {
            expect(runs(steps[node]!.if, run), `Node for ${label(step)} in ${kind} ${mode} ${environment}`).toBe(true);
            expect(node, label(step)).toBeLessThan(index);
          }
        }
  });

  it("holds every condition to the forms these tests evaluate, so a new one is read before it is trusted", () => {
    for (const step of steps) if (step.if) expect(() => runs(step.if, { kind: "agent", mode: "prepare", environment: "development", attempt: 1 })).not.toThrow();
  });
});

describe("the action's outputs", () => {
  const referenced = (value: string) => [...value.matchAll(/steps\.([a-z-]+)\.outputs\.([a-z_-]+)/gu)].map((m) => ({ id: m[1]!, name: m[2]! }));
  const scriptOf = (id: string) => /scripts\/([a-z-]+\.ts)/u.exec(steps.find((step) => step.id === id)?.run ?? "")?.[1];

  it("declares the four an agent's and an application's prepare share, and the seven only an application's prepare sets", () => {
    expect(Object.keys(outputs)).toEqual([
      "client-id",
      "tenant-id",
      "subscription-id",
      "release-mode",
      "version",
      "release-id",
      "image-tag",
      "revision-suffix",
      "resource-attributes",
      "backend-image",
      "frontend-image",
    ]);
    for (const [name, value] of Object.entries(outputs)) expect(value, name).toMatch(/^\$\{\{ .* \}\}$/u);
  });

  it("takes each value from a step that exists, runs before the end, and whose script writes that output", () => {
    for (const [name, value] of Object.entries(outputs)) {
      const found = referenced(value);
      expect(found.length, name).toBeGreaterThan(0);
      for (const { id, name: key } of found) {
        const step = steps.find((each) => each.id === id);
        expect(step, `${name} reads step ${id}`).toBeTruthy();
        const script = scriptOf(id);
        expect(script, `${id} runs a script`).toBeTruthy();
        const source = read(`scripts/${script}`);
        // a script writes `key=value` lines to GITHUB_OUTPUT: spelled as a key of an object or in the line itself
        expect(source.includes(`"${key}"`) || source.includes(`${key}=`), `${script} writes ${key}`).toBe(true);
        expect(name === key || (name === "release-mode" && ["mode", "release-mode"].includes(key)), `${name} is ${key}`).toBe(true);
      }
    }
  });

  it("answers in prepare from the steps of its kind and environment, and in no other mode", () => {
    const valued = (run: Run) =>
      Object.entries(outputs)
        .filter(([, value]) => referenced(value).some(({ id }) => runs(steps.find((step) => step.id === id)?.if, run)))
        .map(([name]) => name);
    const forAgent = ["client-id", "tenant-id", "subscription-id", "release-mode"];
    for (const environment of ENVIRONMENTS)
      for (const attempt of [1, 2]) {
        expect(valued({ kind: "agent", mode: "prepare", environment, attempt }), `agent ${environment}`).toEqual(forAgent);
        expect(valued({ kind: "application", mode: "prepare", environment, attempt }), `application ${environment}`).toEqual(Object.keys(outputs));
      }
    for (const mode of ["deploy", "reconcile", "finish"])
      for (const kind of KINDS)
        for (const environment of ENVIRONMENTS) {
          // the application's finish and its step output nothing either: only its prepare has an id
          expect(valued({ kind, mode, environment, attempt: 1 }), `${kind} ${mode} ${environment}`).toEqual([]);
        }
  });

  it("gives the Azure ids of each environment from its own setup step", () => {
    const development = steps.find((step) => step.id === "setup-development")!;
    const production = steps.find((step) => step.id === "setup-production")!;
    expect(development.run).toContain("--environment development --definition-root .");
    expect(production.run).toContain("--environment production --definition-root bundle");
    for (const id of ["client-id", "tenant-id", "subscription-id"])
      expect(outputs[id]).toBe(
        expression(`steps.setup-development.outputs.${id} || steps.setup-production.outputs.${id} || steps.application.outputs.${id}`),
      );
  });

  it("reads each step output only after the step that sets it", () => {
    steps.forEach((step, index) => {
      for (const { id } of referenced(step.raw)) {
        const at = steps.findIndex((each) => each.id === id);
        expect(at, `${label(step)} reads steps.${id}`).toBeGreaterThanOrEqual(0);
        expect(at, `${label(step)} reads steps.${id} before it runs`).toBeLessThan(index);
      }
    });
  });
});

describe("an earlier attempt of the run is found again: the rerun's steps", () => {
  const FULL = {
    development: "Deploy and verify one immutable version",
    production: "Apply only the reviewed Production release or rollback",
  } as const;
  const named = (name: string) => steps.find((step) => step.name === name)!;

  it("reads the attempt before this one, recovers its phase on a rerun only, and carries on without it", () => {
    const previous = named(PREVIOUS);
    expect(previous.id).toBe("attempt");
    expect(previous.run).toBe('node "$ACTION_PATH/scripts/phase.ts" previous');
    const recover = named(RECOVER);
    expect(recover.if).toBe("inputs.mode == 'prepare' && github.run_attempt > 1 && inputs.kind == 'agent'");
    expect(recover.raw).toContain("continue-on-error: true");
    expect(recover.uses).toMatch(/^actions\/download-artifact@/u);
    expect(recover.with.name).toBe(`azure-${expression("inputs.environment")}-attempt-${expression("steps.attempt.outputs.previous")}`);
    expect(recover.with.path).toBe("previous-phase");
    expect(recover.with["run-id"]).toBe(expression("github.run_id"));
    expect(recover.with["github-token"]).toBe(expression("github.token"));
  });

  it("looks for a previous attempt's artifact under the name the finish step gave it, and only phase.ts reads its folder", () => {
    const retain = named(RETAIN_EVIDENCE);
    expect(retain.with.name).toBe(`azure-${expression("inputs.environment")}-attempt-${expression("github.run_attempt")}`);
    expect(retain.raw).toContain("          out/phase.json\n          out/checks-evidence.json\n");
    expect(retain.if).toBe("always() && inputs.mode == 'finish' && inputs.kind == 'agent'");
    // phase.ts reads the folder the download step writes, and writes the file the upload step keeps
    const phase = read("scripts/phase.ts");
    expect(phase).toContain('"previous-phase/phase.json"');
    expect(phase).toContain('"out/phase.json"');
    // the evidence file sits beside the receipt release.ts writes (out/receipt.json), next to the phase file
    expect(read("scripts/release.ts")).toContain('resolve(dirname(outputPath), "checks-evidence.json")');
    expect(read("scripts/release.ts")).toContain('resolve(dirname(outputPath), "phase.json")');
  });

  it("starts the phase before any provider authority, reading GitHub's job record with the job's token", () => {
    const init = named(PHASE);
    expect(init.id).toBe("phase");
    expect(init.if).toBe("inputs.mode == 'prepare' && inputs.kind == 'agent'");
    expect(init.run).toBe('node "$ACTION_PATH/scripts/phase.ts" init');
    expect(init.env.GH_TOKEN).toBe(expression("github.token"));
    // before the first step that holds a provider's authority or release inputs, and after the attempt before it is known
    const order = steps.map((step) => step.name);
    for (const later of [INSPECT, PIN, BUNDLE, RECEIPT, SETUP_PRODUCTION, FETCH, RELEASE_DEVELOPMENT, RELEASE_PRODUCTION])
      expect(order.indexOf(PHASE), later).toBeLessThan(order.indexOf(later));
    expect(order.indexOf(PREVIOUS)).toBeLessThan(order.indexOf(RECOVER));
    expect(order.indexOf(RECOVER)).toBeLessThan(order.indexOf(PHASE));
  });

  it("watches for the caller's deploy step by the name of its environment, each name once", () => {
    const init = named(PHASE);
    // IMPACT_FULL_DEPLOY_STEP is `production && 'name' || 'name'` evaluated for the environment
    const [, whenProduction, otherwise] = /^\$\{\{ inputs\.environment == 'production' && '([^']+)' \|\| '([^']+)' \}\}$/u.exec(init.env.IMPACT_FULL_DEPLOY_STEP ?? "") ?? [];
    expect(whenProduction).toBe(FULL.production);
    expect(otherwise).toBe(FULL.development);
    for (const name of Object.values(FULL)) expect(read("README.md").replace(/\s+/gu, " "), name).toContain(name);
  });

  it("has exactly two steps that can write a version, one for each environment, each taking its mode from the caller's step", () => {
    const writers = steps.filter((step) => /scripts\/release\.ts"[^\n]*--source-commit/u.test(step.run ?? ""));
    expect(writers.map((step) => step.name)).toEqual([RELEASE_DEVELOPMENT, RELEASE_PRODUCTION]);
    for (const step of writers) {
      expect(step.env.IMPACT_RELEASE_MODE).toBe(expression("inputs.mode"));
      expect(step.if).toMatch(/^\(inputs\.mode == 'deploy' \|\| inputs\.mode == 'reconcile'\) && inputs\.environment == '(development|production)'$/u);
    }
    // the same two steps for a deploy and for a reconcile: neither mode has a step of its own that could drift from the other
    for (const environment of ENVIRONMENTS) {
      const forDeploy = steps.filter((step) => runs(step.if, { kind: "agent", mode: "deploy", environment, attempt: 1 })).map(label);
      const forReconcile = steps.filter((step) => runs(step.if, { kind: "agent", mode: "reconcile", environment, attempt: 1 })).map(label);
      expect(forReconcile).toEqual(forDeploy);
    }
    // the bundle and the confirmation follow the writer, in the two modes after the login
    const order = steps.map((step) => step.name);
    expect(order.indexOf(RELEASE_PRODUCTION)).toBeLessThan(order.indexOf(RETAIN_BUNDLE));
    expect(order.indexOf(RETAIN_BUNDLE)).toBeLessThan(order.indexOf(PUBLISH));
  });
});

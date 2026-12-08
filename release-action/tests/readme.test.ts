// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { finish, prepare } from "../scripts/application.ts";
import { MAX_CUSTOMER_MESSAGES } from "../scripts/checks.ts";
import { expression, inputs, outputs, root, steps } from "./action-file.ts";

// The README is what a customer reads before they pin the action: it has to answer completely, and what it shows has to be
// what the action does. These read it against action.yml, the scripts and versions.json.
const readme = readFileSync(join(root, "README.md"), "utf8");
const flat = readme.replace(/\s+/gu, " ");
const sections = [...readme.matchAll(/^## (.+)$/gmu)].map((m) => m[1]);
const section = (title: string) => {
  const from = readme.indexOf(`\n## ${title}\n`);
  expect(from, `the section ${title}`).toBeGreaterThanOrEqual(0);
  const next = readme.indexOf("\n## ", from + 1);
  return readme.slice(from, next < 0 ? undefined : next);
};
/** The fenced blocks of a language, in order. */
const blocks = (language: string, text = readme) => [...text.matchAll(new RegExp("```" + language + "\\n([\\s\\S]*?)\\n```", "gu"))].map((m) => m[1]!);
/** The steps of a workflow example: each `- ` item at the indentation of the first, with the keys the tests read. */
const workflowSteps = (example: string) =>
  example
    .split(/^ {6}- /mu)
    .slice(1)
    .map((raw) => ({
      raw,
      name: /^name: (.*)$/mu.exec(raw)?.[1],
      id: /^ {8}id: (.*)$/mu.exec(raw)?.[1] ?? /^id: (.*)$/mu.exec(raw)?.[1],
      uses: /uses: (\S+)/u.exec(raw)?.[1],
      if: /^ {8}if: (.*)$/mu.exec(raw)?.[1],
      mode: /^ {10}mode: (\w+)$/mu.exec(raw)?.[1],
      kind: /^ {10}kind: (\w+)$/mu.exec(raw)?.[1],
    }));
const FULL = "Deploy and verify one immutable version";
const PRODUCTION_FULL = "Apply only the reviewed Production release or rollback";

describe("the README answers a customer completely", () => {
  it("has the sections a customer looks for, in the order they need them", () => {
    expect(sections).toEqual([
      "What it does",
      "Use it",
      "Inputs",
      "An application",
      "Permissions",
      "Pin it and keep it current",
      "Verify a release",
      "Develop it",
      "Licence and security",
    ]);
  });

  it("says what it does for each kind, and what no kind does", () => {
    const does = section("What it does");
    expect(does).toContain("**Kind `agent`**");
    expect(does).toContain("**Kind `application`**");
    expect(does).toContain("impact.ai / release confirmed");
    for (const word of ["Development", "Production", "releases/production.json", "reconcile", "never deploys", "never writes"])
      expect(does, word).toContain(word);
    expect(does).toMatch(/neither holds an Azure credential/iu);
  });

  it("says that a kept check can be a conversation, of as many customer messages as the action plays", () => {
    const words = ["no", "one", "two", "three", "four", "five"];
    const does = section("What it does").replace(/\s+/gu, " ");
    expect(does).toContain(`a conversation of up to ${words[MAX_CUSTOMER_MESSAGES]},`);
    expect(does).toContain("Only its outcome and how many messages were sent reach impact.ai.");
  });

  it("documents every input, every mode and every output the action declares, and no other", () => {
    const table = section("Inputs");
    for (const name of Object.keys(inputs)) expect(table, `input ${name}`).toContain(`| \`${name}\` |`);
    for (const mode of ["prepare", "deploy", "reconcile", "finish"]) expect(table, `mode ${mode}`).toContain(`| \`${mode}\` |`);
    const documented = [...table.matchAll(/^\| ((?:`[a-z-]+`(?:, )?)+) \| (?:both|`application`) \|/gmu)].flatMap((m) => [...m[1]!.matchAll(/`([a-z-]+)`/gu)].map((each) => each[1]!));
    expect(documented.sort()).toEqual(Object.keys(outputs).sort());
    // the kind and the environment values are the ones the action's first step accepts
    expect(table).toContain("`development` or `production`");
    expect(table).toContain("`agent` (the default) or `application`");
  });

  it("names the deploy step exactly as the action watches for it, in both environments", () => {
    const watched = steps.find((step) => step.id === "phase")!.env.IMPACT_FULL_DEPLOY_STEP!;
    expect(watched).toContain(`'${PRODUCTION_FULL}'`);
    expect(watched).toContain(`'${FULL}'`);
    expect(flat).toContain(`\`${FULL}\``);
    expect(flat).toContain(`\`${PRODUCTION_FULL}\``);
  });

  it("states the permissions the job needs: four, and the ones the action's own steps use", () => {
    const [permissions] = blocks("yaml", section("Permissions"));
    expect(permissions!.split("\n").map((line) => line.replace(/\s+#.*$/u, ""))).toEqual([
      "permissions:",
      "  contents: read",
      "  actions: read",
      "  checks: write",
      "  id-token: write",
    ]);
    // what the action reads from GitHub with the job's token: runs and jobs (actions: read), and check runs it writes
    expect(readFileSync(join(root, "scripts/phase.ts"), "utf8")).toContain("/actions/runs/");
    expect(readFileSync(join(root, "scripts/confirm-release.ts"), "utf8")).toContain("/check-runs");
    expect(readFileSync(join(root, "scripts/fetch-inputs.ts"), "utf8")).toContain("ACTIONS_ID_TOKEN_REQUEST_URL");
    for (const artifact of ["azure-<environment>-bundle", "azure-<environment>-attempt-<n>"]) expect(section("Permissions")).toContain(artifact);
    expect(section("Permissions")).toContain("90 days");
    expect(steps.filter((step) => step.with["retention-days"]).map((step) => step.with["retention-days"])).toEqual(["90", "90"]);
  });
});

describe("the README's workflow examples are the action's own calls", () => {
  const [agentExample, applicationExample] = blocks("yaml").filter((block) => block.includes("release-action@"));
  const pin = /^uses: Impact-AI\/impact-ai\/release-action@<full commit sha> # release-action\/vX\.Y\.Z$/u;

  it("calls the action four times for an agent: prepare, then deploy and reconcile by prepare's release-mode, then finish always", () => {
    const list = workflowSteps(agentExample!);
    const calls = list.filter((step) => step.raw.includes("release-action@"));
    expect(calls.map((step) => step.mode)).toEqual(["prepare", "deploy", "reconcile", "finish"]);
    for (const call of calls) expect(/uses: .*/u.exec(call.raw)![0].trim()).toMatch(pin);
    expect(calls[0]!.id).toBe("prepare");
    expect(calls[1]!.if).toBe("steps.prepare.outputs.release-mode == 'deploy'");
    expect(calls[2]!.if).toBe("steps.prepare.outputs.release-mode == 'reconcile'");
    expect(calls[3]!.raw).toContain("if: always()");
    // the deploy step is named as the action looks for it, and its reconcile twin differs only in its mode
    expect(calls[1]!.name).toBe(FULL);
    expect(calls[2]!.raw.replace(/^name: .*$/mu, "").replaceAll("reconcile", "deploy")).toBe(calls[1]!.raw.replace(/^name: .*$/mu, ""));
    // the login follows prepare and takes its ids from the outputs the action declares
    const login = list.findIndex((step) => step.uses?.startsWith("azure/login@"));
    expect(login).toBe(list.indexOf(calls[0]!) + 1);
    expect(login).toBeLessThan(list.indexOf(calls[1]!));
    for (const id of ["client-id", "tenant-id", "subscription-id"]) {
      expect(list[login]!.raw).toContain(expression(`steps.prepare.outputs.${id}`));
      expect(outputs).toHaveProperty(id);
    }
    // every environment value and mode is one the action accepts
    for (const call of calls) expect(call.raw).toContain("environment: development");
  });

  it("calls the action for an application in prepare and finish only, the finish always", () => {
    const list = workflowSteps(applicationExample!).filter((step) => step.raw.includes("release-action@"));
    expect(list.map((step) => [step.kind, step.mode])).toEqual([
      ["application", "prepare"],
      ["application", "finish"],
    ]);
    expect(list[1]!.raw).toContain("if: always()");
    for (const call of list) expect(/uses: .*/u.exec(call.raw)![0].trim()).toMatch(pin);
  });

  it("shows a receipt that the action's finish step accepts, and a version from its run number", async () => {
    const [receipt] = blocks("json", section("An application"));
    const text = receipt!.replaceAll("<registry>", "registry.example.test").replaceAll("<image>", "sample").replaceAll("<app>", "app");
    const env = {
      GITHUB_REPOSITORY: "customer/support-agent",
      GITHUB_SHA: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      GITHUB_RUN_ID: "88001",
      GITHUB_RUN_NUMBER: "7",
      GITHUB_RUN_ATTEMPT: "1",
      GH_TOKEN: "job-token",
      AZURE_CLIENT_ID: "11111111-1111-4111-8111-111111111111",
      AZURE_TENANT_ID: "22222222-2222-4222-8222-222222222222",
      AZURE_SUBSCRIPTION_ID: "33333333-3333-4333-8333-333333333333",
    };
    const github = async (_url: string, init: RequestInit) =>
      new Response(JSON.stringify({ id: 5000, app: { slug: "github-actions" }, head_sha: env.GITHUB_SHA }), { status: init.method === "POST" ? 201 : 200 });
    const prepared = await prepare("development", env, async () => "", github);
    expect(prepared.outputs["image-tag"]).toBe("v7-1a2b3c4");
    expect(prepared.outputs["revision-suffix"]).toBe("v7");
    const done = await finish("development", { ...env, ...prepared.exported }, async () => text, github);
    expect(done).toMatchObject({ conclusion: "success", reason: null });
    // the release id the README describes: rel_ and the first 24 hex characters of the SHA-256 of "<owner>/<repository>|<commit>"
    expect(section("An application")).toContain("`rel_` and the first 24 hex characters of the SHA-256 of `<owner>/<repository>|<commit>`");
    expect(prepared.outputs["release-id"]).toMatch(/^rel_[0-9a-f]{24}$/u);
  });
});

describe("the README's pin and Dependabot", () => {
  it("shows Dependabot's file for the github-actions ecosystem on both branches the workflows live on", () => {
    const pinning = section("Pin it and keep it current");
    const [file] = blocks("yaml", pinning);
    expect(file).toContain("package-ecosystem: github-actions");
    expect(file).toContain("directory: /");
    expect(file).toContain("target-branch: development");
    expect(pinning).toContain("Add the same entry for `production`");
    expect(pinning).toContain("`# release-action/vX.Y.Z`");
    expect(pinning).toContain("full commit sha");
  });

  it("uses the tag prefix Dependabot strips, on versions the manifest lists, and no tag shaped like the kit's", () => {
    const manifest = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { versions: { version: string }[] };
    // Dependabot's github-actions versions drop a `path/` prefix and a `v`: release-action/v1.1.0 reads as 1.1.0, in its own prefix
    for (const { version } of manifest.versions) expect(`release-action/${version}`).toMatch(/^release-action\/v\d+\.\d+\.\d+$/u);
    expect(readme).not.toMatch(/@release-action\/v\d/u);
    expect(readme).not.toMatch(/release-action@v\d/u);
  });
});

describe("the README's verification of a release", () => {
  it("gives the commands to check the tag's commit, the file's provenance and the workflow that signed it", () => {
    const [commands] = blocks("sh", section("Verify a release"));
    expect(commands).toContain("git ls-remote https://github.com/Impact-AI/impact-ai 'refs/tags/release-action/vX.Y.Z^{}'");
    expect(commands).toContain("gh release download release-action/vX.Y.Z --repo Impact-AI/impact-ai --pattern 'impact-ai-release-action-*.tar.gz'");
    expect(commands).toContain("gh attestation verify impact-ai-release-action-vX.Y.Z.tar.gz --repo Impact-AI/impact-ai");
    expect(commands).toContain("--signer-workflow Impact-AI/impact-ai/.github/workflows/release-action.yml");
  });
});

// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { validatePin, validateReceipt, validateRun } from "../scripts/check-run.js";
import { safeDiagnostic } from "../scripts/release.js";
import {
  requireOwnInputs,
  uploadKnowledge,
  validateKnowledge,
} from "../scripts/upload-knowledge.js";

const sha = (x: string) => createHash("sha256").update(x).digest("hex");
const marker = { releaseId: `rel_${"1".repeat(24)}`, sourceDigest: "a".repeat(64) };
const bundle = () => ({
  format: "impact-agent-knowledge/v1",
  ...marker,
  documents: [
    {
      name: "policy.md",
      text: "Full text — including Unicode.",
      sha256: sha("Full text — including Unicode."),
    },
  ],
});
describe("private knowledge handoff", () => {
  it("uploads original UTF-8 bytes and emits a content-free receipt only after all files complete", async () => {
    const input = validateKnowledge(bundle(), marker);
    const calls: { path: string; method?: string; body?: unknown }[] = [];
    const saved: unknown[] = [];
    const receipt = await uploadKnowledge(
      input,
      "development",
      {
        endpoint: "https://fixture.services.ai.azure.com/api/projects/development",
        projectId: "project-fixture",
      },
      async (path, method, body) => {
        calls.push({ path, method, body });
        if (path === "vector_stores") return { id: "vs_fixture" };
        if (path === "files") return { id: "file-fixture" };
        if (path.endsWith("/files")) return { id: "file-fixture", status: "in_progress" };
        return {
          status: "completed",
          file_counts: { completed: 1, failed: 0, cancelled: 0, total: 1, in_progress: 0 },
        };
      },
      async (x) => {
        saved.push(structuredClone(x));
      },
      async () => {},
    );
    const form = calls.find((x) => x.path === "files")?.body as FormData;
    expect(await (form.get("file") as Blob).text()).toBe(input.documents[0].text);
    expect(receipt).toMatchObject({
      state: "completed",
      ...marker,
      documentCount: 1,
      vectorStoreId: "vs_fixture",
    });
    expect(JSON.stringify(saved)).not.toContain(input.documents[0].text);
    expect(JSON.stringify(receipt)).not.toContain("policy.md");
  });
  it("refuses changed bytes and a stale source before any upload", () => {
    const changed = bundle();
    changed.documents[0].text = "Different text";
    expect(() => validateKnowledge(changed, marker)).toThrow("knowledge_document");
    expect(() => validateKnowledge(bundle(), { ...marker, sourceDigest: "b".repeat(64) })).toThrow(
      "knowledge_identity",
    );
  });
  it("persists intent and performs no retry after an uncertain upload", async () => {
    const request = vi.fn(async () => {
      throw new Error("private server text");
    });
    const save = vi.fn(async () => {});
    await expect(
      uploadKnowledge(
        validateKnowledge(bundle(), marker),
        "development",
        { endpoint: "fixture", projectId: "fixture" },
        request,
        save,
        async () => {},
      ),
    ).rejects.toThrow();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ state: "creating_store" }));
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("logs no malformed private JSON or arbitrary CLI/provider stderr", () => {
    expect(safeDiagnostic(new SyntaxError("Unexpected token: private-source-text"))).toBe(
      "release_failed",
    );
    expect(safeDiagnostic(new Error("Command failed: Bearer private-token"))).toBe(
      "release_failed",
    );
    expect(safeDiagnostic(new Error("model_pin"))).toBe("model_pin");
    expect(safeDiagnostic(new Error("release_mode"))).toBe("release_mode");
  });
});
describe("reviewed Production pin", () => {
  const pin = () =>
    validatePin({
      format: "impact-agent-production/v1",
      action: "promote",
      sourceRunId: 123,
      bundleDigest: "b".repeat(64),
      sourceDigest: marker.sourceDigest,
      releaseId: marker.releaseId,
      agentName: `impact-${"1".repeat(32)}`,
      agentVersion: "7",
    });
  const run = () => ({
    id: 123,
    conclusion: "success",
    status: "completed",
    path: ".github/workflows/azure-development.yml",
    head_branch: "development",
    event: "push",
    repository: { full_name: "customer/agent" },
    head_repository: { full_name: "customer/agent" },
    head_sha: "c".repeat(40),
  });
  it("binds workflow, repository and all reviewed receipt pins", () => {
    const p = pin();
    const r = validateRun(p, run(), "customer/agent");
    const receipt = {
      ...p,
      format: "impact-azure-release/v1",
      state: "deployed",
      environment: "development",
      sourceCommit: "c".repeat(40),
    };
    expect(validateReceipt(p, receipt, r)).toBe(receipt);
    expect(() => validateReceipt(p, { ...receipt, agentVersion: "8" }, r)).toThrow(
      "release_pin_mismatch",
    );
    expect(() => validateRun(p, { ...run(), event: "pull_request" }, "customer/agent")).toThrow(
      "release_run_origin",
    );
    expect(() =>
      validateRun(
        p,
        { ...run(), head_repository: { full_name: "attacker/fork" } },
        "customer/agent",
      ),
    ).toThrow("release_run_origin");
  });
  it("rollback accepts only a successful protected Production push artifact", () => {
    const p = { ...pin(), action: "rollback" as const };
    expect(() => validateRun(p, run(), "customer/agent")).toThrow("release_run_origin");
    expect(
      validateRun(
        p,
        { ...run(), path: ".github/workflows/azure-production.yml", head_branch: "production" },
        "customer/agent",
      ).id,
    ).toBe(123);
  });
});

describe("the uploader makes no receipt for a release that keeps an earlier one", () => {
  it("refuses a marker that names inputsFrom, and takes one that does not", () => {
    expect(() => requireOwnInputs(marker)).not.toThrow();
    expect(() =>
      requireOwnInputs({ ...marker, inputsFrom: { releaseId: `rel_${"2".repeat(24)}` } }),
    ).toThrow("knowledge_reused_from_earlier_release");
  });
});

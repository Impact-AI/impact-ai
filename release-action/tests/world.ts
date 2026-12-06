// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksDigest, type PrivateBundle } from "../scripts/checks.js";

// the job's side: when IMPACT_KNOWLEDGE_RECEIPT is not set and the job can get a GitHub OIDC token, it fetches the
// bundle, writes it once to its environment's private release-inputs container with its own Azure identity (the blob name and
// If-None-Match of upload-knowledge.ts), computes the receipt by digest and goes on exactly as with a receipt. On a 409 it
// finds its earlier blob by release id and digest. It never logs bundle content.
export const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export const sourceDigest = "a".repeat(64);
export const releaseId = `rel_${"1".repeat(24)}`;
const project = (env: string) =>
  `/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/${env}/providers/Microsoft.CognitiveServices/accounts/fixture-${env}/projects/${env}`;
const binding = (env: string) => ({
  projectId: project(env),
  endpoint: `https://fixture-${env}.services.ai.azure.com/api/projects/${env}`,
  model: { deployment: "chosen-model", name: "gpt-5-mini", version: "2025-08-07" },
  vectorStores: [],
  toolConnections: { Orders: `${project(env)}/connections/orders` },
});
export const CONTAINER = "https://fixturestore.blob.core.windows.net/release-inputs";
export const AUDIENCE = "https://app.example.test";
export const INPUTS = `${AUDIENCE}/v1/products/prd_x/agent/release/inputs`;
/** What impact.ai's own pull request writes in the marker: the route of this Product and the token's audience. */
export const INPUTS_AT = { url: INPUTS, audience: AUDIENCE };
const sample = {
  id: "return-in-window",
  title: "Return",
  message: "I'd like to return my boots.",
  record: { order: "4471", returnable: true },
  judge: "consent_first" as const,
};

export async function world(
  withDocuments: boolean,
  /** What the marker names: the address impact.ai writes (default), none (a marker from before it did), or another value. */
  options: { inputsAt?: unknown } = { inputsAt: INPUTS_AT },
) {
  const documents = withDocuments
    ? [
        {
          name: "Return policy.md",
          text: "Items can be returned.",
          sha256: sha("Items can be returned."),
        },
      ]
    : [];
  const documentsDigest = sha(
    JSON.stringify(documents.map(({ name, sha256 }) => ({ name, sha256 }))),
  );
  const bundle: PrivateBundle = {
    format: "impact-agent-knowledge/v1",
    releaseId,
    sourceDigest,
    documents,
    checks: [
      {
        id: "sample:return-in-window",
        title: sample.title,
        message: sample.message,
        judges: ["consent_first"],
        sample,
      },
    ],
  };
  const digest = checksDigest(bundle.checks);
  const files = {
    "agent/agent.json": JSON.stringify({
      format: "impact-agent/v1",
      source: { digest: sourceDigest, agentId: "agt_fixture", draftNumber: 1 },
      name: "Orders",
      instructions: "instructions.md",
      rules: "rules.json",
      tools: [],
      target: {
        provider: "azure",
        development: binding("development"),
        production: binding("production"),
      },
      limits: { tokens: 6000, secondsPerTurn: 30 },
      modelUpgrade: "disabled",
      knowledge: withDocuments
        ? { required: true, sourceDigest, documentsDigest, documentCount: 1 }
        : { required: false },
      checks: { required: true, digest, count: 1 },
    }),
    "agent/instructions.md": "Ask before acting.",
    "agent/rules.json": JSON.stringify([
      { rule: "Ask before acting", check: "Action after consent" },
    ]),
    "agent/release.json": JSON.stringify({
      releaseId,
      sourceDigest,
      ...(options.inputsAt === undefined ? {} : { inputsAt: options.inputsAt }),
    }),
    "agent/checks.json": JSON.stringify({
      format: "impact-agent-checks/v1",
      sourceDigest,
      digest,
      count: 1,
      ids: [bundle.checks[0]!.id],
    }),
  };
  const root = await mkdtemp(join(tmpdir(), "i111-"));
  await mkdir(join(root, "agent"));
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  return { bundle, files, root, documentsDigest, digest };
}

/** The three services the job talks to, as recorders: GitHub's token endpoint, impact.ai's route, Azure's blob and Foundry. */
export function services(
  bundle: PrivateBundle,
  options: { already?: boolean; refuse?: { status: number; type: string } } = {},
) {
  const calls: { method: string; url: string; headers: Headers; body: string }[] = [];
  const blobs: { version: string; body: string }[] = [];
  const stores: unknown[] = [];
  const body = JSON.stringify(bundle);
  const digest = sha(body);
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({
      method,
      url,
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    });
    if (url.startsWith("https://actions.example.test/"))
      return Response.json({ value: "aaa.bbb.ccc" });
    if (url === INPUTS) {
      if (options.refuse)
        return Response.json(
          {
            type: `https://problems.impact.ai/${options.refuse.type}`,
            status: options.refuse.status,
            detail: "A named reason.",
          },
          { status: options.refuse.status },
        );
      if (options.already)
        return Response.json(
          {
            type: "https://problems.impact.ai/inputs_already_handed_over",
            status: 409,
            detail: `receipt_digest=${digest} handed_over_at=2026-11-16T10:00:00.000Z`,
          },
          { status: 409 },
        );
      return new Response(body, {
        headers: { "x-impact-receipt-digest": digest, "content-type": "application/json" },
      });
    }
    if (url.startsWith(CONTAINER)) {
      if (method === "PUT") {
        if (blobs.length && new Headers(init.headers).get("If-None-Match") === "*")
          return new Response(null, { status: 409 });
        const version = `2026-11-16T10:00:0${blobs.length}Z`;
        blobs.push({ version, body: String(init.body) });
        return new Response(null, { status: 201, headers: { "x-ms-version-id": version } });
      }
      if (url.includes("comp=list"))
        return new Response(
          `<EnumerationResults><Blobs>${blobs
            .map(
              (blob) =>
                `<Blob><Name>${releaseId}.json</Name><VersionId>${blob.version}</VersionId></Blob>`,
            )
            .join("")}</Blobs></EnumerationResults>`,
        );
      const version = decodeURIComponent(new URL(url).searchParams.get("versionid") ?? "");
      const found = blobs.find((blob) => blob.version === version);
      return found ? new Response(found.body) : new Response(null, { status: 404 });
    }
    if (url.includes("/openai/v1/")) {
      const resource = url.split("/openai/v1/")[1]!;
      if (resource === "vector_stores" && method === "POST") {
        const created = { id: "vs_one", ...JSON.parse(String(init.body)) };
        stores.push(created);
        return Response.json({ id: "vs_one" });
      }
      if (resource === "files") return Response.json({ id: "file-one" });
      if (resource.startsWith("vector_stores/vs_one/files")) return Response.json({});
      if (resource === "vector_stores/vs_one")
        return Response.json({
          status: "completed",
          file_counts: { completed: 1, total: 1, in_progress: 0 },
        });
      if (resource.startsWith("vector_stores?"))
        return Response.json({
          data: stores.map((each) => ({
            id: "vs_one",
            status: "completed",
            metadata: (each as { metadata: unknown }).metadata,
            file_counts: { completed: 1, total: 1, in_progress: 0 },
          })),
        });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { fetcher, calls, blobs, stores, digest };
}
export const env = (extra: Record<string, string | undefined> = {}) => ({
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example.test/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
  IMPACT_REPLAY_CONTAINER_URL: CONTAINER,
  ...extra,
});
export const deps = (fetcher: typeof fetch, saved: unknown[] = []) => ({
  fetcher,
  getToken: (audience: string) => `azure-token-for-${audience}`,
  save: async (value: unknown) => {
    saved.push(structuredClone(value));
  },
  wait: async () => {},
});

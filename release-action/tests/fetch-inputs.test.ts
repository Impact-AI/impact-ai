// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { fetchInputs, InputsFetchFailure } from "../scripts/fetch-inputs.js";
import { inputsAddress, prepareRelease } from "../scripts/release.js";
import {
  AUDIENCE,
  CONTAINER,
  deps,
  env,
  INPUTS,
  INPUTS_AT,
  releaseId,
  services,
  world,
} from "./world.js";

// the job's side: when IMPACT_KNOWLEDGE_RECEIPT is not set and the job can get a GitHub OIDC token, it fetches the
// bundle, writes it once to its environment's private release-inputs container with its own Azure identity (the blob name and
// If-None-Match of upload-knowledge.ts), computes the receipt by digest and goes on exactly as with a receipt. On a 409 it
// finds its earlier blob by release id and digest. It never logs bundle content.
describe("the job fetches the bundle itself", () => {
  it("fetches with the job's token for impact.ai's audience, stores it once under the release's blob name, and the receipt carries on as a person's would", async () => {
    const { bundle, files, root } = await world(false);
    const world2 = services(bundle);
    const digest = world2.digest;
    const saved: unknown[] = [];
    const result = await fetchInputs(
      { env: env(), environment: "development", root },
      deps(world2.fetcher, saved),
    );
    expect(result.state).toBe("fetched");
    const token = world2.calls.find((call) =>
      call.url.startsWith("https://actions.example.test/"),
    )!;
    expect(new URL(token.url).searchParams.get("audience")).toBe("https://app.example.test");
    expect(token.headers.get("authorization")).toBe("Bearer request-secret");
    const asked = world2.calls.find((call) => call.url === INPUTS)!;
    expect(asked.headers.get("authorization")).toBe("Bearer aaa.bbb.ccc");
    expect(JSON.parse(asked.body)).toEqual({ releaseId });
    // Written once to the container, by this job's Azure identity, with the same name and guard as upload-knowledge.ts.
    const put = world2.calls.find((call) => call.method === "PUT")!;
    expect(put.url).toBe(`${CONTAINER}/${releaseId}.json`);
    expect(put.headers.get("If-None-Match")).toBe("*");
    expect(put.headers.get("authorization")).toBe(
      "Bearer azure-token-for-https://storage.azure.com",
    );
    expect(world2.blobs).toHaveLength(1);
    if (result.state !== "fetched") throw new Error("unreachable");
    expect(result.receipt).toMatchObject({
      state: "completed",
      environment: "development",
      vectorStoreId: null,
      documentCount: 0,
      replay: { sha256: digest, checksDigest: expect.any(String), checkCount: 1 },
    });
    // The release goes on exactly as with a receipt a person set: its plan accepts it.
    expect(prepareRelease(files, "development", result.receipt).knowledge).toMatchObject({
      replay: { sha256: digest },
    });
    // Nothing logged or saved holds a document or check text.
    expect(JSON.stringify(saved)).not.toContain("boots");
  });

  it("needs no variable: a workflow whose environment sets none asks where the marker says, with the audience it names", async () => {
    const { bundle, root } = await world(false);
    const world2 = services(bundle);
    const bare = env();
    expect(bare).not.toHaveProperty("IMPACT_INPUTS_URL");
    expect(bare).not.toHaveProperty("IMPACT_INPUTS_AUDIENCE");
    expect(
      (await fetchInputs({ env: bare, environment: "development", root }, deps(world2.fetcher)))
        .state,
    ).toBe("fetched");
    const token = world2.calls.find((call) =>
      call.url.startsWith("https://actions.example.test/"),
    )!;
    expect(new URL(token.url).searchParams.get("audience")).toBe(AUDIENCE);
    expect(world2.calls.some((call) => call.url === INPUTS && call.method === "POST")).toBe(true);
  });

  it("lets the variables override the marker, each on its own", async () => {
    const { bundle, root } = await world(false);
    const world2 = services(bundle);
    await fetchInputs(
      {
        env: env({ IMPACT_INPUTS_AUDIENCE: "https://override.example.test" }),
        environment: "development",
        root,
      },
      deps(world2.fetcher),
    ).catch(() => undefined);
    const token = world2.calls.find((call) =>
      call.url.startsWith("https://actions.example.test/"),
    )!;
    expect(new URL(token.url).searchParams.get("audience")).toBe("https://override.example.test");
    const marker = JSON.stringify({ inputsAt: INPUTS_AT });
    expect(inputsAddress(marker, { IMPACT_INPUTS_URL: "https://x.example.test/y" })).toEqual({
      url: "https://x.example.test/y",
      audience: AUDIENCE,
    });
    expect(inputsAddress(marker, {})).toEqual(INPUTS_AT);
  });

  it("believes only impact.ai's route for one product on the audience's own https origin, and a marker without it names nothing", () => {
    const named = (inputsAt: unknown) => inputsAddress(JSON.stringify({ inputsAt }), {});
    expect(named(INPUTS_AT)).toEqual(INPUTS_AT);
    expect(inputsAddress(JSON.stringify({ releaseId }), {})).toBeNull();
    expect(inputsAddress("not json", {})).toBeNull();
    expect(inputsAddress(undefined, {})).toBeNull();
    for (const bad of [
      { url: INPUTS_AT.url, audience: "https://other.example.test" },
      {
        url: "http://app.example.test/v1/products/p/agent/release/inputs",
        audience: "http://app.example.test",
      },
      { url: `${AUDIENCE}/v1/products/p/agent/release/other`, audience: AUDIENCE },
      { url: `${AUDIENCE}/v1/products/p/agent/release/inputs`, audience: `${AUDIENCE}/` },
      { ...INPUTS_AT, extra: true },
      { url: INPUTS_AT.url },
      "https://app.example.test",
    ])
      expect(named(bad), JSON.stringify(bad)).toBeNull();
  });

  it("makes the documents' vector store in this environment's project too, as the person's route does", async () => {
    const { bundle, files, root, documentsDigest } = await world(true);
    const world2 = services(bundle);
    const result = await fetchInputs(
      { env: env(), environment: "development", root },
      deps(world2.fetcher),
    );
    if (result.state !== "fetched") throw new Error("not fetched");
    expect(result.receipt).toMatchObject({
      vectorStoreId: "vs_one",
      documentCount: 1,
      documentsDigest,
    });
    expect(prepareRelease(files, "development", result.receipt).knowledge?.vectorStoreId).toBe(
      "vs_one",
    );
  });

  it("finds its earlier blob by release id and digest on a 409, and builds the same receipt", async () => {
    const { bundle, files, root } = await world(true);
    const first = services(bundle);
    const digest = first.digest;
    const saved: unknown[] = [];
    const made = await fetchInputs(
      { env: env(), environment: "development", root },
      deps(first.fetcher, saved),
    );
    // The job runs again (a re-run): impact.ai says it has handed the bundle over, and the blob and store are there.
    const again = services(bundle, { already: true });
    again.blobs.push(...first.blobs);
    again.stores.push(...first.stores);
    const result = await fetchInputs(
      { env: env(), environment: "development", root },
      deps(again.fetcher),
    );
    expect(result.state).toBe("recovered");
    if (result.state !== "recovered" || made.state !== "fetched") throw new Error("unreachable");
    expect(result.receipt).toMatchObject({ vectorStoreId: "vs_one", replay: { sha256: digest } });
    expect(result.receipt.replay?.blobUrl).toBe(made.receipt.replay?.blobUrl);
    expect(again.calls.some((call) => call.method === "PUT")).toBe(false);
    expect(prepareRelease(files, "development", result.receipt).knowledge).toBeTruthy();
  });

  it("names a blob that is not there on a 409 and a refusal impact.ai made, with no content", async () => {
    const { bundle, root } = await world(false);
    const none = services(bundle, { already: true });
    await expect(
      fetchInputs({ env: env(), environment: "development", root }, deps(none.fetcher)),
    ).rejects.toMatchObject({ reason: "earlier_blob_not_found" });
    const refused = services(bundle, { refuse: { status: 403, type: "inputs_commit" } });
    await expect(
      fetchInputs({ env: env(), environment: "development", root }, deps(refused.fetcher)),
    ).rejects.toEqual(
      expect.objectContaining({ reason: "inputs_commit", detail: "A named reason." }),
    );
    expect(new InputsFetchFailure("x").reason).toBe("x");
  });
});

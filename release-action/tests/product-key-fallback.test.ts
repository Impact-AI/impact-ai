// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fetchInputs } from "../scripts/fetch-inputs.js";
import { prepareRelease } from "../scripts/release.js";
import { deps, env, releaseId, services, world } from "./world.js";

// the job's side: a workflow that cannot use a token falls back to the receipt a person sets ('s
// browser route): the fetch asks nothing and writes nothing, and the release needs that receipt exactly as before.
describe("the fallback stays", () => {
  it("asks nothing and writes nothing when a receipt is set, or when no token can be had", async () => {
    const { bundle, root } = await world(false);
    const world2 = services(bundle);
    expect(
      await fetchInputs(
        { env: env({ IMPACT_KNOWLEDGE_RECEIPT: "{}" }), environment: "development", root },
        deps(world2.fetcher),
      ),
    ).toEqual({ state: "skipped", reason: "receipt_present" });
    expect(
      await fetchInputs(
        { env: env({ ACTIONS_ID_TOKEN_REQUEST_URL: undefined }), environment: "development", root },
        deps(world2.fetcher),
      ),
    ).toEqual({ state: "skipped", reason: "no_token" });
    expect(world2.calls).toEqual([]);
    // A marker from before impact.ai wrote the address, and no variable: the job asks nothing.
    const older = await world(false, { inputsAt: undefined });
    const world3 = services(older.bundle);
    expect(
      await fetchInputs(
        { env: env(), environment: "development", root: older.root },
        deps(world3.fetcher),
      ),
    ).toEqual({ state: "skipped", reason: "no_token" });
    expect(world3.calls).toEqual([]);
    // The release then needs the receipt a person sets, exactly as before.
    expect(await readFile(join(root, "agent/release.json"), "utf8")).toContain(releaseId);
  });

  it("inspects the definition before it has its inputs, only for a job that will fetch them", async () => {
    const { files } = await world(false);
    expect(() => prepareRelease(files, "development")).toThrow();
    expect(prepareRelease(files, "development", undefined, true).bundleDigest).toMatch(
      /^[0-9a-f]{64}$/u,
    );
  });
});

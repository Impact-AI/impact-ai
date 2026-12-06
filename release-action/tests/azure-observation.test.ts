// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { exportInvocation } from "../scripts/observe.js";

const observation = {
  agentName: `impact-${"a".repeat(32)}`,
  agentVersion: "7",
  releaseId: `rel_${"a".repeat(24)}`,
  sourceDigest: "b".repeat(64),
  bundleDigest: "c".repeat(64),
  environment: "development" as const,
  projectId: "/subscriptions/fixture/resourceGroups/fixture",
  responseId: "resp_fixture",
  completed: true,
  startedAtMs: 1000,
  endedAtMs: 1001,
};
const config = { endpoint: "https://ingest.example.test/v1/traces", productKey: "fixture-token" };
describe("opt-in qualification observation", () => {
  it("distinguishes accepted intake pending readback from refusal or uncertain export", async () => {
    expect(
      await exportInvocation(observation, config, async () => new Response("{}")),
    ).toMatchObject({ state: "accepted_pending_readback" });
    expect(
      await exportInvocation(
        observation,
        config,
        async () => new Response('{"partialSuccess":{"rejectedSpans":"1"}}'),
      ),
    ).toMatchObject({ state: "refused" });
    expect(
      await exportInvocation(
        observation,
        config,
        async () => new Response("private error", { status: 401 }),
      ),
    ).toMatchObject({ state: "refused" });
    expect(
      await exportInvocation(observation, config, async () => new Response("private malformed")),
    ).toMatchObject({ state: "unknown" });
  });
  it("refuses credential-bearing or insecure endpoint configuration without sending a key", async () => {
    const send = vi.fn();
    for (const endpoint of [
      "http://ingest.example.test/v1/traces",
      "https://user:pass@ingest.example.test/v1/traces",
      "https://ingest.example.test/v1/traces?token=private",
      "https://ingest.example.test/other",
    ])
      expect(await exportInvocation(observation, { ...config, endpoint }, send)).toMatchObject({
        state: "invalid_configuration",
      });
    expect(send).not.toHaveBeenCalled();
  });
});

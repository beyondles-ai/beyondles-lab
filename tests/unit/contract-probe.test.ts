import { describe, expect, it } from "vitest";

import { CONTRACT_PROBE_EDGES as CHECK_EDGES, PROBE_MAX_TOKENS } from "../../scripts/support/door-use.mjs";
import { CONTRACT_PROBE_EDGES, contractProbeAllowed } from "@/lib/platform/door";

/** Item B1: the Lab's contract probe is bounded by the frame (docs/FRAME.md 7c). */
describe("contractProbeAllowed", () => {
  it("allows the probe outside production", () => {
    expect(contractProbeAllowed({ NODE_ENV: "development" })).toBe(true);
    expect(contractProbeAllowed({})).toBe(true);
  });

  it("refuses it in production unless CONTRACT_CHECK=1", () => {
    expect(contractProbeAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(contractProbeAllowed({ NODE_ENV: " Production " })).toBe(false);
    expect(contractProbeAllowed({ NODE_ENV: "production", CONTRACT_CHECK: "true" })).toBe(false);
    expect(contractProbeAllowed({ NODE_ENV: "production", CONTRACT_CHECK: "1" })).toBe(true);
  });

  it("names the same edges as the frame check, with a cap of 8 tokens", () => {
    expect([...CONTRACT_PROBE_EDGES]).toEqual(CHECK_EDGES);
    expect(PROBE_MAX_TOKENS).toBe(8);
  });
});

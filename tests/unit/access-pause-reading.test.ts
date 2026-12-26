import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { readsOnly } from "@/server/access/maintenance";

/**
 * Which access routes go on while the writes of a move are closed. A route
 * that only reads must answer; a route that writes must wait.
 */
describe("the pause of a move at the access routes", () => {
  it("lets the POST routes that only read through", () => {
    for (const path of [
      "labels",
      "note/n1/preview",
      "consents/check",
      "consents/used",
      "things/summary",
      "things/titles",
      "references/check",
      "owned-shared",
    ])
      expect(readsOnly(path, false), path).toBe(true);
  });

  it("holds everything else back", () => {
    for (const path of [
      "consents/register",
      "consents/end",
      "note/n1",
      "requests",
      "consents/check/more",
    ])
      expect(readsOnly(path, false), path).toBe(false);
  });

  it("counts consents/check as a write in a Lab with a type made from sources", () => {
    // There the check ends the open questions of a source that left.
    expect(readsOnly("consents/check", true)).toBe(false);
    expect(readsOnly("consents/used", true)).toBe(true);
    expect(readsOnly("things/titles", true)).toBe(true);
  });
});

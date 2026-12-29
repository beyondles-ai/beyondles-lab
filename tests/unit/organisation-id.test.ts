import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { sessionFromPayload } from "@/lib/auth";
import { organisationIdOf } from "@/lib/organisation-id";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** One spelling of the organisation inside a Lab. On real rows: tests/db/organisation-spelling.db.test.ts. */
describe("the id of an organisation", () => {
  it("comes in lower case, whatever case it arrived in", () => {
    expect(organisationIdOf(` ${ORG.toUpperCase()} `)).toBe(ORG);
    expect(organisationIdOf(ORG)).toBe(ORG);
  });

  it.each([undefined, null, 42, "", "42", `${ORG}0`, "a slug"])(
    "%s is no id",
    (value) => {
      expect(organisationIdOf(value)).toBeNull();
    },
  );

  it("a session never carries capitals, nor does the slug that stands in for a missing one", () => {
    expect(
      sessionFromPayload({
        type: "access",
        userId: "u",
        organisationId: ORG.toUpperCase(),
      }),
    ).toMatchObject({ organisationId: ORG, organisationSlug: ORG });
  });
});

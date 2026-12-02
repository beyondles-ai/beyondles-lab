import { afterEach, describe, expect, it } from "vitest";

import { SEE_ONLY_RULES } from "@/lib/access-extra";
import { canEdit, canManage, canSee, visibleWhere } from "@/lib/access-rules";
import { localAccessContext, workerAccessContext, type AccessContext } from "@/lib/platform/access";

/**
 * The see-only extension point (docs/FRAME.md 7c): a Lab adds a narrow
 * "may see" branch in src/lib/access-extra.ts. It never yields edit or
 * manage, never reaches a worker key or a person without product access,
 * and never crosses the organisation.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

function person(overrides: Partial<AccessContext> = {}): AccessContext {
  return {
    ...localAccessContext({ userId: "u1", email: "a@b.c", organisationId: ORG, role: "member" }),
    source: "platform",
    governed: true,
    productRole: "user",
    membersMayShareOrg: false,
    ...overrides,
  };
}

// A private row of somebody else that lists u1 as an internal participant.
const row = {
  id: "n1",
  organisationId: ORG,
  ownerUserId: "u9",
  visibility: "PRIVATE" as const,
  collectionId: null,
  participants: [{ userId: "u1", isInternal: true }],
};

function installRule(): void {
  SEE_ONLY_RULES.note = {
    where: (p) => ({ participants: { some: { isInternal: true, userId: p.userId } } }),
    matches: (p, r) =>
      Array.isArray(r.participants) &&
      (r.participants as { userId?: string; isInternal?: boolean }[]).some(
        (x) => x?.isInternal === true && x?.userId === p.userId,
      ),
  };
}

afterEach(() => {
  delete SEE_ONLY_RULES.note;
});

describe("see-only rules", () => {
  it("without a rule nothing changes", () => {
    expect(canSee(person(), "note", row)).toBe(false);
  });

  it("a rule lets the person see, never edit or manage", () => {
    installRule();
    expect(canSee(person(), "note", row)).toBe(true);
    expect(canEdit(person(), "note", row)).toBe(false);
    expect(canManage(person(), row)).toBe(false);
  });

  it("the list query adds the branch inside the organisation filter", () => {
    installRule();
    const where = visibleWhere(person(), "note") as { organisationId: string; OR: unknown[] };
    expect(where.organisationId).toBe(ORG);
    expect(where.OR.at(-1)).toEqual({ participants: { some: { isInternal: true, userId: "u1" } } });
  });

  it("a row of another organisation or without an organisation is refused", () => {
    installRule();
    expect(canSee(person(), "note", { ...row, organisationId: OTHER })).toBe(false);
    const { organisationId: _drop, ...noOrg } = row;
    void _drop;
    expect(canSee(person(), "note", noOrg)).toBe(false);
  });

  it("a worker key and a person without product access get no branch", () => {
    installRule();
    expect(canSee(workerAccessContext(ORG), "note", row)).toBe(false);
    expect(visibleWhere(workerAccessContext(ORG), "note")).toEqual({
      organisationId: ORG,
      OR: [{ visibility: "ORGANISATION" }],
    });
    const noAccess = person({ productRole: null });
    expect(canSee(noAccess, "note", row)).toBe(false);
  });

  it("a rule that throws or misses its relation grants nothing", () => {
    SEE_ONLY_RULES.note = {
      where: () => ({}),
      matches: () => {
        throw new Error("shape");
      },
    };
    expect(canSee(person(), "note", row)).toBe(false);
  });
});

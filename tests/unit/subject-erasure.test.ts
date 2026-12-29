import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { machineActor, uiActor, type Actor } from "@/lib/actor";
import type { ApiKeyContext } from "@/lib/api-auth";
import { callerFromClaims, type AccessThing } from "@/lib/platform-client/core/access-list";
import {
  companyKeyCaller,
  localAccessContext,
  personCaller,
  workerAccessContext,
  type AccessContext,
} from "@/lib/platform/access";
import { erasureAuditDetails, erasureRefusal, mayEraseSubjectData } from "@/lib/subject-erasure";

/**
 * Erasure by the customer (docs/FRAME.md 9.4): who may erase a data
 * subject's records, and an audit line with counts only. The access list of
 * the thing decides who sees it.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222221";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const MEMBER = "22222222-2222-4222-8222-222222222223";

function access(userId: string, productRole: "user" | "product_admin" = "user"): AccessContext {
  return {
    ...localAccessContext({ userId, email: "p@example.test", organisationId: ORG, role: "member" }),
    source: "platform",
    governed: true,
    productRole,
  };
}

async function inScreen(userId: string, role?: "product_admin"): Promise<Actor> {
  const context = access(userId, role);
  return uiActor({ access: context, caller: await personCaller(context, { mode: "session" }), organisationId: ORG, token: null });
}

function byKey(over: Partial<ApiKeyContext> & Pick<ApiKeyContext, "access" | "caller">): Actor {
  return machineActor({
    organisationId: ORG, keyId: "k-1", keyName: "k", createdByUserId: over.caller.personUserId, kind: "user", via: "api-key",
    onBehalf: null, scopes: ["*"], beyondlesKeyId: null, ...over,
  });
}

function thing(accessKeys: string[], over: Partial<AccessThing> = {}): AccessThing {
  return {
    organisationId: ORG, type: "note", id: "a1", ownerUserId: OWNER, managedBy: null, inherits: false, parentId: null,
    accessVersion: 1, accessKeys: [...accessKeys, `user:${OWNER}=own`], deletedAt: null, deletedBy: null, lockedAt: null,
    purgeAfter: null, ...over,
  };
}

const ownPrivate = thing([]);
const orgWide = thing([`org:${ORG}=change`]);

describe("mayEraseSubjectData", () => {
  it("allows the owner of the thing", async () => {
    expect(mayEraseSubjectData(await inScreen(OWNER), ownPrivate)).toBe(true);
  });

  it("allows a product admin who sees the thing", async () => {
    expect(mayEraseSubjectData(await inScreen(ADMIN, "product_admin"), orgWide)).toBe(true);
  });

  it("refuses a product admin who does not see the thing (no superset)", async () => {
    expect(erasureRefusal(await inScreen(ADMIN, "product_admin"), ownPrivate)).toBe("not_visible");
  });

  it("refuses everybody for a thing of another organisation, also its owner", async () => {
    const foreign = thing([], { organisationId: "99999999-1111-4111-8111-111111111111" });
    expect(erasureRefusal(await inScreen(OWNER), foreign)).toBe("not_visible");
  });

  it("refuses a person who may only change it", async () => {
    expect(erasureRefusal(await inScreen(MEMBER), orgWide)).toBe("not_owner_or_admin");
  });

  it("asks for the thing it lies in, and follows that one's trash", async () => {
    const inside = thing([], { type: "note_section", id: "s1", parentId: "a1" });
    const owner = await inScreen(OWNER);
    expect(() => erasureRefusal(owner, inside)).toThrow();
    expect(erasureRefusal(owner, inside, ownPrivate)).toBeNull();
    expect(erasureRefusal(owner, inside, thing([], { deletedAt: new Date() }))).toBe("not_visible");
  });

  it("refuses a company key", () => {
    const caller = companyKeyCaller({ id: "k-1", organisationId: ORG, scopes: ["*"] });
    expect(erasureRefusal(byKey({ kind: "worker", access: workerAccessContext(ORG), caller }), orgWide)).toBe("no_person");
  });

  it("refuses every chat and every agent, also in the view of the owner", async () => {
    const fetch = {
      person: async (_org: string, userId: string) => ({ ...access(userId, "product_admin"), source: "api-key" }) as never,
      organisationHasProduct: async () => true,
    };
    const claims = { cp: "horaizon", org: ORG, iat: 1, scp: ["examplelab:read"] };
    const agt = { id: "a", level: "private" as const, owner: OWNER };
    const via = { kind: "agent" as const, id: "a" };
    for (const token of [
      { ...claims, typ: "beyondles-obo+jwt", agt },
      { ...claims, typ: "beyondles-obo+jwt", agt: { id: "a", level: "organisation" as const } },
      { ...claims, typ: "beyondles-obo-via+jwt", sub: OWNER, via },
    ]) {
      const caller = await callerFromClaims(token, fetch, { productKey: "examplelab" });
      expect(erasureRefusal(byKey({ via: "on-behalf", access: access(OWNER), caller }), orgWide)).toBe("agent");
    }
  });

  it("allows the owner's own key (a person stands behind it)", async () => {
    const context = access(OWNER);
    const caller = await personCaller(context, { mode: "key", keyId: "k-1", scopes: ["*"] });
    expect(mayEraseSubjectData(byKey({ access: context, caller }), ownPrivate)).toBe(true);
  });

  it("refuses the key of a product admin on what is not his, who may do it at the screen", async () => {
    const caller = await personCaller(access(ADMIN, "product_admin"), { mode: "key", keyId: "k-1", scopes: ["*"] });
    expect(erasureRefusal(byKey({ access: access(ADMIN, "product_admin"), caller }), orgWide)).toBe("not_owner_or_admin");
    expect(erasureRefusal(await inScreen(ADMIN, "product_admin"), orgWide)).toBeNull();
  });
});

describe("erasureAuditDetails", () => {
  it("carries the target and the counts", () => {
    expect(erasureAuditDetails("person", { records: 3, messages: 12, skipped: 0 })).toEqual({
      target: "person",
      records: 3,
      messages: 12,
      skipped: 0,
    });
  });

  it("refuses anything that is not a count", () => {
    const leak = { email: "visitor@example.test" } as unknown as Record<string, number>;
    expect(() => erasureAuditDetails("person", leak)).toThrow(/counts only/);
    expect(() => erasureAuditDetails("record", { records: -1 })).toThrow();
    expect(() => erasureAuditDetails("record", { records: 1.5 })).toThrow();
  });
});

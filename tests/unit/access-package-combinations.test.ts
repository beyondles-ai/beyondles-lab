import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM } from "../support/on-behalf";

vi.mock("server-only", () => ({}));

import { accessPlatform } from "@/lib/access/platform";
import { accessRegistry } from "@/lib/access/registry";
import {
  AccessUnavailableError,
  accessKeysOf,
  planAccessChange,
  thingFromRow,
  type AccessPatch,
  type EntryInput,
} from "@/lib/platform-client/core/access-list";
import {
  __clearAccessCacheForTests,
  getAccessContext,
  getApiKeyAccessContext,
  personCaller,
} from "@/lib/platform/access";

/**
 * This Lab may be live before the platform that knows the access lists, and an
 * answer of the older platform says less: no principals, no role in a team, no
 * organisation-wide switch for private things, and 404 for every new route.
 * The Lab then derives what follows from the old answer, and closes what does
 * not. A database test (tests/db/access-routes.db.test.ts) has the same through
 * the routes, and tests/db/access-events-order.db.test.ts the waiting outbox.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "33333333-3333-4333-8333-333333333331";
const BEN = "33333333-3333-4333-8333-333333333332";
const [LED, JOINED] = [
  "44444444-4444-4444-8444-444444444441",
  "44444444-4444-4444-8444-444444444442",
];
const NOW = new Date("2026-12-24T10:00:00.000Z");

/** Word for word what the platform answered before Dev #453. */
const oldContext = (person: {
  orgRole: string;
  productRole: string | null;
}) => ({
  userId: ANNA,
  organisationId: ORG,
  email: "anna@example.test",
  orgRole: person.orgRole,
  collections: [
    { id: LED, name: "Sales", isOwner: true },
    { id: JOINED, name: "Support", isOwner: false },
  ],
  settings: { membersMayShareOrg: true, membersMayCreateCollections: true },
  product: {
    key: "examplelab",
    productRole: person.productRole,
    mayPublish: false,
    releaseStep: null,
    accessMode: "assigned",
    governed: true,
  },
  grantedObjects: {},
});

let person: { orgRole: string; productRole: string | null };
let asked: string[];

beforeEach(() => {
  person = { orgRole: "member", productRole: "user" };
  asked = [];
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "service-key-of-this-test");
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  vi.stubGlobal(
    "fetch",
    async (address: string | URL, init: RequestInit = {}) => {
      const { pathname } = new URL(String(address));
      asked.push(`${init.method ?? "GET"} ${pathname}`);
      if (pathname === "/api/access/me")
        return Response.json({ success: true, data: oldContext(person) });
      if (pathname.endsWith("/context")) {
        return Response.json({
          success: true,
          data: { ...oldContext(person), revokedAt: null, memberActive: true },
        });
      }
      return Response.json(
        {
          success: false,
          error: {
            code: "NOT_FOUND",
            message: `No route for ${init.method ?? "GET"} ${pathname}`,
          },
        },
        { status: 404 },
      );
    },
  );
  for (const method of ["warn", "error"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
  __clearAccessCacheForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("an old platform with the new package: who somebody is", () => {
  const PLAIN = [`org:${ORG}`, `team:${JOINED}`, `team:${LED}`, `user:${ANNA}`];

  it("derives the principals, and whoever owned a team manages it", async () => {
    const context = await getAccessContext("token");
    const caller = await personCaller(context!, { mode: "session" });
    expect([...caller.principals].sort()).toEqual(
      [`group:team-managers:${LED}`, ...PLAIN].sort(),
    );
    expect(caller).toMatchObject({
      humanPresent: true,
      personUserId: ANNA,
      organisationId: ORG,
    });
  });

  it("derives the two admin groups for an admin, at the screen and with his key", async () => {
    person = { orgRole: "admin", productRole: "product_admin" };
    const admin = [
      `group:org-admins:${ORG}`,
      `group:product-admins:examplelab:${ORG}`,
    ];
    const screen = await personCaller((await getAccessContext("token"))!, {
      mode: "session",
    });
    for (const group of admin) expect(screen.principals).toContain(group);
    const key = await getApiKeyAccessContext({
      organisationId: ORG,
      createdByUserId: ANNA,
      createdAt: new Date(),
    } as never);
    expect(key.ok).toBe(true);
  });

  it("without a role in this Lab nobody gets in through a team", async () => {
    person = { orgRole: "member", productRole: null };
    const context = await getAccessContext("token");
    expect(
      (await personCaller(context!, { mode: "session" })).principals,
    ).toEqual([]);
  });
});

describe("an old platform with the new package: what it cannot do yet", () => {
  const CALLS: [string, () => Promise<unknown>][] = [
    [
      "checking who is added",
      () =>
        accessPlatform().checkPrincipals({
          organisationId: ORG,
          actorUserId: ANNA,
          principals: [`user:${BEN}`],
        }),
    ],
    [
      "searching people",
      () => accessPlatform().searchPeople(ORG, "be", "token"),
    ],
    [
      "the members of a team",
      () => accessPlatform().principalMembers(ORG, `team:${LED}`),
    ],
    [
      "the circle of a capability",
      () => accessPlatform().capabilityCircle(ORG, BEN),
    ],
    [
      "the audit log",
      () =>
        accessPlatform().sendEvents(ORG, [
          {
            id: ANNA,
            action: "access.granted",
            type: "note",
            objectId: BEN,
            actorUserId: ANNA,
            createdAt: NOW.toISOString(),
          },
        ]),
    ],
  ];
  it.each(CALLS)(
    "%s ends as unavailable (503), never as 'no' and never as 'yes'",
    async (_, call) => {
      await expect(call()).rejects.toBeInstanceOf(AccessUnavailableError);
      expect(asked).toHaveLength(1);
    },
  );

  it("taking somebody away needs no answer of it, adding somebody does", async () => {
    const caller = await personCaller((await getAccessContext("token"))!, {
      mode: "session",
    });
    const entries: EntryInput[] = [{ principal: `user:${BEN}`, level: "see" }];
    const row = {
      id: JOINED,
      organisationId: ORG,
      ownerUserId: ANNA,
      managedBy: null,
      inherits: false,
      accessVersion: 1,
      deletedAt: null,
      lockedAt: null,
      createdBy: ANNA,
      createdAt: NOW,
      firstSharedAt: NOW,
      privateHistory: "known",
      purgeAfter: null,
      deletedBy: null,
      accessKeys: accessKeysOf({
        ownerUserId: ANNA,
        managedBy: null,
        entries: entries as never,
      }),
    };
    const plan = (patch: Omit<AccessPatch, "expectedVersion">) =>
      planAccessChange({
        registry: accessRegistry,
        caller,
        thing: thingFromRow(accessRegistry, "note", row, ORG),
        parent: null,
        entries: entries as never,
        patch: { expectedVersion: 1, ...patch },
        checked: new Map(),
        now: NOW,
      } as never);
    expect(plan({ remove: [`user:${BEN}`] })).toMatchObject({
      ok: true,
      plan: { remove: [`user:${BEN}`] },
    });
    expect(
      plan({ set: [{ principal: `team:${LED}`, level: "see" }] }),
    ).toMatchObject({ ok: false });
  });
});

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { originOf } from "@/lib/platform-client/core/access-list";

import {
  JWKS_URL,
  PLATFORM,
  TEST_ISSUER,
  keyDocument,
  signToken,
  type TestClaims,
} from "../support/on-behalf";

vi.mock("server-only", () => ({}));

/**
 * Who asks, for every kind of proof this Lab accepts (contract 3, 8, 17.5):
 * the real doors, a platform and a Suite that are faked at the network, and
 * the real tokens. A caller that carries too much opens things to strangers,
 * so each kind is compared with its complete list.
 */
const h = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  suite: "ok" as "ok" | "unavailable",
  headers: new Headers(),
  headersFail: false,
  groups: null as null | (() => unknown),
  db: {
    apiKey: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
    organisation: {
      upsert: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => null),
    },
    $transaction: vi.fn(async (work: (tx: unknown) => unknown) =>
      work({ $queryRawUnsafe: vi.fn(async () => []) }),
    ),
  },
}));
vi.mock("@/lib/db", () => ({ db: h.db }));
vi.mock("next/headers", () => ({
  headers: async () => {
    if (h.headersFail) throw new Error("outside a request");
    return h.headers;
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  unstable_rethrow: () => {},
}));
vi.mock("@/lib/auth", () => ({
  getSessionState: async () =>
    h.suite === "unavailable"
      ? { state: "unavailable" }
      : h.session
        ? { state: "ok", session: h.session }
        : { state: "signed-out" },
  SessionUnavailableError: class SessionUnavailableError extends Error {},
  getAuthToken: async () => "token-anna",
  organisationDisplayName: () => "Acme",
}));
vi.mock("@/lib/access/lab-principals", () => ({
  ADMIN_LIKE_GROUPS: ["heads"],
  labPrincipals: () => (h.groups ? h.groups() : []),
  membersOf: async () => null,
}));

import { POST as mcpRoute } from "@/app/api/mcp/route";
import { callerOfStored } from "@/lib/access/people";
import { machineActor } from "@/lib/actor";
import { requireApiKey, type ApiKeyContext } from "@/lib/api-auth";
import { ApiError } from "@/lib/api-errors";
import { hashApiKey } from "@/lib/api-keys";
import { __clearGateCacheForTests } from "@/lib/platform-access";
import {
  AccessRefusedError,
  AccessUnavailableError,
  AccessUsageError,
} from "@/lib/platform-client/core/access-list";
import {
  __clearAccessCacheForTests,
  agentAccessContext,
  apiKeyAccessContext,
  hasProductAccess,
  personCaller,
} from "@/lib/platform/access";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { requireAccessOrNull, requireSessionCaller } from "@/lib/rbac";
import { __resetOboDoorForTests } from "@/lib/tool-door/obo-door";
import { __resetReleaseGateForTests } from "@/lib/tool-door/release-gate";

const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "33333333-3333-4333-8333-333333333331";
const TEAM = "44444444-4444-4444-8444-444444444441";
const CAP = "55555555-5555-4555-8555-555555555551";
const KEY = "66666666-6666-4666-8666-666666666661";
const APP = "https://examplelab.test";
const OPEN = { method: "GET" };

const EVERYTHING_OF_ANNA = [
  `group:org-admins:${ORG}`,
  `group:product-admins:examplelab:${ORG}`,
  `group:team-managers:${TEAM}`,
  `org:${ORG}`,
  `team:${TEAM}`,
  `user:${ANNA}`,
];
const WITHOUT_ADMIN = EVERYTHING_OF_ANNA.filter((one) => !/admins/.test(one));
/** Two groups of the Lab itself; behind `heads` stands an admin role. */
const HEADS = `group:examplelab:heads:${ORG}`;
const SALES = `group:examplelab:sales:${ORG}`;
const GROUPS = [HEADS, SALES];

let productRole: "user" | "product_admin" | null;
let platform: "ok" | "down";
let released: boolean | "down";

function answer(source: "me" | "person") {
  return {
    success: true,
    data: {
      userId: ANNA,
      organisationId: ORG,
      email: "anna@example.test",
      orgRole: "admin",
      ...(source === "person" ? { revokedAt: null, memberActive: true } : {}),
      collections: [
        { id: TEAM, name: "Sales", isOwner: true, role: "manager" },
      ],
      settings: { membersMayShareOrg: true, membersMayCreateCollections: true },
      product: {
        key: "examplelab",
        productRole,
        mayPublish: false,
        releaseStep: null,
        accessMode: "assigned",
        personalAllowed: true,
        governed: true,
      },
      grantedObjects: {},
      grantedLevels: {},
    },
  };
}

beforeEach(() => {
  productRole = "product_admin";
  platform = "ok";
  released = true;
  h.session = {
    userId: ANNA,
    email: "anna@example.test",
    name: "Anna",
    role: "admin",
    organisationId: ORG,
    organisationSlug: "acme",
  };
  h.suite = "ok";
  h.headers = new Headers();
  h.headersFail = false;
  h.groups = null;
  for (const [name, value] of Object.entries({
    NODE_ENV: "production",
    JWT_SECRET: "",
    ALLOW_LOCAL_JWT: "",
    NEXT_PUBLIC_PLATFORM_URL: "https://suite.test",
    PLATFORM_API_URL: PLATFORM,
    PLATFORM_API_KEY: "examplelab-service-key",
    ON_BEHALF_ISSUER: TEST_ISSUER,
    NEXT_PUBLIC_APP_URL: APP,
  })) {
    vi.stubEnv(name, value);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === JWKS_URL) return Response.json(keyDocument());
      if (url.startsWith("https://suite.test/api/labs/")) {
        return Response.json({
          allowed: true,
          reason: "enabled",
          lab: { key: "examplelab", name: "ExampleLab", enabled: true },
        });
      }
      if (url.startsWith(`${PLATFORM}/api/registry/released`)) {
        if (released === "down") return new Response("", { status: 502 });
        return Response.json({
          success: true,
          data: {
            organisationId: ORG,
            product: "examplelab",
            kind: "lab",
            released,
          },
        });
      }
      if (platform === "down") return new Response("", { status: 502 });
      if (url.startsWith(`${PLATFORM}/api/access/me`))
        return Response.json(answer("me"));
      if (url.includes("/api/access/orgs/"))
        return Response.json(answer("person"));
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  for (const level of ["log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
  __clearAccessCacheForTests();
  __clearGateCacheForTests();
  __resetOboDoorForTests();
  __resetReleaseGateForTests();
  __resetRateLimitForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const screen = (method: string, headers: Record<string, string> = {}) =>
  new Request(`${APP}/api/access/note/n1`, { method, headers });

describe("the Suite cookie", () => {
  it("is a present person with everything the platform says about him", async () => {
    const caller = await requireSessionCaller(screen("GET"));
    expect(caller).toMatchObject({
      callerKind: "human",
      humanPresent: true,
      personUserId: ANNA,
      organisationId: ORG,
      scopes: null,
    });
    expect(caller?.principals).toEqual(EVERYTHING_OF_ANNA);
  });

  it("next to an Authorization or X-User-Token header counts as a token: nobody is present", async () => {
    for (const name of ["Authorization", "X-User-Token", "X-Api-Key"]) {
      const caller = await requireSessionCaller(
        screen("GET", { [name]: "Bearer something" }),
      );
      expect(caller, name).toMatchObject({
        callerKind: "human",
        humanPresent: false,
      });
    }
  });

  it("carries nothing without access to the product: refused, not an empty caller", async () => {
    productRole = null;
    await expect(requireSessionCaller(screen("GET"))).rejects.toBeInstanceOf(
      AccessRefusedError,
    );
    expect(await requireAccessOrNull()).toBeNull();
  });

  it("answers 503 when the platform or the Suite is silent, never an empty caller", async () => {
    platform = "down";
    await expect(requireSessionCaller(screen("GET"))).rejects.toBeInstanceOf(
      AccessUnavailableError,
    );
    platform = "ok";
    h.suite = "unavailable";
    await expect(requireSessionCaller(screen("GET"))).rejects.toBeInstanceOf(
      AccessUnavailableError,
    );
  });

  it("answers 503 when the Lab's own groups cannot be read", async () => {
    h.groups = () => {
      throw new Error("table is gone");
    };
    await expect(requireSessionCaller(screen("GET"))).rejects.toBeInstanceOf(
      AccessUnavailableError,
    );
  });

  it("without a session is nobody", async () => {
    h.session = null;
    expect(await requireSessionCaller(screen("GET"))).toBeNull();
  });

  it("writes from the pages of this Lab only", async () => {
    const refused: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "cross-site", origin: APP },
      { origin: "https://evil.test" },
      {
        origin: "https://evil.test",
        host: "evil.test",
        "x-forwarded-host": "evil.test",
      },
      { origin: "null" },
      {},
    ];
    for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
      for (const headers of refused) {
        await expect(
          requireSessionCaller(screen(method, headers)),
          `${method} ${JSON.stringify(headers)}`,
        ).rejects.toMatchObject({
          code: "HUMAN_ONLY",
        });
      }
      expect(
        await requireSessionCaller(
          screen(method, { "sec-fetch-site": "same-origin" }),
        ),
      ).toMatchObject({ humanPresent: true });
      expect(
        await requireSessionCaller(screen(method, { origin: APP })),
      ).toMatchObject({ humanPresent: true });
    }
  });

  it("gives pages and actions the same caller, and nobody is present outside a request", async () => {
    expect((await requireAccessOrNull())?.caller).toMatchObject({
      humanPresent: true,
      principals: EVERYTHING_OF_ANNA,
    });
    h.headers = new Headers({ authorization: "Bearer x" });
    expect((await requireAccessOrNull())?.caller.humanPresent).toBe(false);
    h.headersFail = true;
    expect((await requireAccessOrNull())?.caller.humanPresent).toBe(false);
  });
});

describe("a forgotten or wrong mode", () => {
  it("throws instead of guessing", async () => {
    const person = {
      ...apiKeyAccessContext({ organisationId: ORG, createdByUserId: ANNA }),
      source: "api-key" as const,
    };
    await expect(personCaller(person, {} as never)).rejects.toMatchObject({
      code: "MODE_MISSING",
    });
    await expect(
      personCaller(person, { mode: "session" }),
    ).rejects.toMatchObject({ code: "MODE_MISMATCH" });
    await expect(
      personCaller(agentAccessContext(ORG, TEAM), { mode: "token" }),
    ).rejects.toBeInstanceOf(AccessUsageError);
  });
});

/* ----------------------------------------------------------------- machines */

const PLAIN = "examplelab_" + "a".repeat(43);

function storedKey(over: Record<string, unknown> = {}) {
  h.db.apiKey.findUnique.mockResolvedValue({
    id: KEY,
    name: "k",
    organisationId: ORG,
    keyHash: hashApiKey(PLAIN),
    createdByUserId: ANNA,
    kind: "USER",
    createdAt: new Date("2026-01-01"),
    revokedAt: null,
    frozenAt: null,
    lastUsedAt: new Date(),
    scopes: ["read"],
    ...over,
  });
}
const withKey = () =>
  requireApiKey(
    new NextRequest(`${APP}/api/v1/notes`, {
      ...OPEN,
      headers: { "x-api-key": PLAIN },
    }),
  );

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

describe("keys of this Lab", () => {
  it("a personal key is its person as a member, and nobody is present", async () => {
    h.groups = () => GROUPS;
    storedKey();
    const { access, caller } = await withKey();
    expect(caller).toMatchObject({
      callerKind: "human",
      humanPresent: false,
      personUserId: ANNA,
      keyId: KEY,
      scopes: ["read"],
    });
    expect(caller.principals).toEqual([SALES, ...WITHOUT_ADMIN]);
    // Also for a service that reads the role.
    expect(access).toBe(caller.context);
    expect(access).toMatchObject({
      userId: ANNA,
      productRole: "user",
      orgRole: "member",
    });
    // The remembered answer of the platform is untouched: at the screen she is the admin.
    expect((await requireSessionCaller(screen("GET")))?.principals).toEqual([
      HEADS,
      SALES,
      ...EVERYTHING_OF_ANNA,
    ]);
  });

  it("a company key carries itself and the company, never what its creator sees", async () => {
    storedKey({ kind: "WORKER" });
    const { caller } = await withKey();
    expect(caller).toMatchObject({
      callerKind: "key",
      humanPresent: false,
      personUserId: null,
      context: null,
      keyId: KEY,
    });
    expect(caller.principals).toEqual([`key:${KEY}`, `org:${ORG}`]);
  });

  it("a frozen key answers 401 key_frozen, a personal and a company one", async () => {
    for (const kind of ["USER", "WORKER"]) {
      storedKey({ kind, frozenAt: new Date() });
      expect(await refusal(withKey())).toMatchObject({
        status: 401,
        code: "key_frozen",
      });
    }
    expect(h.db.apiKey.update).not.toHaveBeenCalled();
  });

  it("a frozen key hears the same at both doors, and neither why nor of whom", async () => {
    storedKey({ frozenAt: new Date() });
    const { message } = await refusal(withKey());
    const mcp = await mcpRoute(
      new NextRequest(`${APP}/api/mcp`, {
        method: "POST",
        headers: { "x-api-key": PLAIN },
        body: "{}",
      }),
    );
    expect(mcp.status).toBe(401);
    expect(await mcp.json()).toMatchObject({ error: { message } });
    expect(message).toMatch(/^This key is frozen\./);
    expect(message).not.toMatch(/person|created it|left|return/i);
  });

  it("a revoked key stays an unknown key, also when it is frozen", async () => {
    storedKey({ frozenAt: new Date(), revokedAt: new Date() });
    expect(await refusal(withKey())).toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });

  it("answers 503 when the platform is silent", async () => {
    storedKey();
    platform = "down";
    expect(await refusal(withKey())).toMatchObject({
      status: 503,
      code: "KEY_CHECK_UNAVAILABLE",
    });
    platform = "ok";
    h.groups = () => Promise.reject(new Error("no table"));
    expect(await refusal(withKey())).toMatchObject({
      status: 503,
      code: "KEY_CHECK_UNAVAILABLE",
    });
  });
});

const RUN = { run: "run-1" };
const token = (claims: Partial<TestClaims>) =>
  signToken({ aud: "examplelab", org: ORG, scp: undefined, ...claims });
const withToken = (claims: Partial<TestClaims>): Promise<ApiKeyContext> =>
  requireApiKey(
    new NextRequest(`${APP}/api/v1/notes`, {
      ...OPEN,
      headers: { authorization: `Bearer ${token(claims)}` },
    }),
  );

const via = (
  kind: "agent" | "capability",
  id: string,
): Partial<TestClaims> => ({
  typ: "beyondles-obo-via+jwt",
  sub: ANNA,
  role: "admin",
  scp: ["examplelab:read"],
  extra: { via: { kind, id }, ...RUN },
});
const cap = (reach: string, owner?: string): Partial<TestClaims> => ({
  typ: "beyondles-obo-cap+jwt",
  scp: ["examplelab:read"],
  extra: { cap: CAP, reach, ...(owner ? { owner } : {}), ...RUN },
});

describe("tokens of the time before the lists", () => {
  it("a person of another product keeps his groups and roles", async () => {
    h.groups = () => GROUPS;
    const { access, caller } = await withToken({ cp: "leadlab", sub: ANNA });
    expect(caller).toMatchObject({
      callerKind: "human",
      humanPresent: false,
      personUserId: ANNA,
    });
    expect(caller.principals).toEqual([HEADS, SALES, ...EVERYTHING_OF_ANNA]);
    expect(access).toMatchObject({
      productRole: "product_admin",
      orgRole: "admin",
    });
  });

  it.each([
    ["a customer's program", "suite"],
    ["another Lab that passes the call on", "leadlab"],
  ])("a key of an admin is a member, sent by %s", async (_from, cp) => {
    h.groups = () => GROUPS;
    const { access, caller, scopes } = await withToken({
      typ: "beyondles-obo-key+jwt",
      cp,
      sub: ANNA,
      role: "admin",
      key: KEY,
      scp: ["examplelab:read"],
    });
    expect(caller).toMatchObject({
      callerKind: "human",
      humanPresent: false,
      personUserId: ANNA,
      keyId: KEY,
    });
    expect(caller.principals).toEqual([SALES, ...WITHOUT_ADMIN]);
    expect(access).toMatchObject({
      userId: ANNA,
      productRole: "user",
      orgRole: "member",
    });
    expect(scopes).toEqual(["read"]);
    // And one product further it is the same key again.
    expect(originOf(caller, ["brain:read"])).toEqual({
      keyId: KEY,
      scopes: ["brain:read"],
    });
  });

  it("a stored job of an outside program or of a Beyondles key wakes up as the member he was, never as the admin", async () => {
    const stored = (keyId: string | null) =>
      callerOfStored(ORG, {
        kind: "member",
        userId: ANNA,
        keyId,
        scopes: ["read"],
      });
    const caller = await stored(KEY);
    expect(caller).toMatchObject({
      callerKind: "human",
      humanPresent: false,
      personUserId: ANNA,
      keyId: KEY,
      scopes: ["read"],
      actsAsMember: true,
      context: { productRole: "user", orgRole: "member" },
    });
    expect(caller?.principals).toEqual(WITHOUT_ADMIN);
    // The next product gets the same key, so it is a member there as well.
    expect(originOf(caller!, ["brain:read"])).toEqual({
      keyId: KEY,
      scopes: ["brain:read"],
    });
    // Nobody named a key: still a member, and nothing is passed on in his full name.
    const nameless = await stored(null);
    expect(nameless?.principals).toEqual(WITHOUT_ADMIN);
    expect(() => originOf(nameless!, ["brain:read"])).toThrow(
      expect.objectContaining({ code: "NO_ORIGIN" }),
    );
    // "person" is the full person, which is why such a job may not be stored as one.
    const person = await callerOfStored(ORG, { kind: "person", userId: ANNA });
    expect(person?.principals).not.toEqual(WITHOUT_ADMIN);
  });

  it("from Beyondles HorAIzon the person comes without the admin groups and roles", async () => {
    const { access, caller } = await withToken({ sub: ANNA });
    expect(caller.principals).toEqual(WITHOUT_ADMIN);
    expect(access).toMatchObject({ productRole: "user", orgRole: "member" });
    // Nothing names a key here, and as "person" the next product would give the roles back.
    expect(() => originOf(caller, ["brain:read"])).toThrow(
      expect.objectContaining({ code: "NO_ORIGIN" }),
    );
  });

  it("a private agent carries its owner's principals without the admin groups, as a run", async () => {
    const { caller, access } = await withToken({
      agt: { id: "a", level: "private", owner: ANNA },
    });
    expect(caller).toMatchObject({
      callerKind: "run",
      reach: "agt:private",
      personUserId: null,
      capabilityOwnerUserId: ANNA,
    });
    expect(caller.principals).toEqual(WITHOUT_ADMIN);
    expect(access).toMatchObject({ userId: ANNA, productRole: "user" });
  });

  it("a collection agent carries its team and the company", async () => {
    const { caller } = await withToken({
      agt: { id: "a", level: "collection", col: TEAM },
    });
    expect(caller.principals).toEqual([
      `org:${ORG}`,
      `runs:${ORG}`,
      `team:${TEAM}`,
    ]);
  });

  it("an organisation agent carries the company", async () => {
    const { caller } = await withToken({
      agt: { id: "a", level: "organisation" },
    });
    expect(caller.principals).toEqual([`org:${ORG}`, `runs:${ORG}`]);
  });

  it("a job of a product is that product, and sees no company things", async () => {
    const { caller } = await withToken({ cp: "leadlab" });
    expect(caller.callerKind).toBe("service");
    expect(caller.principals).toEqual([`runs:${ORG}`, `svc:leadlab:${ORG}`]);
  });
});

describe("the new tokens", () => {
  it("a chat is the person without the admin roles, also for a service that reads the role", async () => {
    const key = await withToken(via("agent", "a-1"));
    expect(key.caller).toMatchObject({
      callerKind: "via",
      humanPresent: false,
      personUserId: ANNA,
    });
    expect(key.caller.principals).toEqual(WITHOUT_ADMIN);
    expect(key.access).toMatchObject({
      userId: ANNA,
      productRole: "user",
      orgRole: "member",
    });
    expect(key.scopes).toEqual(["read"]);
    // An agent, for every rule that asks for a human.
    expect(machineActor(key)).toMatchObject({
      agentLevel: "private",
      personUserId: ANNA,
    });
  });

  it("a run a person started carries the capability only while every consent covers him", async () => {
    expect(
      (await withToken(via("capability", CAP))).caller.principals,
    ).toContain(`cap:${CAP}`);
    // A consent that does not cover the starter: the row of `coveredCapability`.
    h.db.$transaction.mockImplementation(async (work) =>
      work({
        $queryRawUnsafe: vi.fn(async (text: string) =>
          /FROM access_consents/.test(text)
            ? [{ object_type: "note", object_id: "n-of-somebody" }]
            : [],
        ),
      }),
    );
    expect((await withToken(via("capability", CAP))).caller.principals).toEqual(
      WITHOUT_ADMIN,
    );
    h.db.$transaction.mockRejectedValue(new Error("database is gone"));
    expect(await refusal(withToken(via("capability", CAP)))).toMatchObject({
      status: 503,
      code: "token_check_unavailable",
    });
  });

  it("a run without a human carries the capability and what its reach adds", async () => {
    const person = await withToken(cap(`person:${ANNA}`, ANNA));
    expect(person.caller.principals).toEqual(
      [`cap:${CAP}`, ...WITHOUT_ADMIN, `runs:${ORG}`].sort(),
    );
    expect(person.access.userId).toBe(ANNA);

    const team = await withToken(cap(`team:${TEAM}`, ANNA));
    expect(team.caller.principals).toEqual([
      `cap:${CAP}`,
      `org:${ORG}`,
      `runs:${ORG}`,
      `team:${TEAM}`,
    ]);
    expect(team.access).toMatchObject({
      userId: "",
      collections: [{ id: TEAM }],
    });

    const company = await withToken(cap("org"));
    expect(company.caller.principals).toEqual([
      `cap:${CAP}`,
      `org:${ORG}`,
      `runs:${ORG}`,
    ]);
    expect(company.caller.personUserId).toBeNull();
    expect(company.access.collections).toEqual([]);
  });

  it("a run whose owner lost the product keeps what names it, and is let into nothing", async () => {
    productRole = null;
    const run = await withToken(cap("org", ANNA));
    expect(run.caller.principals).toEqual([`cap:${CAP}`]);
    expect(hasProductAccess(run.access)).toBe(false);
  });

  it("a thing carries its own name only: no company things", async () => {
    const thing = await withToken({
      typ: "beyondles-obo-thing+jwt",
      cp: "leadlab",
      scp: ["examplelab:read"],
      extra: { thing: "leadlab/lead/l1" },
    });
    expect(thing.caller.principals).toEqual(["thing:leadlab/lead/l1"]);
    expect(hasProductAccess(thing.access)).toBe(false);
  });

  it("a continued company key is a company key", async () => {
    const key = await withToken({
      typ: "beyondles-obo-orgkey+jwt",
      key: KEY,
      scp: ["examplelab:read"],
    });
    expect(key.caller).toMatchObject({ callerKind: "key", personUserId: null });
    expect(key.caller.principals).toEqual([`key:${KEY}`, `org:${ORG}`]);
    expect(key.keyId).toBe(`bk:${KEY}`);
    expect(key.scopes).toEqual(["read"]);
  });

  it("an organisation without the product gives a run nothing, and an unanswered question is a 503", async () => {
    released = false;
    const run = await withToken(cap("org"));
    expect(run.caller.principals).toEqual([]);
    expect(hasProductAccess(run.access)).toBe(false);
    __resetReleaseGateForTests();
    released = "down";
    expect(await refusal(withToken(cap("org")))).toMatchObject({
      status: 503,
      code: "token_check_unavailable",
    });
  });

  it("a person without the product is refused, and a silent platform is a 503", async () => {
    productRole = null;
    expect(await refusal(withToken(via("agent", "a-1")))).toMatchObject({
      status: 403,
      code: "no_product_access",
    });
    __clearAccessCacheForTests();
    platform = "down";
    expect(await refusal(withToken(via("agent", "a-1")))).toMatchObject({
      status: 503,
      code: "token_check_unavailable",
    });
  });

  it("never gets the fallback scopes of an old token", async () => {
    const old = await withToken({ sub: ANNA });
    expect(old.scopes).toContain("write");
    expect((await withToken(via("agent", "a-1"))).scopes).toEqual(["read"]);
    // Another type of token without scopes is no token at all.
    expect(
      await refusal(withToken({ ...via("agent", "a-1"), scp: undefined })),
    ).toMatchObject({ status: 401 });
  });
});

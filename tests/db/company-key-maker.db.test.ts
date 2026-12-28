import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { APP, KEYS, accessWorld, setWorldEnv } from "./access-world";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * A company key goes with the person who made it (Dev #453, contract 18.1,
 * ruling 24z.22 b): made through the real action, called at the real doors,
 * stopped by the real departure and the real deletion. Only the Suite and the
 * platform are played, at the network.
 */
const h = vi.hoisted(() => ({
  token: null as string | null,
  /** What the action leaves for the page: the new key, shown once. */
  shown: null as string | null,
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      /token/.test(name) && h.token !== null
        ? { name, value: h.token }
        : undefined,
    set: (_name: string, value: string) => {
      h.shown = value;
    },
    delete: () => undefined,
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  unstable_rethrow: () => undefined,
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { createApiKeySecret } = await import("@/lib/api-keys");
const { __clearIntrospectionCacheForTests } = await import("@/lib/auth");
const { LAB_KEY } = await import("@/lib/lab");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { __clearGateCacheForTests } = await import("@/lib/platform-access");
const { __resetRateLimitForTests } = await import("@/lib/rate-limit");
const { createApiKeyAction } = await import("@/server/actions/api-keys");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const mcp = await import("@/app/api/mcp/route");
const notes = await import("@/app/api/v1/notes/route");
const offboarding =
  await import("@/app/api/platform/offboarding/[...path]/route");

const WITHOUT_MAKER = "company_keys_without_maker";

describe.skipIf(!url)("a company key and the person who made it", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let other: SeededOrg;
  /** A plain member of the organisation who administers this Lab. */
  let member: string;
  let admin: string;
  /** The admin who stays and handles every departure. */
  let colleague: string;
  const world = accessWorld(() => org.id);

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    org = await seedOrg(client);
    other = await seedOrg(client);
    member = randomUUID();
    admin = randomUUID();
    colleague = randomUUID();
    world.people = new Map([
      [member, {}],
      [admin, { admin: true }],
      [colleague, { admin: true }],
    ]);
    world.also = () => undefined;
    h.token = null;
    h.shown = null;
    // The tool door calls this Lab's own address: the real route answers there.
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) =>
      String(input).startsWith("http://127.0.0.1:")
        ? notes.GET(new Request(String(input), init))
        : world.fetch(input, init),
    );
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    __clearAccessCacheForTests();
    __clearGateCacheForTests();
    __clearIntrospectionCacheForTests();
    __resetRateLimitForTests();
    forgetMaintenance();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await dropOrg(client, org);
    await dropOrg(client, other);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  /** The platform says: a member of the organisation, an admin of this Lab. */
  const memberAdministersTheLab = () => {
    world.also = (path) =>
      path.startsWith("/api/access/me")
        ? {
            userId: member,
            organisationId: org.id,
            email: null,
            orgRole: "member",
            collections: [],
            settings: {
              membersMayShareOrg: true,
              membersMayCreateCollections: true,
            },
            product: {
              key: LAB_KEY,
              productRole: "product_admin",
              mayPublish: false,
              releaseStep: null,
              accessMode: "assigned",
              personalAllowed: true,
              governed: true,
            },
            grantedObjects: {},
            grantedLevels: {},
          }
        : undefined;
  };
  /** Through the form of the settings page, signed in as this person. */
  const makes = async (userId: string): Promise<string> => {
    h.token = world.tokenOf(userId);
    const form = new FormData();
    form.set("name", "Nightly");
    await expect(createApiKeyAction(form)).rejects.toThrow(
      /^REDIRECT \/settings$/,
    );
    h.token = null;
    expect(h.shown).toBeTruthy();
    return h.shown as string;
  };
  /** A row as it stands from before, or made by somebody without a screen. */
  const stored = async (row: {
    organisationId?: string;
    createdByUserId?: string | null;
    name?: string;
    kind?: "WORKER" | "USER";
    revokedAt?: Date;
  }) => {
    const { plaintext, hash } = createApiKeySecret();
    const { id } = await db.apiKey.create({
      data: {
        organisationId: org.id,
        name: "Old job",
        kind: "WORKER",
        scopes: ["read"],
        ...row,
        keyHash: hash,
      },
      select: { id: true },
    });
    return { id, plaintext, hash };
  };
  const rest = async (key: string) => {
    const response = await notes.GET(
      new Request(`${APP}/api/v1/notes`, { headers: { "x-api-key": key } }),
    );
    const body = (await response.json()) as { error?: { code: string } };
    return { status: response.status, code: body.error?.code };
  };
  const tool = async (key: string) => {
    const response = await mcp.POST(
      new NextRequest(`${APP}/api/mcp`, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: `${LAB_KEY}_list_notes`, arguments: {} },
        }),
      }),
    );
    return { status: response.status, text: await response.text() };
  };
  const works = async (key: string) => {
    expect(await rest(key)).toEqual({ status: 200, code: undefined });
    const answer = await tool(key);
    expect(answer.status).toBe(200);
    expect(answer.text).not.toContain('"isError":true');
  };

  const step = async (path: string, body: object) => {
    const response = await offboarding.POST(
      new Request(`${APP}/api/platform/offboarding/${path}`, {
        method: "POST",
        headers: { "x-api-key": KEYS.reassign },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ path: [path] }) },
    );
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: { stops?: { kind: string; count: number }[] };
    };
    return data;
  };
  /** The platform reports a departure and says whether it was an ordinary member. */
  const leaves = async (userId: string, ordinaryMember: boolean) => {
    const ids = { caseId: randomUUID(), organisationId: org.id, userId };
    world.people.set(userId, { ...world.people.get(userId), gone: true });
    const inventory = await step("inventory", {
      ...ids,
      adminUserId: colleague,
      ordinaryMember,
    });
    return { ids, stops: inventory.stops };
  };
  const erase = async (userId: string) => {
    const answer = await deletePerson(org.id, userId, colleague, randomUUID());
    expect(answer.failures).toEqual([]);
    return answer.items.filter(
      ({ target, detail }) =>
        target === "api_keys.createdByUserId" && /WORKER/.test(detail ?? ""),
    );
  };

  it("made by a member who administers the Lab: it stops with him at both doors, and works again after his return", async () => {
    memberAdministersTheLab();
    const key = await makes(member);
    expect(
      await db.apiKey.findFirst({ where: { organisationId: org.id } }),
    ).toMatchObject({ kind: "WORKER", createdByUserId: member });
    await works(key);

    const { ids, stops } = await leaves(member, true);
    expect(stops).toEqual([]);
    expect(await rest(key)).toEqual({ status: 401, code: "key_frozen" });
    const refused = await tool(key);
    expect(refused.status).toBe(401);
    expect(refused.text).toContain("This key is frozen");
    // Neither whose key it was nor why.
    expect(refused.text).not.toContain(member);

    await step("reinstate", ids);
    await works(key);
  });

  it("made by an admin of the organisation: it goes on when he leaves", async () => {
    const key = await makes(admin);
    await leaves(admin, false);
    await works(key);
  });

  it("the person is deleted: his active keys are revoked, and no row names him", async () => {
    memberAdministersTheLab();
    const key = await makes(member);
    const loud = await stored({ createdByUserId: member.toUpperCase() });
    const past = new Date("2026-01-01T00:00:00.000Z");
    const before = await stored({ createdByUserId: member, revokedAt: past });
    const ofAdmin = await stored({ createdByUserId: admin });
    const elsewhere = await stored({
      organisationId: other.id,
      createdByUserId: member,
    });

    expect(await erase(member)).toMatchObject([
      {
        outcome: "success",
        itemCount: 3,
        detail: expect.stringContaining("revoked now: 2"),
      },
    ]);
    for (const one of [key, loud.plaintext])
      expect(await rest(one)).toEqual({ status: 401, code: "unauthorized" });
    expect((await tool(key)).status).toBe(401);
    expect(
      await db.apiKey.count({
        where: {
          organisationId: org.id,
          createdByUserId: { equals: member, mode: "insensitive" },
        },
      }),
    ).toBe(0);

    // One that was revoked long ago keeps its day; the time is UTC, as Prisma writes it.
    const dayOf = async (id: string) =>
      (await db.apiKey.findUniqueOrThrow({ where: { id } })).revokedAt;
    expect(await dayOf(before.id)).toEqual(past);
    const revoked = (await dayOf(loud.id))!.getTime();
    expect(Math.abs(Date.now() - revoked)).toBeLessThan(5 * 60_000);

    await works(ofAdmin.plaintext);
    expect(await dayOf(elsewhere.id)).toBeNull();

    // A second run finds nothing to do. Then the door answers as for a person it never
    // saw (docs/FRAME.md 6b): every line is there, skipped, with 0, both lines of the keys too.
    const again = await deletePerson(org.id, member, colleague, randomUUID());
    expect(again).toMatchObject({ ok: true, failures: [] });
    expect(
      again.items.filter(
        ({ outcome, itemCount }) => outcome !== "skipped" || itemCount !== 0,
      ),
    ).toEqual([]);
    expect(
      again.items
        .filter(({ target }) => target === "api_keys.createdByUserId")
        .map(({ action }) => action)
        .sort(),
    ).toEqual(["anonymise_rows", "delete_rows"]);
    // And it touched no key: the days stand, the others go on.
    expect(await dayOf(before.id)).toEqual(past);
    expect((await dayOf(loud.id))!.getTime()).toBe(revoked);
    expect(await dayOf(elsewhere.id)).toBeNull();
    await works(ofAdmin.plaintext);
  });

  it("frozen by the departure and then deleted: revoked too, so nothing can open it again", async () => {
    const key = await stored({ createdByUserId: member });
    await leaves(member, true);
    expect((await rest(key.plaintext)).code).toBe("key_frozen");
    expect(await erase(member)).toMatchObject([
      { itemCount: 1, detail: expect.stringContaining("revoked now: 1") },
    ]);
    expect(await rest(key.plaintext)).toEqual({
      status: 401,
      code: "unauthorized",
    });
  });

  it("a key from before the maker was stored: counted, named in the log by id and name, and it still works", async () => {
    const old = await stored({});
    // None of these counts: with a maker, revoked, of a person, of another organisation.
    await stored({ createdByUserId: admin });
    await stored({ revokedAt: new Date() });
    await stored({ kind: "USER" });
    await stored({ organisationId: other.id });

    const { stops } = await leaves(member, true);
    expect(stops).toEqual([{ kind: WITHOUT_MAKER, count: 1 }]);
    const lines = vi
      .mocked(console.warn)
      .mock.calls.filter(([line]) =>
        String(line).includes("ACCESS_KEYS_WITHOUT_MAKER"),
      );
    expect(lines.map(([, detail]) => detail)).toEqual([
      { keys: [{ id: old.id, name: "Old job" }] },
    ]);
    for (const secret of [old.plaintext, old.hash])
      expect(JSON.stringify(lines)).not.toContain(secret);
    await works(old.plaintext);
  });

  it("the call log names no person for a company key", async () => {
    const key = await stored({ createdByUserId: member });
    expect((await tool(key.plaintext)).status).toBe(200);
    const lines = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.startsWith("[tool-door]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`org=${org.id} sub=- `);
    expect(lines[0]).not.toContain(member);
  });
});

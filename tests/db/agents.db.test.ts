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

vi.mock("server-only", () => ({}));

import {
  JWKS_URL,
  PLATFORM,
  TEST_ISSUER,
  keyDocument,
  signToken,
  type TestClaims,
} from "../support/on-behalf";
import { testDatabaseUrl } from "./database-url";
import { seedThing } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Agents, chats and runs at the REST door, with real signed tokens and real
 * rows: what each of them reads, and whose a note is that it creates. None of
 * them gets the admin roles of the person behind it, and none of them can put
 * a note anywhere by naming a container.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const { __resetReleaseGateForTests } =
  await import("@/lib/tool-door/release-gate");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { __resetRateLimitForTests } = await import("@/lib/rate-limit");
const { GET: list, POST: create } = await import("@/app/api/v1/notes/route");
const { DELETE: remove } = await import("@/app/api/v1/notes/[noteId]/route");

const RUN = { run: "run-1" };

describe.skipIf(!url)("agents and runs on the access lists", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, team, cap] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  let org: SeededOrg;
  let ids: Record<
    "ofAnna" | "ofTeam" | "ofCompany" | "ofCap" | "ofBen",
    string
  >;
  let restoreAudit: () => void;
  let circle: () => Response;

  const request = (
    claims: Partial<TestClaims>,
    method = "GET",
    body?: unknown,
    path = "/api/v1/notes",
  ) =>
    new NextRequest(`http://lab.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${signToken({ aud: "examplelab", org: org.id, scp: undefined, ...claims })}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const reads = async (claims: Partial<TestClaims>): Promise<string[]> => {
    const res = await list(request(claims));
    const { data } = (await res.json()) as { data: { id: string }[] };
    return Object.entries(ids)
      .filter(([, id]) => data.some((note) => note.id === id))
      .map(([name]) => name);
  };
  const creates = async (claims: Partial<TestClaims>) => {
    const res = await create(
      request(claims, "POST", { title: "Made by an agent" }),
    );
    expect([
      res.status,
      res.status === 201 ? "" : await res.clone().text(),
    ]).toEqual([201, ""]);
    const { data } = (await res.json()) as {
      data: { id: string; visibility: string; collectionId: string | null };
    };
    const { ownerUserId, managedBy, accessKeys } =
      await db.note.findUniqueOrThrow({ where: { id: data.id } });
    return {
      visibility: data.visibility,
      collectionId: data.collectionId,
      ownerUserId,
      managedBy,
      accessKeys,
    };
  };

  const agent = (level: "private" | "collection" | "organisation") =>
    ({
      agt: {
        id: "a",
        level,
        ...(level === "private" ? { owner: anna } : {}),
        ...(level === "collection" ? { col: team } : {}),
      },
    }) as Partial<TestClaims>;
  const run = (reach: string, owner?: string): Partial<TestClaims> => ({
    typ: "beyondles-obo-cap+jwt",
    scp: ["examplelab:read", "examplelab:write"],
    extra: { cap, reach, ...(owner ? { owner } : {}), ...RUN },
  });
  const chat: Partial<TestClaims> = {
    typ: "beyondles-obo-via+jwt",
    role: "admin",
    scp: ["examplelab:read", "examplelab:write", "examplelab:notes:delete"],
    extra: { via: { kind: "agent", id: "a-1" }, ...RUN },
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    const add = (seed: Parameters<typeof seedThing>[2]) =>
      seedThing(client, org, seed);
    ids = {
      ofAnna: await add({ ownerUserId: anna }),
      ofTeam: await add({
        ownerUserId: ben,
        entries: [[`team:${team}`, "see"]],
      }),
      ofCompany: await add({
        managedBy: org.place,
        entries: [[`org:${org.id}`, "see"]],
      }),
      ofCap: await add({ ownerUserId: ben, entries: [[`cap:${cap}`, "see"]] }),
      ofBen: await add({ ownerUserId: ben }),
    };
  });
  beforeEach(() => {
    vi.stubEnv("PLATFORM_API_URL", PLATFORM);
    vi.stubEnv("PLATFORM_API_KEY", "examplelab-service-key");
    vi.stubEnv("ON_BEHALF_ISSUER", TEST_ISSUER);
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
    vi.stubEnv("BRAIN_API_URL", "");
    vi.stubEnv("ON_BEHALF_RATE_LIMIT_PER_MINUTE", "0");
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    circle = () => Response.json({ success: false }, { status: 503 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const address = String(input);
        if (address === JWKS_URL) return Response.json(keyDocument());
        const person =
          /\/api\/access\/orgs\/[^/]+\/users\/([^/]+)\/context/.exec(address);
        if (person) {
          return Response.json({
            success: true,
            data: {
              userId: person[1],
              organisationId: org.id,
              email: null,
              orgRole: "admin",
              revokedAt: null,
              memberActive: true,
              collections: [{ id: team, name: "Sales", isOwner: false }],
              settings: {
                membersMayShareOrg: true,
                membersMayCreateCollections: true,
              },
              product: {
                key: "examplelab",
                productRole: "product_admin",
                governed: true,
                accessMode: "assigned",
                personalAllowed: true,
              },
              grantedLevels: {},
            },
          });
        }
        if (address.startsWith(`${PLATFORM}/api/registry/released`)) {
          return Response.json({
            success: true,
            data: {
              organisationId: org.id,
              product: "examplelab",
              kind: "lab",
              organisationStatus: "active",
              released: true,
            },
          });
        }
        return circle();
      }),
    );
    restoreAudit = __setAuditWriterForTests(async () => true);
  });
  afterEach(() => {
    restoreAudit();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetOboDoorForTests();
    __resetReleaseGateForTests();
    __clearAccessCacheForTests();
    __resetRateLimitForTests();
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  it("each of them reads what its token carries, and nothing more", async () => {
    expect(await reads({ sub: anna })).toEqual([
      "ofAnna",
      "ofTeam",
      "ofCompany",
    ]);
    expect(await reads(agent("private"))).toEqual([
      "ofAnna",
      "ofTeam",
      "ofCompany",
    ]);
    expect(await reads(agent("collection"))).toEqual(["ofTeam", "ofCompany"]);
    expect(await reads(agent("organisation"))).toEqual(["ofCompany"]);
    expect(await reads({ ...chat, sub: anna })).toEqual([
      "ofAnna",
      "ofTeam",
      "ofCompany",
    ]);
    expect(await reads(run(`team:${team}`, anna))).toEqual([
      "ofTeam",
      "ofCompany",
      "ofCap",
    ]);
    expect(await reads(run("org"))).toEqual(["ofCompany", "ofCap"]);
    // A job of another product is no colleague.
    expect(await reads({ cp: "leadlab" })).toEqual([]);
  });

  it("a person's token and a private agent create for their person alone", async () => {
    const mine = {
      visibility: "PRIVATE",
      collectionId: null,
      ownerUserId: anna,
      managedBy: null,
      accessKeys: [`user:${anna}=own`],
    };
    expect(await creates({ sub: anna })).toEqual(mine);
    expect(await creates(agent("private"))).toEqual(mine);
    expect(await creates({ ...chat, sub: anna })).toEqual(mine);
  });

  it("a team agent creates for its team, an organisation agent for the organisation", async () => {
    const forTeam = await creates(agent("collection"));
    expect(forTeam).toMatchObject({
      visibility: "COLLECTION",
      collectionId: team,
      ownerUserId: null,
    });
    expect(forTeam.accessKeys).toContain(`team:${team}=change`);
    const forAll = await creates(agent("organisation"));
    expect(forAll).toMatchObject({
      visibility: "ORGANISATION",
      ownerUserId: null,
      managedBy: org.place,
    });
  });

  it("a run for the whole company asks for its circle; without an answer the note stays narrow", async () => {
    const narrow = await creates(run("org", anna));
    expect(narrow.visibility).toBe("PRIVATE");
    expect(narrow.accessKeys).toContain(`cap:${cap}=change`);
    expect(narrow.accessKeys.join()).not.toContain("org:");
    expect(vi.mocked(console.warn).mock.calls.join()).toContain(
      "circle=unavailable",
    );
  });

  it("none of them can name another circle", async () => {
    for (const claims of [
      { sub: anna },
      agent("collection"),
      run(`team:${team}`, anna),
    ]) {
      const res = await create(
        request(claims, "POST", { title: "x", visibility: "organisation" }),
      );
      expect(res.status).toBe(400);
    }
    expect(
      await db.note.count({ where: { organisationId: org.id, title: "x" } }),
    ).toBe(0);
  });

  it("a job of another product creates nothing for nobody", async () => {
    const res = await create(
      request({ cp: "leadlab" }, "POST", { title: "x" }),
    );
    expect(res.status).toBe(403);
  });

  it("the owner's own chat moves a note to the trash, but its 30 days do not start", async () => {
    const id = await seedThing(client, org, { ownerUserId: anna });
    const res = await remove(
      request(
        { ...chat, sub: anna },
        "DELETE",
        undefined,
        `/api/v1/notes/${id}`,
      ),
      { params: Promise.resolve({ noteId: id }) },
    );
    expect(res.status).toBe(200);
    expect(await db.note.findUniqueOrThrow({ where: { id } })).toMatchObject({
      deletedBy: anna,
      purgeAfter: null,
    });
  });
});

import { randomUUID } from "node:crypto";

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

import { PLATFORM, signToken, type TestClaims } from "../support/on-behalf";
import { APP, KEYS, accessWorld, setWorldEnv } from "./access-world";
import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedEntry, seedOrg, type SeededOrg } from "./seed";

/**
 * The access routes of this Lab as a browser and as other services reach them
 * (HOST-CONTRACT 9.9): the real route files, sessions, tokens and rows. Only
 * the Suite and the platform are played, at the network.
 */
const h = vi.hoisted(() => {
  const state = {
    token: null as string | null,
    forgotten: [] as string[],
    /** The clock of this process runs ahead by so much. The limiter keeps the clock it finds at the import. */
    ahead: 0,
  };
  const now = Date.now;
  Date.now = () => now() + state.ahead;
  return state;
});
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      /token/.test(name) && h.token !== null
        ? { name, value: h.token }
        : undefined,
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/platform/memory", async (original) => ({
  ...(await original<typeof import("@/lib/platform/memory")>()),
  brainConfigState: () => ({ state: "ok" }),
  brain: () => ({
    forget: async (_who: unknown, { sourceRef }: { sourceRef: string }) => {
      h.forgotten.push(sourceRef);
      return { deleted: 1 };
    },
  }),
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { forgetMaintenance, openWrites, closeWrites } =
  await import("@/lib/access/maintenance");
const { setAccessLoop } = await import("@/lib/access/loop");
const { deliverAccessEvents, startAccessOutboxLoop } =
  await import("@/lib/platform-client/core/access-list");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { __clearGateCacheForTests } = await import("@/lib/platform-access");
const { __clearIntrospectionCacheForTests } = await import("@/lib/auth");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const { accessOutboxInput, startAccessOutbox } =
  await import("@/server/access/outbox");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const access = await import("@/app/api/access/[...path]/route");
const service = await import("@/app/api/platform/access/[...path]/route");
const offboarding =
  await import("@/app/api/platform/offboarding/[...path]/route");

type Method = "GET" | "POST" | "PUT" | "DELETE";
interface Answer {
  status: number;
  text: string;
  code: string | undefined;
  data: Record<string, unknown>;
}

describe.skipIf(!url)("the access routes", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, cem, admin, outsider] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  let org: SeededOrg;
  let other: SeededOrg;
  const world = accessWorld(() => org.id);

  const read = async (response: Response): Promise<Answer> => {
    const text = await response.text();
    expect(text).not.toMatch(/access_?keys/i);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = JSON.parse(text) as {
      data?: Record<string, unknown>;
      error?: { code: string };
    };
    return {
      status: response.status,
      text,
      code: body.error?.code,
      data: body.data ?? {},
    };
  };
  const send =
    (
      file: Record<
        Method,
        (
          request: Request,
          context: { params: Promise<{ path: string[] }> },
        ) => Promise<Response>
      >,
      base: string,
    ) =>
    async (
      method: Method,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const request = new Request(`${APP}${base}/${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return read(
        await file[method](request, {
          params: Promise.resolve({ path: path.split("?")[0]!.split("/") }),
        }),
      );
    };
  const raw = send(access, "/api/access");
  /** A page of this Lab in the browser of a person. */
  const as =
    (userId: string | null) =>
    (
      method: Method,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      h.token = userId === null ? null : world.tokenOf(userId);
      return raw(method, path, body, {
        "sec-fetch-site": "same-origin",
        ...headers,
      });
    };
  const serve = send(service, "/api/platform/access");
  const step = send(offboarding, "/api/platform/offboarding");
  const bearer = (claims: Partial<TestClaims>) => ({
    authorization: `Bearer ${signToken({ aud: "examplelab", org: org.id, ...claims })}`,
  });
  const version = async (id: string) =>
    (await db.note.findUniqueOrThrow({ where: { id } })).accessVersion;
  const levelsOf = async (id: string) =>
    Object.fromEntries(
      (await db.accessEntry.findMany({ where: { objectId: id } })).map(
        (entry) => [entry.principal, entry.level],
      ),
    );
  const note = (seed: Parameters<typeof seedThing>[2] = {}) =>
    seedThing(client, org, { ownerUserId: anna, ...seed });
  const eventsOf = (id: string) =>
    db.accessEvent.findMany({
      where: { objectId: id },
      orderBy: { createdAt: "asc" },
    });

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(() => {
    world.people = new Map([
      [anna, {}],
      [ben, {}],
      [cem, {}],
      [admin, { admin: true }],
      [outsider, { noProduct: true }],
    ]);
    Object.assign(world, {
      platform: "ok",
      gate: true,
      sent: [],
      events: [],
      messages: [],
      also: () => undefined,
    });
    h.forgotten = [];
    h.ahead = 0;
    vi.stubGlobal("fetch", world.fetch);
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    __clearAccessCacheForTests();
    __clearGateCacheForTests();
    __clearIntrospectionCacheForTests();
    __resetOboDoorForTests();
    forgetMaintenance();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setAccessLoop(undefined);
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  describe("who may write", () => {
    it("nobody but a person at a page of this Lab: a bearer, a key next to the cookie, another site", async () => {
      const id = await note();
      const patch = {
        expectedVersion: 1,
        set: [{ principal: `user:${cem}`, level: "see" }],
      };
      h.token = null;
      const token = { authorization: `Bearer ${world.tokenOf(anna)}` };
      expect(await raw("PUT", `note/${id}`, patch, token)).toMatchObject({
        status: 403,
        code: "HUMAN_ONLY",
      });
      for (const header of [
        token,
        { "x-api-key": "examplelab_key" },
        { "x-user-token": "t" },
      ] as Record<string, string>[]) {
        expect(
          await as(anna)("PUT", `note/${id}`, patch, header),
        ).toMatchObject({ status: 403, code: "HUMAN_ONLY" });
      }
      expect(
        await as(anna)("PUT", `note/${id}`, patch, {
          "sec-fetch-site": "cross-site",
        }),
      ).toMatchObject({ status: 403, code: "HUMAN_ONLY" });
      expect(await eventsOf(id)).toEqual([]);
    });

    it("purging and emptying go the same way: never a key, a chat or a run", async () => {
      const id = await note({
        deletedAt: new Date(),
        deletedBy: anna,
        purgeAfter: new Date(Date.now() + 86_400_000),
      });
      h.token = null;
      const run = bearer({
        typ: "beyondles-obo-cap+jwt",
        scp: ["examplelab:write"],
        extra: {
          cap: randomUUID(),
          reach: `person:${anna}`,
          owner: anna,
          run: "r",
        },
      });
      const chat = bearer({
        typ: "beyondles-obo-via+jwt",
        sub: anna,
        role: "member",
        scp: ["examplelab:write"],
        extra: { via: { kind: "agent", id: "a" }, run: "r" },
      });
      for (const header of [
        run,
        chat,
        { "x-api-key": "examplelab_key" },
      ] as Record<string, string>[]) {
        expect(
          await raw(
            "POST",
            `trash/note/${id}/purge`,
            { confirm: true },
            header,
          ),
        ).toMatchObject({ status: 403, code: "HUMAN_ONLY" });
      }
      expect(await db.note.count({ where: { id } })).toBe(1);
    });

    it("answers 401 without a session, 403 without this Lab, 503 when nobody can tell", async () => {
      const id = await note();
      expect(await as(null)("GET", `note/${id}`)).toMatchObject({
        status: 401,
        code: "UNAUTHENTICATED",
      });
      expect(await as(outsider)("GET", `note/${id}`)).toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });
      __clearAccessCacheForTests();
      world.platform = "down";
      expect(await as(anna)("GET", `note/${id}`)).toMatchObject({
        status: 503,
        code: "ACCESS_UNAVAILABLE",
      });
    });
  });

  it("an unknown id, a thing of another organisation and one without a level answer the same bytes", async () => {
    const foreign = await seedThing(client, other, {
      ownerUserId: anna,
      title: "Secret title",
    });
    const hidden = await note({ ownerUserId: ben, title: "Secret title" });
    const answers = [];
    for (const id of [randomUUID(), foreign, hidden]) {
      answers.push(await as(anna)("GET", `note/${id}`));
      answers.push(
        await as(anna)("PUT", `note/${id}`, {
          expectedVersion: 1,
          set: [{ principal: `user:${cem}`, level: "see" }],
        }),
      );
    }
    expect(
      new Set(answers.map(({ status, text }) => `${status} ${text}`)).size,
    ).toBe(1);
    expect(answers[0]).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(answers[0]!.text).not.toMatch(/Secret/);
  });

  it("one save: the list, the event, the deliverer, the message with its link, and The Brain forgets", async () => {
    const id = await note();
    const loop = startAccessOutboxLoop({
      ...accessOutboxInput(),
      everyMs: 3_600_000,
    });
    setAccessLoop(loop);
    try {
      const saved = await as(anna)("PUT", `note/${id}`, {
        expectedVersion: 1,
        set: [{ principal: `user:${ben}`, level: "see" }],
      });
      expect([saved.status, saved.code]).toEqual([200, undefined]);
      expect(await levelsOf(id)).toEqual({ [`user:${ben}`]: "see" });
      expect(h.forgotten).toEqual([`note:${id}`]);
      await vi.waitFor(
        async () =>
          expect(
            (await eventsOf(id)).every((event) => event.deliveredAt !== null),
          ).toBe(true),
        5_000,
      );
    } finally {
      loop.stop();
    }
    const [event] = await eventsOf(id);
    expect(world.events.filter((one) => one === event!.id)).toHaveLength(1);
    const messages = world.messages.filter(({ link }) => link?.includes(id));
    expect(messages).toMatchObject([
      { userId: ben, type: "examplelab.access.shared" },
    ]);
    expect(messages[0]!.link).toMatch(new RegExp(`^${APP}/notes/${id}\\?al=`));
  });

  it("a transfer and an accepted request also make The Brain forget", async () => {
    const id = await note({ entries: [[`user:${ben}`, "change"]] });
    const moved = await as(anna)("PUT", `note/${id}`, {
      expectedVersion: await version(id),
      transferTo: `user:${ben}`,
    });
    expect([moved.status, moved.code]).toEqual([200, undefined]);
    expect(
      (await db.note.findUniqueOrThrow({ where: { id } })).ownerUserId,
    ).toBe(ben);
    expect(h.forgotten).toEqual([`note:${id}`]);

    h.forgotten = [];
    const request = randomUUID();
    world.also = (path) => {
      if (path.endsWith(`/requests/${request}/claim`))
        return {
          claimId: "c",
          request: { type: "note", objectId: id, userId: cem, level: "see" },
        };
      return path.includes(`/requests/${request}/`)
        ? { status: "approved" }
        : undefined;
    };
    const decided = await as(ben)(
      "POST",
      `note/${id}/requests/${request}/decision`,
      { approve: true, level: "see" },
    );
    expect([decided.status, decided.code]).toEqual([200, undefined]);
    expect((await levelsOf(id))[`user:${cem}`]).toBe("see");
    expect(h.forgotten).toEqual([`note:${id}`]);
  });

  it("with an old platform adding somebody answers 503 and removing works", async () => {
    const id = await note({ entries: [[`user:${ben}`, "see"]] });
    world.platform = "old";
    const at = await version(id);
    expect(
      await as(anna)("PUT", `note/${id}`, {
        expectedVersion: at,
        set: [{ principal: `user:${cem}`, level: "see" }],
      }),
    ).toMatchObject({ status: 503 });
    expect(await levelsOf(id)).toEqual({ [`user:${ben}`]: "see" });
    expect(
      (
        await as(anna)("PUT", `note/${id}`, {
          expectedVersion: at,
          remove: [`user:${ben}`],
        })
      ).status,
    ).toBe(200);
    expect(await levelsOf(id)).toEqual({});
  });

  describe("the trash", () => {
    it("the owner restores; the list comes back as it was", async () => {
      const id = await note({ entries: [[`user:${ben}`, "change"]] });
      expect(
        (
          await as(ben)("POST", `note/${id}/trash`, {
            expectedVersion: await version(id),
          })
        ).status,
      ).toBe(200);
      expect((await as(anna)("GET", `note/${id}`)).status).toBe(404);
      expect((await as(anna)("GET", "trash")).text).toContain(id);
      expect((await as(cem)("GET", "trash")).text).not.toContain(id);
      expect(
        await as(cem)("POST", `trash/note/${id}/restore`, {}),
      ).toMatchObject({ status: 404 });
      expect(
        (await as(anna)("POST", `trash/note/${id}/restore`, {})).status,
      ).toBe(200);
      expect(await levelsOf(id)).toEqual({ [`user:${ben}`]: "change" });
      expect((await as(ben)("GET", `note/${id}`)).status).toBe(200);
    });

    it("a note at the place of the Lab is purged by its admin only, and only with a confirmation", async () => {
      const id = await note({
        ownerUserId: null,
        managedBy: org.place,
        entries: [[`org:${org.id}`, "change"]],
        deletedAt: new Date(),
        deletedBy: ben,
        purgeAfter: new Date(Date.now() + 86_400_000),
      });
      expect([403, 404]).toContain(
        (await as(ben)("POST", `trash/note/${id}/purge`, { confirm: true }))
          .status,
      );
      const refused = await as(admin)("POST", `trash/note/${id}/purge`, {});
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(await db.note.count({ where: { id } })).toBe(1);
      const purged = await as(admin)("POST", `trash/note/${id}/purge`, {
        confirm: true,
      });
      expect([purged.status, purged.code]).toEqual([200, undefined]);
      expect(await db.note.count({ where: { id } })).toBe(0);
    });
  });

  it("a section moves only into a note the person may change", async () => {
    const [from, to] = [
      await note(),
      await note({ ownerUserId: ben, entries: [[`user:${anna}`, "see"]] }),
    ];
    const section = await seedThing(client, org, { noteId: from });
    const move = { expectedVersion: 1, toParentId: to };
    const refused = await as(anna)(
      "POST",
      `note_section/${section}/move`,
      move,
    );
    expect([403, 404]).toContain(refused.status);
    expect(
      (await db.noteSection.findUniqueOrThrow({ where: { id: section } }))
        .noteId,
    ).toBe(from);
  });

  describe("the emergency route", () => {
    it("serves an organisation admin without this Lab, and nobody else", async () => {
      const id = await note({
        ownerUserId: null,
        managedBy: org.place,
        entries: [[`org:${org.id}`, "see"]],
      });
      world.people.set(admin, { admin: true, noProduct: true });
      world.gate = false;
      const body = { organisationWide: true };
      expect(
        await as(anna)("POST", `note/${id}/emergency-unshare`, body),
      ).toMatchObject({ status: 403, code: "FORBIDDEN" });
      expect(
        await as(null)("POST", `note/${id}/emergency-unshare`, body),
      ).toMatchObject({ status: 401 });
      const token = { authorization: `Bearer ${world.tokenOf(admin)}` };
      expect(
        await as(admin)("POST", `note/${id}/emergency-unshare`, body, token),
      ).toMatchObject({ status: 403, code: "HUMAN_ONLY" });
      expect(await levelsOf(id)).toEqual({ [`org:${org.id}`]: "see" });
      expect(
        await as(admin)("POST", `note/${id}/emergency-unshare`, body),
      ).toMatchObject({ status: 200, data: { done: true } });
      expect(await levelsOf(id)).toEqual({});
      // The answer never says whether there was such a thing.
      expect(
        await as(admin)("POST", `note/${randomUUID()}/emergency-unshare`, body),
      ).toMatchObject({ status: 200, data: { done: true } });
    });

    it("answers 503 when the platform is silent", async () => {
      world.platform = "down";
      expect(
        await as(admin)("POST", `note/${randomUUID()}/emergency-unshare`, {
          organisationWide: true,
        }),
      ).toMatchObject({ status: 503 });
    });
  });

  describe("the proofs of other services", () => {
    const summary = () => ({
      userId: anna,
      usedBy: [`thing:examplelab/note/${randomUUID()}`],
    });
    const consent = () => ({
      usedBy: `cap:${randomUUID()}`,
      usedByLabel: "A capability",
      circle: [],
      items: [],
    });
    const person = (): TestClaims => ({
      aud: "examplelab",
      org: org.id,
      sub: anna,
    });

    it("a service token has no person, no agent, no key and is no newer type", async () => {
      expect(
        (await serve("POST", "things/summary", summary(), bearer({}))).status,
      ).toBe(200);
      const wrong: Record<string, string>[] = [
        {},
        { "x-api-key": KEYS.reassign },
        { "x-api-key": KEYS.read },
        bearer({ sub: anna }),
        bearer({ aud: "contentlab" }),
        bearer({ agt: { id: "a", level: "organisation" } }),
        bearer({ key: randomUUID(), sub: anna, scp: ["examplelab:write"] }),
        bearer({
          typ: "beyondles-obo-cap+jwt",
          scp: [],
          extra: { cap: randomUUID(), reach: "org", run: "r" },
        }),
        { authorization: `Bearer ${world.tokenOf(anna)}` },
      ];
      for (const headers of wrong)
        expect(
          await serve("POST", "things/summary", summary(), headers),
        ).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    });

    it("a consent is given with a token that names an active person, never with one of an agent", async () => {
      const wrong = [
        bearer({}),
        bearer({ sub: outsider }),
        bearer({ sub: randomUUID() }),
        bearer({ sub: anna, agt: { id: "a", level: "private", owner: anna } }),
      ];
      for (const headers of wrong)
        expect(
          await serve("POST", "consents/register", consent(), headers),
        ).toMatchObject({ status: 401 });
      expect(
        (await serve("POST", "consents/register", consent(), bearer(person())))
          .status,
      ).not.toBe(401);
      __clearAccessCacheForTests();
      world.platform = "down";
      expect(
        await serve("POST", "consents/register", consent(), bearer(person())),
      ).toMatchObject({ status: 503 });
    });

    it("the history of the Beyondles Suite gets the titles its administrator sees himself, nobody else any", async () => {
      const [seen, hidden] = [
        await note({
          title: "Seen by the admin",
          entries: [[`user:${admin}`, "see"]],
        }),
        await note({ title: "Not for the admin" }),
      ];
      const refs = {
        refs: [seen, hidden, randomUUID()].map((id) => ({ type: "note", id })),
      };
      const ask = (claims: Partial<TestClaims>) =>
        serve("POST", "things/titles", refs, bearer(claims));
      const answer = await ask({ cp: "suite", sub: admin });
      expect(answer).toMatchObject({
        status: 200,
        data: {
          items: [{ type: "note", id: seen, title: "Seen by the admin" }],
        },
      });
      expect(answer.text).not.toContain(hidden);
      expect(await ask({ cp: "suite", sub: anna })).toMatchObject({
        status: 403,
        code: "FORBIDDEN",
      });
      expect(await ask({ sub: admin })).toMatchObject({
        status: 403,
        code: "CALLER_NOT_ALLOWED",
      });
      expect(await ask({ cp: "suite" })).toMatchObject({ status: 401 });
    });

    it("the two keys of the platform open their own routes only", async () => {
      await db.jobRun.deleteMany({
        where: { name: { startsWith: "access-" } },
      });
      const health = await serve("GET", "health", undefined, {
        "x-api-key": KEYS.read,
      });
      expect(health).toMatchObject({ status: 200, data: { keysDrift: 0 } });
      for (const headers of [
        {},
        { "x-api-key": KEYS.reassign },
        { "x-api-key": "wrong" },
        { "x-api-key": "" },
        bearer({}),
      ] as Record<string, string>[]) {
        expect(await serve("GET", "health", undefined, headers)).toMatchObject({
          status: 401,
        });
      }
      const body = {
        caseId: randomUUID(),
        organisationId: org.id,
        userId: ben,
        adminUserId: admin,
        ordinaryMember: true,
      };
      for (const headers of [
        {},
        { "x-api-key": KEYS.read },
        { "x-api-key": "" },
        bearer({}),
      ] as Record<string, string>[]) {
        for (const path of ["inventory", "execute", "reinstate"])
          expect(await step("POST", path, body, headers)).toMatchObject({
            status: 401,
          });
      }
      expect(
        (await step("POST", "inventory", body, { "x-api-key": KEYS.reassign }))
          .status,
      ).toBe(200);
    });

    it("an unset key refuses everybody", async () => {
      vi.stubEnv("PLATFORM_REASSIGN_KEY", "");
      vi.stubEnv("PLATFORM_EXPORT_KEY", "");
      const body = {
        caseId: randomUUID(),
        organisationId: org.id,
        userId: ben,
      };
      expect(
        await step("POST", "execute", body, { "x-api-key": KEYS.reassign }),
      ).toMatchObject({ status: 401 });
      expect(
        await serve("GET", "health", undefined, { "x-api-key": KEYS.read }),
      ).toMatchObject({ status: 401 });
      vi.unstubAllEnvs();
    });

    it("handing over needs the platform's key AND the person's own token", async () => {
      const id = await note({ entries: [[`user:${ben}`, "see"]] });
      const body = { organisationId: org.id, userId: anna };
      const both = {
        "x-api-key": KEYS.reassign,
        "x-user-token": world.tokenOf(anna),
      };
      for (const headers of [
        { "x-api-key": KEYS.reassign },
        { "x-user-token": both["x-user-token"] },
        { ...both, "x-user-token": "broken" },
      ] as Record<string, string>[]) {
        expect(
          await serve("POST", "owned-shared", body, headers),
        ).toMatchObject({ status: 401 });
      }
      expect(
        await serve("POST", "owned-shared", { ...body, userId: ben }, both),
      ).toMatchObject({ status: 403, code: "CALLER_NOT_ALLOWED" });
      expect((await serve("POST", "owned-shared", body, both)).text).toContain(
        id,
      );
      const items = [{ ref: { type: "note", id }, version: await version(id) }];
      const done = await serve(
        "POST",
        "handover",
        { ...body, successorUserId: ben, items },
        both,
      );
      expect(done).toMatchObject({
        status: 200,
        data: { items: [{ result: "done" }] },
      });
      expect(
        (await db.note.findUniqueOrThrow({ where: { id } })).ownerUserId,
      ).toBe(ben);
    });
  });

  it("offboarding hands a shared note on, keeps a private one locked, and gives both back", async () => {
    const leaver = randomUUID();
    world.people.set(leaver, { gone: true });
    const shared = await note({
      ownerUserId: leaver,
      entries: [[`user:${ben}`, "see"]],
    });
    const alone = await note({ ownerUserId: leaver });
    const ids = {
      caseId: randomUUID(),
      organisationId: org.id,
      userId: leaver,
    };
    const key = { "x-api-key": KEYS.reassign };
    const listed = await step(
      "POST",
      "inventory",
      { ...ids, adminUserId: admin, ordinaryMember: true },
      key,
    );
    expect([listed.status, listed.code]).toEqual([200, undefined]);
    const executed = await step(
      "POST",
      "execute",
      { ...ids, successorUserId: ben },
      key,
    );
    expect([executed.status, executed.code]).toEqual([200, undefined]);
    expect(
      (await db.note.findUniqueOrThrow({ where: { id: shared } })).ownerUserId,
    ).toBe(ben);
    expect(
      (await db.note.findUniqueOrThrow({ where: { id: alone } })).lockedAt,
    ).not.toBeNull();
    expect((await step("POST", "reinstate", ids, key)).status).toBe(200);
    expect(
      (await db.note.findUniqueOrThrow({ where: { id: alone } })).lockedAt,
    ).toBeNull();
  });

  it("a departure asks the product whose Capability works with a private note", async () => {
    const leaver = randomUUID();
    world.people.set(leaver, { gone: true });
    const capability = `cap:${randomUUID()}`;
    const used = await note({ ownerUserId: leaver });
    // Put there directly: `entries` of the seed would count the note as shared once.
    await seedEntry(client, org, "note", used, capability, "see");
    // Beyondles HorAIzon as the registry names it: only the leaver can use this Capability.
    const horaizon = "https://horaizon.test";
    const questions: unknown[] = [];
    world.also = (path) => {
      if (path === "/api/registry/products")
        return { products: [{ key: "horaizon", baseUrl: horaizon }] };
      if (path === "/api/on-behalf/token")
        return {
          token: "obo",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        };
      return undefined;
    };
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init: RequestInit = {}) => {
        if (String(input) !== `${horaizon}/api/platform/access/things/summary`)
          return world.fetch(String(input), init);
        questions.push(JSON.parse(String(init.body)));
        const item = { usedBy: capability, label: null, ownerName: null };
        return Response.json({
          success: true,
          data: { items: [{ ...item, people: 1, othersCanUse: false }] },
        });
      },
    );

    const ids = {
      caseId: randomUUID(),
      organisationId: org.id,
      userId: leaver,
    };
    const key = { "x-api-key": KEYS.reassign };
    const listed = await step(
      "POST",
      "inventory",
      { ...ids, adminUserId: admin, ordinaryMember: true },
      key,
    );
    expect([listed.status, listed.code]).toEqual([200, undefined]);
    expect(questions).toEqual([
      expect.objectContaining({ soleUserId: leaver, usedBy: [capability] }),
    ]);
    const executed = await step(
      "POST",
      "execute",
      { ...ids, successorUserId: ben },
      key,
    );
    expect([executed.status, executed.code]).toEqual([200, undefined]);
    // Private as before: locked, and nobody got it.
    const after = await db.note.findUniqueOrThrow({ where: { id: used } });
    expect([after.ownerUserId, after.lockedAt === null]).toEqual([
      leaver,
      false,
    ]);
  });

  // Contract 24z.39 c. A 200 without it would tell the administrator that nothing of the kind is there.
  it("a departure while that product does not answer: 503 at both doors, nothing is locked, and the same call goes on later", async () => {
    // Nobody of the other tests: these notes stay behind.
    const [leaver, stays] = [randomUUID(), randomUUID()];
    world.people.set(leaver, { gone: true });
    world.people.set(stays, {});
    const capability = `cap:${randomUUID()}`;
    const [used, own] = [
      await note({ ownerUserId: leaver }),
      await note({ ownerUserId: stays }),
    ];
    for (const id of [used, own])
      await seedEntry(client, org, "note", id, capability, "see");
    const horaizon = "https://horaizon.test";
    world.also = (path) => {
      if (path === "/api/registry/products")
        return { products: [{ key: "horaizon", baseUrl: horaizon }] };
      if (path === "/api/on-behalf/token")
        return {
          token: "obo",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        };
      return undefined;
    };
    let up = false;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init: RequestInit = {}) => {
        if (String(input) !== `${horaizon}/api/platform/access/things/summary`)
          return world.fetch(String(input), init);
        if (!up) throw new TypeError("fetch failed");
        const item = { usedBy: capability, label: null, ownerName: null };
        return Response.json({
          success: true,
          data: { items: [{ ...item, people: 1, othersCanUse: true }] },
        });
      },
    );

    const key = { "x-api-key": KEYS.reassign };
    const inventory = () =>
      step(
        "POST",
        "inventory",
        {
          caseId: randomUUID(),
          organisationId: org.id,
          userId: leaver,
          adminUserId: admin,
          ordinaryMember: true,
        },
        key,
      );
    const ownedShared = () =>
      serve(
        "POST",
        "owned-shared",
        { organisationId: org.id, userId: stays },
        { ...key, "x-user-token": world.tokenOf(stays) },
      );
    for (const ask of [inventory, ownedShared]) {
      const answer = await ask();
      expect([answer.status, answer.code]).toEqual([503, "ACCESS_UNAVAILABLE"]);
      expect(answer.text).not.toContain(used);
      expect(answer.text).not.toContain(own);
    }
    expect(
      await db.note.findUniqueOrThrow({ where: { id: used } }),
    ).toMatchObject({ lockedAt: null, purgeAfter: null, ownerUserId: leaver });

    up = true;
    const listed = await inventory();
    expect([listed.status, listed.text.includes(used)]).toEqual([200, true]);
    const shared = await ownedShared();
    expect([shared.status, shared.text.includes(own)]).toEqual([200, true]);
  });

  it("the writes close as a request for access reaches the platform: the answer says that it stands, and nothing is written here", async () => {
    const id = await note({ entries: [[`user:${cem}`, "see"]] });
    world.also = (path) =>
      path.endsWith("/requests")
        ? { requestId: randomUUID(), expiresAt: new Date().toISOString() }
        : undefined;
    let made = 0;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init: RequestInit = {}) => {
        const answer = await world.fetch(input, init);
        if (init.method === "POST" && String(input).endsWith("/requests")) {
          made += 1;
          await closeWrites(org.id, { wait: async () => undefined });
          forgetMaintenance();
        }
        return answer;
      },
    );
    try {
      const answer = await as(cem)("POST", `note/${id}/requests`, {
        level: "change",
      });
      expect([answer.status, answer.code]).toEqual([201, undefined]);
      expect(made).toBe(1);
      expect(await eventsOf(id)).toEqual([]);
    } finally {
      await openWrites(org.id);
    }
  });

  describe("while the writes of the organisation are closed", () => {
    beforeEach(async () => {
      await closeWrites(org.id, { wait: async () => undefined });
      forgetMaintenance();
    });
    afterEach(() => openWrites(org.id));

    it("every writing route answers 503 MAINTENANCE and changes nothing; reading goes on", async () => {
      const id = await note();
      const section = await seedThing(client, org, { noteId: id });
      const writes: [Method, string, unknown][] = [
        [
          "PUT",
          `note/${id}`,
          {
            expectedVersion: 1,
            set: [{ principal: `user:${ben}`, level: "see" }],
          },
        ],
        ["POST", `note/${id}/trash`, { expectedVersion: 1 }],
        [
          "POST",
          `note_section/${section}/move`,
          { expectedVersion: 1, toParentId: id },
        ],
        [
          "POST",
          `note/${id}/requests/${randomUUID()}/decision`,
          { approve: true, level: "see" },
        ],
        ["DELETE", `consents/${randomUUID()}`, undefined],
        ["POST", `trash/note/${id}/restore`, {}],
        ["POST", `trash/note/${id}/purge`, { confirm: true }],
      ];
      for (const [method, path, body] of writes)
        expect(await as(anna)(method, path, body), path).toMatchObject({
          status: 503,
          code: "MAINTENANCE",
        });
      expect(
        await as(admin)("POST", `note/${id}/emergency-unshare`, {
          organisationWide: true,
        }),
      ).toMatchObject({ status: 503, code: "MAINTENANCE" });
      expect(await eventsOf(id)).toEqual([]);
      expect((await as(anna)("GET", `note/${id}`)).status).toBe(200);
      expect(
        (
          await as(anna)("POST", `note/${id}/preview`, {
            expectedVersion: 1,
            set: [{ principal: `user:${ben}`, level: "see" }],
          })
        ).status,
      ).toBe(200);
    });

    it("so do the writing service routes; a wrong proof still answers 401", async () => {
      const key = { "x-api-key": KEYS.reassign };
      const body = {
        caseId: randomUUID(),
        organisationId: org.id,
        userId: ben,
      };
      for (const path of ["inventory", "execute", "reinstate"]) {
        expect(await step("POST", path, body, key), path).toMatchObject({
          status: 503,
          code: "MAINTENANCE",
        });
        expect(
          await step("POST", path, body, { "x-api-key": "wrong" }),
          path,
        ).toMatchObject({ status: 401 });
      }
      expect(
        await serve("POST", "consents/end", { usedBy: "x" }, bearer({})),
      ).toMatchObject({ status: 503, code: "MAINTENANCE" });
      expect(
        await serve("POST", "consents/register", {}, bearer({ sub: anna })),
      ).toMatchObject({ status: 503, code: "MAINTENANCE" });
      expect(
        await serve(
          "POST",
          "handover",
          {},
          { ...key, "x-user-token": world.tokenOf(anna) },
        ),
      ).toMatchObject({ status: 503, code: "MAINTENANCE" });
      expect(await serve("POST", "consents/end", {}, {})).toMatchObject({
        status: 401,
      });
      expect(
        (
          await serve(
            "POST",
            "things/summary",
            { userId: anna, usedBy: [] },
            bearer({}),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await serve(
            "POST",
            "things/titles",
            { refs: [] },
            bearer({ cp: "suite", sub: admin }),
          )
        ).status,
      ).toBe(200);
    });
  });

  describe("the deliverer", () => {
    const saved = async () => {
      const id = await note();
      expect(
        (
          await as(anna)("PUT", `note/${id}`, {
            expectedVersion: 1,
            set: [{ principal: `user:${ben}`, level: "see" }],
          })
        ).status,
      ).toBe(200);
      const [event] = await eventsOf(id);
      return { note: id, id: event!.id };
    };
    const due = (id: string) =>
      client.query(
        "UPDATE access_events SET next_attempt_at = now() - interval '1 second' WHERE id = $1",
        [id],
      );

    it("an event waits while the platform is down and arrives afterwards", async () => {
      const { id } = await saved();
      world.platform = "down";
      await deliverAccessEvents(accessOutboxInput());
      expect(
        (await db.accessEvent.findUniqueOrThrow({ where: { id } })).deliveredAt,
      ).toBeNull();
      world.platform = "ok";
      __clearAccessCacheForTests();
      await due(id);
      await deliverAccessEvents(accessOutboxInput());
      expect(
        (await db.accessEvent.findUniqueOrThrow({ where: { id } })).deliveredAt,
      ).not.toBeNull();
      expect(world.events.filter((one) => one === id)).toHaveLength(1);
    });

    it("two processes together send an event once", async () => {
      const { id, note: about } = await saved();
      await Promise.all([
        deliverAccessEvents(accessOutboxInput()),
        deliverAccessEvents(accessOutboxInput()),
      ]);
      expect(world.events.filter((one) => one === id)).toHaveLength(1);
      expect(
        world.messages.filter(({ link }) => link?.includes(about)),
      ).toHaveLength(1);
    });

    it("leaves a heartbeat at most once a minute", async () => {
      await db.jobRun.deleteMany({ where: { name: "access-outbox" } });
      const input = accessOutboxInput();
      const beat = vi.fn(input.heartbeat!);
      const loop = startAccessOutboxLoop({
        ...input,
        heartbeat: beat,
        everyMs: 20,
      });
      await vi.waitFor(() => expect(beat).toHaveBeenCalled(), 5_000);
      await new Promise((resolve) => setTimeout(resolve, 200));
      loop.stop();
      expect(beat).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () =>
          expect(
            await db.jobRun.findUnique({ where: { name: "access-outbox" } }),
          ).toMatchObject({ lastStatus: "complete" }),
        5_000,
      );
    });

    it("does not start in a test run, during a build, or twice", () => {
      expect(startAccessOutbox()).toBe(false);
      expect(
        startAccessOutbox({
          NODE_ENV: "production",
          NEXT_PHASE: "phase-production-build",
        }),
      ).toBe(false);
      const loop = {
        stop: () => undefined,
        kick: () => undefined,
        lastRunAt: () => null,
      };
      setAccessLoop(loop);
      expect(startAccessOutbox({ NODE_ENV: "production" })).toBe(false);
    });
  });

  it("counts: 60 saves, 10 emergencies, 30 locked looks a minute, 10 offboarding steps an hour", async () => {
    const [many, rushed, looker] = [randomUUID(), randomUUID(), randomUUID()];
    world.people.set(many, {}).set(rushed, { admin: true }).set(looker, {});
    const statuses = async (times: number, call: () => Promise<Answer>) => {
      const all: number[] = [];
      for (let at = 0; at < times; at += 1) all.push((await call()).status);
      return all;
    };
    const saves = await statuses(61, () =>
      as(many)("PUT", `note/${randomUUID()}`, {
        expectedVersion: 1,
        public: null,
      }),
    );
    expect([
      saves.slice(0, 60).every((status) => status === 404),
      saves[60],
    ]).toEqual([true, 429]);
    const alarms = await statuses(11, () =>
      as(rushed)("POST", `note/${randomUUID()}/emergency-unshare`, {
        organisationWide: true,
      }),
    );
    expect([
      alarms.slice(0, 10).every((status) => status === 200),
      alarms[10],
    ]).toEqual([true, 429]);
    // Over the number a proven link answers like any unknown id: nothing to learn from it.
    const locked = await note();
    const { accessLinkProofs } = await import("@/lib/access/platform");
    const al = new URL(
      accessLinkProofs().address(`${APP}/notes/${locked}`, {
        type: "note",
        id: locked,
        organisationId: org.id,
      })!,
    ).searchParams.get("al");
    const looks = await statuses(31, () =>
      as(looker)("GET", `note/${locked}?al=${al}`),
    );
    expect([
      looks.slice(0, 30).every((status) => status === 403),
      looks[30],
    ]).toEqual([true, 404]);
    const steps = await statuses(11, () =>
      step(
        "POST",
        "reinstate",
        { caseId: randomUUID(), organisationId: other.id, userId: anna },
        { "x-api-key": KEYS.reassign },
      ),
    );
    expect([steps.slice(0, 10).includes(429), steps[10]]).toEqual([false, 429]);
  }, 60_000);

  describe("the other numbers of a minute", () => {
    interface Limited {
      /** So many calls pass; the next one does not. */
      times: number;
      call: () => Promise<Answer>;
      /** What the calls within the number answer, in turn. */
      within: number[];
    }
    /** Uses the number up, then lets the minute pass. */
    const usesUp = async ({ times, call, within }: Limited) => {
      const statuses: number[] = [];
      let last = "";
      for (let at = 0; at < times; at += 1) {
        const { status, text } = await call();
        statuses.push(status);
        last = text;
      }
      expect(statuses).toEqual(
        Array.from({ length: times }, (_, at) => within[at % within.length]),
      );
      const calls = world.sent.length;
      const over = await call();
      expect(over).toMatchObject({ status: 429, code: "RATE_LIMITED" });
      // Refused before anything is asked or looked up.
      expect(world.sent).toHaveLength(calls);
      return {
        over,
        last,
        aMinuteLater: async () => {
          h.ahead += 60_000;
          return (await call()).status;
        },
      };
    };
    /** A person nobody has counted yet. */
    const fresh = (seed: { admin?: boolean } = {}) => {
      const id = randomUUID();
      world.people.set(id, seed);
      return id;
    };

    it("10 requests for access; the 11th does not reach the platform, and says the same about a hidden note", async () => {
      const asker = fresh();
      const [seen, hidden] = [
        await note({ entries: [[`user:${asker}`, "see"]] }),
        await note({ title: "Budget 2027" }),
      ];
      const ask = (id: string) => () =>
        as(asker)("POST", `note/${id}/requests`, { level: "change" });
      world.also = (path) =>
        path.endsWith("/requests")
          ? { requestId: randomUUID(), expiresAt: new Date().toISOString() }
          : undefined;
      const { over, aMinuteLater } = await usesUp({
        times: 10,
        call: ask(seen),
        within: [201],
      });
      const created = () =>
        world.sent.filter(
          ({ method, path }) => method === "POST" && path.endsWith("/requests"),
        ).length;
      expect(created()).toBe(10);
      // Over the number nothing tells a hidden note, a visible one and an unknown id apart.
      for (const id of [hidden, randomUUID()])
        expect((await ask(id)()).text).toBe(over.text);
      expect(created()).toBe(10);
      // Counted per person: a colleague is not stopped.
      expect(
        (
          await as(fresh())("POST", `note/${randomUUID()}/requests`, {
            level: "see",
          })
        ).status,
      ).toBe(404);
      expect(await aMinuteLater()).toBe(201);
    }, 60_000);

    it("a second that passes between two calls does not ask again who the person is", async () => {
      const person = fresh();
      const asked = () =>
        world.sent.filter(({ path }) => path.startsWith("/api/access/me"))
          .length;
      expect((await as(person)("GET", "people?q=an")).status).toBe(200);
      expect(asked()).toBe(1);
      h.ahead += 1_000;
      expect((await as(person)("GET", "people?q=an")).status).toBe(200);
      expect(asked()).toBe(1);
    });

    it("60 searches for people", async () => {
      const searcher = fresh();
      const { aMinuteLater } = await usesUp({
        times: 60,
        call: () => as(searcher)("GET", "people?q=an"),
        within: [200],
      });
      expect((await as(fresh())("GET", "people?q=an")).status).toBe(200);
      expect(await aMinuteLater()).toBe(200);
    }, 60_000);

    it("120 previews and 120 looks at labels, each with a number of its own", async () => {
      const person = fresh();
      const hidden = await note({ title: "Budget 2027" });
      const preview = await usesUp({
        times: 120,
        call: () =>
          as(person)("POST", `note/${hidden}/preview`, {
            expectedVersion: 1,
            set: [{ principal: `user:${ben}`, level: "see" }],
          }),
        within: [404],
      });
      const labels = await usesUp({
        times: 120,
        call: () =>
          as(person)("POST", "labels", {
            refs: [{ type: "note", id: hidden }],
          }),
        within: [200],
      });
      // Neither the last answer within the number nor the one over it tells of the hidden note.
      for (const { last, over } of [preview, labels])
        for (const text of [last, over.text])
          expect(text).not.toMatch(new RegExp(`Budget|${anna}`));
      expect(await labels.aMinuteLater()).toBe(200);
    }, 60_000);

    it("60 for the trash, counted together: put in, restore, erase, move", async () => {
      const person = fresh();
      const mine = await note({ ownerUserId: person });
      const target = await note({ ownerUserId: person });
      const section = await seedThing(client, org, { noteId: mine });
      const unknown = randomUUID();
      const ways: [string, unknown][] = [
        [`note/${unknown}/trash`, {}],
        [`trash/note/${unknown}/restore`, {}],
        [`trash/note/${unknown}/purge`, { confirm: true }],
        [
          `note_section/${unknown}/move`,
          { expectedVersion: 1, toParentId: target },
        ],
      ];
      let at = 0;
      const { over, aMinuteLater } = await usesUp({
        times: 60,
        call: () => as(person)("POST", ...ways[at++ % ways.length]!),
        within: [404],
      });
      // Over the number nothing changes, not even one's own things.
      for (const [path, body] of [
        [`note/${mine}/trash`, {}],
        [
          `note_section/${section}/move`,
          { expectedVersion: 1, toParentId: target },
        ],
      ] as const)
        expect((await as(person)("POST", path, body)).text).toBe(over.text);
      expect(
        await db.note.findUniqueOrThrow({ where: { id: mine } }),
      ).toMatchObject({ deletedAt: null });
      expect(
        await db.noteSection.findUniqueOrThrow({ where: { id: section } }),
      ).toMatchObject({ noteId: mine });
      expect(await aMinuteLater()).toBe(404);
    }, 60_000);

    it("60 decisions, reminders and withdrawals", async () => {
      const person = fresh();
      const id = await note({ ownerUserId: person });
      const request = `note/${id}/requests/${randomUUID()}`;
      const consent = `consents/${randomUUID()}`;
      const ways: [Method, string, unknown?][] = [
        ["DELETE", request],
        ["POST", `${request}/remind`],
        ["POST", `${consent}/decision`, { approve: true }],
        ["DELETE", consent],
      ];
      let at = 0;
      const { over, aMinuteLater } = await usesUp({
        times: 60,
        call: () => as(person)(...ways[at++ % ways.length]!),
        // The platform played here says yes to every request, the Lab knows no such consent.
        within: [200, 200, 404, 404],
      });
      expect(
        (await as(person)("POST", `${request}/decision`, { approve: true }))
          .text,
      ).toBe(over.text);
      expect(await aMinuteLater()).toBe(200);
    }, 60_000);

    it("300 calls of a product in an organisation, all its service routes together", async () => {
      const usedBy = `cap:${randomUUID()}`;
      const summary = {
        userId: anna,
        usedBy: [`thing:examplelab/note/${randomUUID()}`],
      };
      const ref = { type: "note", id: randomUUID() };
      const calls: [string, unknown, Partial<TestClaims>][] = [
        ["things/summary", summary, {}],
        ["references/check", { userId: anna, ref, target: ref }, {}],
        ["consents/check", { actorUserId: anna }, {}],
        ["consents/end", { usedBy }, {}],
        ["consents/used", {}, {}],
        ["consents/register", {}, { sub: anna }],
      ];
      const from = (cp: string, organisation: string, at: number) => {
        const [path, body, claims] = calls[at % calls.length]!;
        return serve(
          "POST",
          path,
          body,
          bearer({ cp, org: organisation, ...claims }),
        );
      };
      const statuses: number[] = [];
      for (let at = 0; at < 300; at += 1)
        statuses.push((await from("leadlab", org.id, at)).status);
      expect(statuses.filter((status) => status === 429)).toEqual([]);
      // Every one of the six counts, and every one is stopped.
      for (let at = 0; at < calls.length; at += 1)
        expect(await from("leadlab", org.id, at), calls[at]![0]).toMatchObject({
          status: 429,
          code: "RATE_LIMITED",
        });
      // Another product, and the same one in another organisation, go on.
      expect((await from("contentlab", org.id, 0)).status).toBe(200);
      expect((await from("leadlab", other.id, 3)).status).not.toBe(429);
      // A wrong proof is a wrong proof, however many calls came before.
      expect(
        await serve("POST", "things/summary", summary, {
          authorization: "Bearer wrong",
        }),
      ).toMatchObject({ status: 401 });
      h.ahead += 60_000;
      expect((await from("leadlab", org.id, 0)).status).toBe(200);
    }, 60_000);

    it("10 times an hour a person hands his things over", async () => {
      const leaver = fresh();
      const id = await note({ ownerUserId: leaver });
      const call = () =>
        serve(
          "POST",
          "handover",
          {
            organisationId: org.id,
            userId: leaver,
            successorUserId: ben,
            // A version of long ago: nothing moves, and the call counts.
            items: [{ ref: { type: "note", id }, version: 999 }],
          },
          {
            "x-api-key": KEYS.reassign,
            "x-user-token": world.tokenOf(leaver),
          },
        );
      const { aMinuteLater } = await usesUp({ times: 10, call, within: [200] });
      // This window is an hour, not a minute.
      expect(await aMinuteLater()).toBe(429);
      expect(
        (await db.note.findUniqueOrThrow({ where: { id } })).ownerUserId,
      ).toBe(leaver);
    }, 60_000);
  });

  it("keeps a section that followed a shared note when its owner is erased, also after a list of its own", async () => {
    const id = await note();
    const part = await seedThing(client, org, { noteId: id });
    for (const [path, patch] of [
      [`note_section/${part}`, { expectedVersion: 1, inherits: false }],
      [`note_section/${part}`, { expectedVersion: 2, inherits: true }],
      [
        `note/${id}`,
        {
          expectedVersion: 1,
          set: [{ principal: `user:${ben}`, level: "see" }],
        },
      ],
    ] as const) {
      const { status, text } = await as(anna)("PUT", path, patch);
      expect(status, text).toBe(200);
    }
    // Its own row does not say that anybody saw it: Ben reads it through the note.
    expect(
      await db.noteSection.findUniqueOrThrow({ where: { id: part } }),
    ).toMatchObject({ ownerUserId: anna, inherits: true, firstSharedAt: null });
    expect((await as(ben)("GET", `note_section/${part}`)).status).toBe(200);

    expect(
      (await deletePerson(org.id, anna, cem, randomUUID())).failures,
    ).toEqual([]);

    expect(await db.note.findUnique({ where: { id } })).toMatchObject({
      ownerUserId: cem,
    });
    expect(
      await db.noteSection.findUnique({ where: { id: part } }),
    ).toMatchObject({ ownerUserId: cem });
    expect((await as(ben)("GET", `note_section/${part}`)).status).toBe(200);
  });

  it("asks the platform at its own address only", () => {
    expect(PLATFORM).toBe("https://platform.test");
    expect(
      world.fetch.mock.calls.every(([input]) =>
        /^https:\/\/(platform|suite)\.test\//.test(String(input)),
      ),
    ).toBe(true);
  });
});

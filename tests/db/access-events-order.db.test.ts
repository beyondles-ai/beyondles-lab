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

import { PLATFORM } from "../support/on-behalf";
import { APP, KEYS, accessWorld, setWorldEnv, type Sent } from "./access-world";
import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

vi.mock("server-only", () => ({}));

/**
 * Events are sent as often as it takes, so they come twice and in the wrong
 * order. What must hold then: a second copy carries the same id and the same
 * key for its message, a late one never opens anything again and never names a
 * thing to somebody who lost it, and one that is refused holds up no other.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const {
  applyChange,
  createAccessPlatformClient,
  deliverAccessEvents,
  writeAccess,
} = await import("@/lib/platform-client/core/access-list");
const { withAccessTx } = await import("@/lib/access/executor");
const { accessPlatform } = await import("@/lib/access/platform");
const { accessRegistry } = await import("@/lib/access/registry");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { accessOutboxInput } = await import("@/server/access/outbox");
const offboarding =
  await import("@/app/api/platform/offboarding/[...path]/route");

const TITLE = "Restructuring 2027";

describe.skipIf(!url)(
  "access events that come twice or in the wrong order",
  () => {
    const client = new Client({ connectionString: url });
    const [anna, ben, cem] = [randomUUID(), randomUUID(), randomUUID()];
    let org: SeededOrg;
    const world = accessWorld(() => org.id);

    type Patch = Parameters<typeof applyChange>[1]["patch"];
    const save = async (id: string, patch: Patch) => {
      const { caller } = await actorOf(org.id, { userId: anna });
      const result = await applyChange(
        {
          registry: accessRegistry,
          transaction: (work) => withAccessTx((sql) => work(sql)),
          platform: accessPlatform(),
          log: () => undefined,
        },
        { caller, ref: { type: "note", id, organisationId: org.id }, patch },
      );
      expect(result).toMatchObject({ ok: true });
    };
    const note = () =>
      seedThing(client, org, { ownerUserId: anna, title: TITLE });
    const eventsOf = (id: string) =>
      db.accessEvent.findMany({
        where: { objectId: id },
        orderBy: { createdAt: "asc" },
      });
    const lists = async (id: string) => [
      await db.accessEntry.findMany({
        where: { objectId: id },
        orderBy: { principal: "asc" },
      }),
      await db.note.findUnique({ where: { id } }),
      await db.accessEvent.count({ where: { objectId: id } }),
    ];
    /** One process of its own: it remembers nothing of what another one has sent. */
    const deliver = (batch = 100) =>
      deliverAccessEvents({
        ...accessOutboxInput(),
        batch,
        platform: createAccessPlatformClient({
          baseUrl: PLATFORM,
          apiKey: KEYS.service,
          product: "examplelab",
          fetch: (address, init) => fetch(address, init),
        }),
      });
    const dueIn = (id: string, seconds: number) =>
      client.query(
        `UPDATE access_events SET next_attempt_at = now() + make_interval(secs => $2) WHERE id = $1`,
        [id, seconds],
      );
    const again = (id: string) =>
      client.query(
        `UPDATE access_events SET delivered_at = NULL, audit_done_at = NULL, notify_done_at = NULL, next_attempt_at = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
    const messagesTo = (userId: string): Sent[] =>
      world.sent.filter(
        ({ path, body }) =>
          path === "/api/v1/notify" &&
          (body.recipient as { userId: string }).userId === userId,
      );
    const audited = () =>
      world.sent
        .filter(({ path }) => path.endsWith("/events"))
        .flatMap(
          ({ body }) =>
            body.events as { id: string; createdAt: string; action: string }[],
        );

    beforeAll(async () => {
      await client.connect();
      org = await seedOrg(client);
    });
    beforeEach(async () => {
      world.people = new Map([
        [anna, {}],
        [ben, {}],
        [cem, { admin: true }],
      ]);
      Object.assign(world, {
        platform: "ok",
        sent: [],
        events: [],
        messages: [],
      });
      vi.stubGlobal("fetch", world.fetch);
      for (const method of ["warn", "log", "error"] as const)
        vi.spyOn(console, method).mockImplementation(() => undefined);
      __clearAccessCacheForTests();
      await client.query(
        `DELETE FROM access_events WHERE organisation_id = $1`,
        [org.id],
      );
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    afterAll(async () => {
      await dropOrg(client, org);
      await client.end();
      await db.$disconnect();
    });

    it("twice: the same id, the same key of the message, and the list does not move", async () => {
      const id = await note();
      await save(id, {
        expectedVersion: 1,
        set: [{ principal: `user:${ben}`, level: "see" }],
      });
      await deliver();
      const before = await lists(id);
      const [event] = await eventsOf(id);
      await again(event!.id);
      await deliver();
      expect(audited().map((one) => one.id)).toEqual([event!.id, event!.id]);
      expect(audited()[1]).toEqual(audited()[0]);
      const [first, second, ...more] = messagesTo(ben);
      expect(more).toEqual([]);
      // The door of the platform drops a message whose key it knows.
      expect(second!.body.dedupeKey).toBe(first!.body.dedupeKey);
      expect(first!.body.dedupeKey).toBeTruthy();
      expect(await lists(id)).toEqual(before);
    });

    it("given and taken away before anybody was told: the late message names nothing", async () => {
      const id = await note();
      await save(id, {
        expectedVersion: 1,
        set: [{ principal: `user:${ben}`, level: "see" }],
      });
      await save(id, { expectedVersion: 2, remove: [`user:${ben}`] });
      const [given, taken] = await eventsOf(id);
      // The second one goes first.
      await dueIn(given!.id, 3_600);
      await deliver();
      await dueIn(given!.id, -1);
      await deliver();
      expect(audited().map((one) => one.id)).toEqual([taken!.id, given!.id]);
      // The platform puts them in order by the moment they happened.
      const [late, early] = audited();
      expect(Date.parse(early!.createdAt)).toBeLessThanOrEqual(
        Date.parse(late!.createdAt),
      );
      const told = JSON.stringify(messagesTo(ben));
      expect(told).not.toContain(TITLE);
      expect(told).not.toContain(id);
      expect((await lists(id))[0]).toEqual([]);
    });

    it("an old event of a thing that is erased by now says nothing about it to anybody", async () => {
      const id = await note();
      await save(id, {
        expectedVersion: 1,
        set: [{ principal: `user:${ben}`, level: "change" }],
      });
      const { caller } = await actorOf(org.id, { userId: anna });
      const ref = { type: "note", id, organisationId: org.id };
      for (const op of [
        { op: "trash" },
        { op: "purge", confirm: true },
      ] as const) {
        expect(
          await withAccessTx((sql) =>
            writeAccess(sql, accessRegistry, { ref, caller, ...op }),
          ),
        ).toMatchObject({ ok: true });
      }
      await deliver();
      expect(JSON.stringify(messagesTo(ben))).not.toContain(TITLE);
      expect(JSON.stringify(messagesTo(ben))).not.toContain(APP);
      expect(
        (await eventsOf(id)).every((event) => event.deliveredAt !== null),
      ).toBe(true);
      expect(JSON.stringify(audited())).not.toContain(TITLE);
    });

    it("one by one from the back: every event arrives, each one once", async () => {
      const id = await note();
      for (let turn = 1; turn <= 5; turn += 1) {
        await save(id, {
          expectedVersion: turn,
          set: [
            {
              principal: `user:${ben}`,
              level: turn % 2 === 0 ? "see" : "change",
            },
          ],
        });
      }
      const events = await eventsOf(id);
      expect(events).toHaveLength(5);
      for (const [at, event] of events.entries())
        await dueIn(event.id, -1 - at);
      const before = await lists(id);
      while ((await deliver(1)).remaining);
      expect(world.events).toEqual(events.map((event) => event.id).reverse());
      expect((await lists(id)).slice(0, 1)).toEqual(before.slice(0, 1));
    });

    it("an event the platform refuses for good stays, and holds up no other", async () => {
      const [bad, good] = [await note(), await note()];
      for (const id of [bad, good])
        await save(id, {
          expectedVersion: 1,
          set: [{ principal: `user:${ben}`, level: "see" }],
        });
      const [refused] = await eventsOf(bad);
      const fine = world.fetch;
      vi.stubGlobal("fetch", async (address: string, init?: RequestInit) => {
        if (!address.endsWith("/events")) return fine(address, init);
        const ids = (
          JSON.parse(String(init?.body)) as { events: { id: string }[] }
        ).events.map((one) => one.id);
        return Response.json({
          success: true,
          data: {
            accepted: ids.filter((one) => one !== refused!.id),
            rejected: ids
              .filter((one) => one === refused!.id)
              .map((id) => ({ id, code: "VALIDATION" })),
          },
        });
      });
      await deliver();
      expect((await eventsOf(good))[0]!.deliveredAt).not.toBeNull();
      expect((await eventsOf(bad))[0]).toMatchObject({
        deliveredAt: null,
        lastError: "REJECTED:VALIDATION",
      });
    });

    it("with a platform from before the access lists the events wait, and arrive once it is new", async () => {
      const id = await note();
      await save(id, {
        expectedVersion: 1,
        set: [{ principal: `user:${ben}`, level: "see" }],
      });
      world.platform = "old";
      await deliver();
      const [waiting] = await eventsOf(id);
      expect(waiting).toMatchObject({
        deliveredAt: null,
        auditDoneAt: null,
        attempts: 1,
        lastError: "AUDIT_UNAVAILABLE",
      });
      expect(world.events).toEqual([]);
      world.platform = "ok";
      await dueIn(waiting!.id, -1);
      await deliver();
      expect(world.events).toEqual([waiting!.id]);
      expect((await eventsOf(id))[0]!.deliveredAt).not.toBeNull();
    });

    it("the steps of an offboarding, sent twice or too early, hand nothing on twice and give nothing back", async () => {
      const leaver = randomUUID();
      const shared = await seedThing(client, org, {
        ownerUserId: leaver,
        entries: [[`user:${ben}`, "see"]],
      });
      const ids = {
        caseId: randomUUID(),
        organisationId: org.id,
        userId: leaver,
      };
      const step = async (path: string, more: object = {}) => {
        const request = new Request(`${APP}/api/platform/offboarding/${path}`, {
          method: "POST",
          headers: { "x-api-key": KEYS.reassign },
          body: JSON.stringify({ ...ids, ...more }),
        });
        const response = await offboarding.POST(request, {
          params: Promise.resolve({ path: [path] }),
        });
        const { error } = (await response.json()) as {
          error?: { code: string };
        };
        return error?.code ?? response.status;
      };
      // Handing over before the list was made is refused: an empty list would look like "nothing to do" (24o).
      expect(await step("execute", { successorUserId: ben })).toBe(
        "INVENTORY_REQUIRED",
      );
      expect(
        (await db.note.findUniqueOrThrow({ where: { id: shared } }))
          .ownerUserId,
      ).toBe(leaver);
      for (let turn = 0; turn < 2; turn += 1)
        expect(
          await step("inventory", { adminUserId: cem, ordinaryMember: true }),
        ).toBe(200);
      expect(await step("execute", { successorUserId: ben })).toBe(200);
      const after = await lists(shared);
      expect(after[1]).toMatchObject({ ownerUserId: ben });
      // Again, also with somebody else in it: the first answer stands.
      await step("execute", { successorUserId: cem });
      expect(await lists(shared)).toEqual(after);
    });
  },
);

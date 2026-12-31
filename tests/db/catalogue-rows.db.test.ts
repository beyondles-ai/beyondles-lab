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

import type { AccessType } from "@/lib/access/registry";
import {
  accessKeysOf,
  sqlAccess,
  writeAccess,
  type Caller,
  type StoredLevel,
} from "@/lib/platform-client/core/access-list";

import {
  FIXTURE_TABLES,
  createFixtureTables,
  dropFixtureTables,
  nameCourse,
  titles,
  type FixtureType,
} from "../support/fixture-registry";
import { signToken } from "../support/on-behalf";
import { APP, accessWorld, setWorldEnv } from "./access-world";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedEntry, seedOrg, type SeededOrg } from "./seed";

/**
 * Rows of a catalogue beside listed rows, titles from another table, and things
 * the law keeps (Dev #453, N27 and N37), through the real routes, jobs and
 * deletions of the template and on real rows. Only what a Lab writes itself is a
 * fixture: its types, its tables and its lines in the plan of the person deletion.
 */
const h = vi.hoisted(() => ({ token: null as string | null }));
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
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { withFixtureTypes } = await import("../support/fixture-registry");
  return {
    ...real,
    accessRegistry: defineAccessRegistry(withFixtureTypes(real.accessRegistry)),
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { eraseNeverShared, handOver } = await import("@/lib/access/hand-over");
const { openThing } = await import("@/lib/access/load");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { visibleIds } = await import("@/lib/access/pointing");
const { accessRegistry } = await import("@/lib/access/registry");
const { fromPrisma } = await import("@/lib/platform-client/core/access-list");
const { __clearAccessCacheForTests, callerOfPerson } =
  await import("@/lib/platform/access");
const { __clearGateCacheForTests } = await import("@/lib/platform-access");
const { __clearIntrospectionCacheForTests } = await import("@/lib/auth");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { accessReconcileJob } = await import("@/server/jobs/access-reconcile");
const { deleteOrganisation } =
  await import("@/server/services/platform-delete");
const { deletePerson, PERSON_EXECUTORS, PERSON_PLAN } =
  await import("@/server/services/platform-delete-member");
const access = await import("@/app/api/access/[...path]/route");
const service = await import("@/app/api/platform/access/[...path]/route");

const DAY = 86_400_000;
const FIXTURES = Object.keys(FIXTURE_TABLES) as FixtureType[];

/** What a Lab adds to the plan of the person deletion for a type of its own. */
function planLines(type: FixtureType) {
  const table = FIXTURE_TABLES[type];
  const line = { table, column: "ownerUserId", scope: "the fixture" };
  PERSON_EXECUTORS[`${table}_private`] = (tx, { soleUses, ...who }) =>
    eraseNeverShared(
      fromPrisma(tx),
      { ...who, type: type as AccessType },
      soleUses,
    );
  PERSON_EXECUTORS[`${table}_shared`] = (
    tx,
    { organisationId, userId, toUserId, soleUses },
  ) =>
    handOver(fromPrisma(tx), {
      organisationId,
      type: type as AccessType,
      fromUserId: userId,
      toUserId,
      everSharedOnly: true,
      soleUses,
    });
  return [
    { ...line, id: `${table}_private`, treatment: "delete_rows" as const },
    { ...line, id: `${table}_shared`, treatment: "reassign" as const },
  ];
}

interface Seed {
  /** `null`: a row of the catalogue. */
  organisationId?: string | null;
  ownerUserId?: string | null;
  title?: string;
  entries?: [principal: string, level: StoredLevel][];
  deletedAt?: Date;
  purgeAfter?: Date;
}
interface Answer {
  status: number;
  text: string;
  code: string | undefined;
  data: Record<string, unknown>;
}

describe.skipIf(!url)("rows of a catalogue and things that are kept", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, admin] = [randomUUID(), randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;
  const world = accessWorld(() => org.id);
  let written: string[] = [];

  const read = async (response: Response): Promise<Answer> => {
    const text = await response.text();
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
  /** A page of this Lab in the browser of a person. */
  const as =
    (userId: string) =>
    async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      body?: unknown,
    ) => {
      h.token = world.tokenOf(userId);
      return read(
        await access[method](
          new Request(`${APP}/api/access/${path}`, {
            method,
            headers: { "sec-fetch-site": "same-origin" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          {
            params: Promise.resolve({ path: path.split("?")[0]!.split("/") }),
          },
        ),
      );
    };
  const callerOf = async (userId: string) =>
    (await callerOfPerson(org.id, userId)) as Caller;

  async function seed(type: FixtureType, one: Seed = {}): Promise<string> {
    const id = randomUUID();
    const organisationId =
      one.organisationId === undefined ? org.id : one.organisationId;
    const ownerUserId =
      organisationId === null ? null : (one.ownerUserId ?? anna);
    const entries = one.entries ?? [];
    const listed = accessRegistry.types[type as AccessType];
    const row: Record<string, unknown> = {
      id,
      organisationId,
      ownerUserId,
      createdBy: anna,
      accessKeys:
        ownerUserId === null
          ? []
          : accessKeysOf({
              ownerUserId,
              managedBy: null,
              entries: entries.map(([principal, level]) => ({
                principal,
                level,
              })) as never,
            }),
      firstSharedAt: entries.length > 0 ? new Date() : null,
      deletedAt: one.deletedAt ?? null,
      deletedBy: one.deletedAt === undefined ? null : ownerUserId,
      purgeAfter: one.purgeAfter ?? null,
      updatedAt: new Date(),
      title: listed.titleColumn === null ? null : (one.title ?? "A title"),
    };
    const names = Object.keys(row);
    await client.query(
      `INSERT INTO "${FIXTURE_TABLES[type]}" (${names.map((name) => `"${name}"`).join(", ")})
       VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
      Object.values(row),
    );
    if (listed.titleColumn === null)
      await client.query(nameCourse, [id, one.title ?? "A title"]);
    for (const [principal, level] of entries)
      await seedEntry(client, org, type, id, principal, level, anna);
    return id;
  }
  const catalogueCourse = (title = "Everybody may take this") =>
    seed("course", { organisationId: null, title });
  /** The whole row, and `xmin`: nobody wrote it, not even the same values. */
  const rowOf = async (type: FixtureType, id: string) =>
    (
      await client.query<Record<string, unknown>>(
        `SELECT *, xmin::text AS written FROM "${FIXTURE_TABLES[type]}" WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const entriesOf = async (id: string) =>
    (
      await client.query(`SELECT 1 FROM access_entries WHERE object_id = $1`, [
        id,
      ])
    ).rowCount;

  const clean = async () => {
    for (const table of Object.values(FIXTURE_TABLES))
      await client.query(`DELETE FROM "${table}"`);
    await client.query(
      `DELETE FROM access_entries WHERE object_type = ANY($1)`,
      [FIXTURES],
    );
  };

  beforeAll(async () => {
    await client.connect();
    await client.query(dropFixtureTables());
    await client.query(createFixtureTables());
    // In front of the lines about the lists, as the ones of the template are.
    (PERSON_PLAN as unknown[]).unshift(...FIXTURES.flatMap(planLines));
  });
  beforeEach(async () => {
    org = await seedOrg(client);
    other = await seedOrg(client);
    world.people = new Map([
      [anna, {}],
      [ben, {}],
      [admin, { admin: true }],
    ]);
    world.platform = "ok";
    Object.assign(titles, { asked: [], fails: null });
    written = [];
    vi.stubGlobal("fetch", world.fetch);
    for (const method of ["info", "warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation((...all) => {
        written.push(JSON.stringify(all));
      });
    __clearAccessCacheForTests();
    __clearGateCacheForTests();
    __clearIntrospectionCacheForTests();
    __resetOboDoorForTests();
    forgetMaintenance();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await clean();
    await dropOrg(client, org);
    await dropOrg(client, other);
  });
  afterAll(async () => {
    await client.query(dropFixtureTables());
    await client.end();
    await db.$disconnect();
  });

  describe("a row of the catalogue has no access list", () => {
    const patch = { expectedVersion: 1, set: [] as object[] };
    it.each([
      ["the dialog", "GET", (id: string) => `course/${id}`, undefined],
      [
        "the dialog with a way in",
        "GET",
        (id: string) => `course/${id}?via=examplelab/note/1&al=x`,
        undefined,
      ],
      ["sharing it", "PUT", (id: string) => `course/${id}`, patch],
      [
        "a look at a change",
        "POST",
        (id: string) => `course/${id}/preview`,
        patch,
      ],
      [
        "asking for access",
        "POST",
        (id: string) => `course/${id}/requests`,
        { level: "see" },
      ],
      ["deleting it", "POST", (id: string) => `course/${id}/trash`, {}],
      [
        "restoring it",
        "POST",
        (id: string) => `trash/course/${id}/restore`,
        {},
      ],
      ["erasing it", "POST", (id: string) => `trash/course/${id}/purge`, {}],
    ] as const)(
      "%s: the same 404 as for an id nobody knows",
      async (_name, method, path, body) => {
        const id = await catalogueCourse();
        const before = await rowOf("course", id);
        const sent =
          body === patch
            ? { ...patch, set: [{ principal: `user:${ben}`, level: "see" }] }
            : body;
        for (const userId of [anna, admin]) {
          const answer = await as(userId)(method, path(id), sent);
          const unknown = await as(userId)(method, path(randomUUID()), sent);
          expect(answer.status).toBe(404);
          expect(answer.text).toBe(unknown.text);
        }
        expect(await rowOf("course", id)).toEqual(before);
        expect(await entriesOf(id)).toBe(0);
        expect(titles.asked.flat()).not.toContain(id);
      },
    );

    it("an admin who takes it away in an emergency hears what he hears for every id, and nothing changes", async () => {
      const id = await catalogueCourse();
      const before = await rowOf("course", id);
      const take = (one: string) =>
        as(admin)("POST", `course/${one}/emergency-unshare`, {
          organisationWide: true,
        });
      const answer = await take(id);
      expect(answer.status).toBe(200);
      expect(answer.text).toBe((await take(randomUUID())).text);
      expect(await rowOf("course", id)).toEqual(before);
    });

    it("another product hears nothing of it, not even that it exists", async () => {
      const id = await catalogueCourse();
      const own = await seed("course", {
        entries: [[`user:${ben}`, "use"]],
      });
      const ask = async (usedBy: string) => {
        const token = signToken({
          aud: "examplelab",
          cp: "leadlab",
          org: org.id,
        });
        return read(
          await service.POST(
            new Request(`${APP}/api/platform/access/things/summary`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
              body: JSON.stringify({ userId: ben, usedBy: [usedBy] }),
            }),
            { params: Promise.resolve({ path: ["things", "summary"] }) },
          ),
        );
      };
      const name = (one: string) => `thing:examplelab/course/${one}`;
      const unknown = randomUUID();
      const about = await ask(name(id));
      expect(about.status).toBe(200);
      expect(about.text.replaceAll(id, "<id>")).toBe(
        (await ask(name(unknown))).text.replaceAll(unknown, "<id>"),
      );
      // The question itself works: a listed course is answered differently.
      expect((await ask(name(own))).text.replaceAll(own, "<id>")).not.toBe(
        about.text.replaceAll(id, "<id>"),
      );
    });

    it("nobody has a level on it, and no filter finds it", async () => {
      const id = await catalogueCourse();
      const own = await seed("course");
      for (const userId of [anna, admin]) {
        const caller = await callerOf(userId);
        expect(
          await withAccessTx((sql) =>
            openThing(sql, caller, "course" as AccessType, id),
          ),
        ).toBeNull();
        expect(await visibleIds(caller, "course" as AccessType, [id])).toEqual(
          new Set(),
        );
        const { columns } = accessRegistry.types["course" as AccessType];
        const filter = sqlAccess(org.id, caller, "see", {
          alias: "c",
          columns,
          firstParam: 1,
        });
        const { rows } = await client.query<{ id: string }>(
          `SELECT c.id FROM "${FIXTURE_TABLES.course}" c WHERE ${filter.text}`,
          filter.params as unknown[],
        );
        expect(rows.map((row) => row.id)).toEqual(userId === anna ? [own] : []);
      }
    });

    it("the Lab reads it with a condition of its own, and that finds no course of an organisation", async () => {
      const id = await catalogueCourse();
      await seed("course", { entries: [[`org:${org.id}`, "use"]] });
      await seed("course", { organisationId: other.id });
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM "${FIXTURE_TABLES.course}" WHERE "organisationId" IS NULL`,
      );
      expect(rows.map((row) => row.id)).toEqual([id]);
    });
  });

  describe("the nights leave a row of the catalogue alone", () => {
    const night = (at = new Date()) => ({
      keys: () => accessReconcileJob(at),
      purge: () => accessPurgeJob(at),
    });

    it("no key, no report, no write", async () => {
      const id = await catalogueCourse();
      const before = await rowOf("course", id);
      const { complete, reason, counts } = await night().keys();
      expect([complete, reason]).toEqual([undefined, undefined]);
      expect(counts).toMatchObject({ repaired: 0, owner_problems: 0 });
      expect(await rowOf("course", id)).toEqual(before);
    });

    it("a date on it erases nothing, and the due course beside it goes", async () => {
      const old = { deletedAt: new Date(0), purgeAfter: new Date(DAY) };
      const id = await seed("course", { organisationId: null, ...old });
      const due = await seed("course", old);
      const before = await rowOf("course", id);
      expect((await night().purge()).counts).toMatchObject({
        purged: 1,
        skipped: 0,
      });
      expect(await rowOf("course", due)).toBeUndefined();
      expect(await rowOf("course", id)).toEqual(before);
    });

    it("attack: an entry somebody wrote for it by hand opens nothing and is gone after a night", async () => {
      const id = await catalogueCourse();
      const before = await rowOf("course", id);
      await seedEntry(client, org, "course", id, `user:${ben}`, "change");
      expect((await as(ben)("GET", `course/${id}`)).status).toBe(404);
      await night().keys();
      expect(await entriesOf(id)).toBe(0);
      expect(await rowOf("course", id)).toEqual(before);
      expect((await night().keys()).complete).toBeUndefined();
    });
  });

  describe("the database holds both sides apart", () => {
    const table = `"${FIXTURE_TABLES.course}"`;
    const NO_LIST = /catalogue_has_no_list/;
    const NO_CHANGE =
      /does not change between an organisation and the catalogue/;

    it.each([
      ["as it is", `"organisationId" = NULL`],
      [
        "with its owner and its list emptied in the same statement",
        `"organisationId" = NULL, "ownerUserId" = NULL, "managedBy" = NULL, "accessKeys" = '{}', "firstSharedAt" = NULL`,
      ],
    ])(
      "attack: a course of an organisation cannot become everybody's, %s",
      async (_name, set) => {
        const id = await seed("course", { title: "Only for us" });
        const before = await rowOf("course", id);
        await expect(
          client.query(`UPDATE ${table} SET ${set} WHERE id = $1`, [id]),
        ).rejects.toThrow(NO_CHANGE);
        expect(await rowOf("course", id)).toEqual(before);
      },
    );

    it("attack: nor when its organisation is deleted and the foreign key only empties the column", async () => {
      const id = await seed("course", { title: "Only for us" });
      await client.query("BEGIN");
      try {
        await client.query(
          `ALTER TABLE ${table} DROP CONSTRAINT "${FIXTURE_TABLES.course}_organisation",
             ADD FOREIGN KEY ("organisationId") REFERENCES organisations (id) ON DELETE SET NULL`,
        );
        await expect(
          client.query(`DELETE FROM organisations WHERE id = $1`, [org.id]),
        ).rejects.toThrow(NO_CHANGE);
      } finally {
        await client.query("ROLLBACK");
      }
      expect((await rowOf("course", id))?.organisationId).toBe(org.id);
    });

    it("a course of the catalogue cannot be taken by one organisation", async () => {
      const id = await catalogueCourse();
      await expect(
        client.query(
          `UPDATE ${table} SET "organisationId" = $2 WHERE id = $1`,
          [id, org.id],
        ),
      ).rejects.toThrow(NO_CHANGE);
    });

    it.each([
      ["an owner", `"ownerUserId" = gen_random_uuid()::text`],
      ["a place", `"managedBy" = 'group:product-admins:examplelab:x'`],
      ["a list", `"ownerUserId" = 'x', "accessKeys" = ARRAY['org:x=see']`],
    ])("a course of the catalogue never gets %s", async (_name, set) => {
      const id = await catalogueCourse();
      await expect(
        client.query(`UPDATE ${table} SET ${set} WHERE id = $1`, [id]),
      ).rejects.toThrow(NO_LIST);
    });

    it("nor is it created with one", async () => {
      await expect(
        client.query(
          `INSERT INTO ${table} (id, "ownerUserId", "updatedAt") VALUES ('x', $1, now())`,
          [anna],
        ),
      ).rejects.toThrow(NO_LIST);
    });

    it("everything else on both sides can still be changed", async () => {
      const [free, own] = [await catalogueCourse(), await seed("course")];
      const done = await client.query(
        `UPDATE ${table} SET body = 'New', "organisationId" = "organisationId", "createdBy" = NULL WHERE id = ANY($1)`,
        [[free, own]],
      );
      expect(done.rowCount).toBe(2);
    });
  });

  describe("a title that stands in another table", () => {
    const secret = "Merger with Contoso";

    it("is shown to who sees the course, in the dialog and in the trash", async () => {
      const id = await seed("course", {
        title: secret,
        entries: [[`user:${ben}`, "see"]],
      });
      for (const userId of [anna, ben]) {
        const answer = await as(userId)("GET", `course/${id}`);
        expect(answer.status).toBe(200);
        expect(answer.text).toContain(secret);
      }
      expect((await as(anna)("POST", `course/${id}/trash`, {})).status).toBe(
        200,
      );
      expect((await as(anna)("GET", "trash?type=course")).text).toContain(
        secret,
      );
      expect((await as(ben)("GET", "trash?type=course")).text).not.toContain(
        secret,
      );
    });

    it("the trash asks once for a page, and only for what this person sees", async () => {
      const old = {
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + DAY),
      };
      const mine = [await seed("course", old), await seed("course", old)];
      await seed("course", { ...old, ownerUserId: ben, title: secret });
      const { text, data } = await as(anna)("GET", "trash?type=course");
      expect(data.items).toHaveLength(2);
      expect(text).not.toContain(secret);
      expect(titles.asked.map((ids) => [...ids].sort())).toEqual([mine.sort()]);
    });

    it("attack: nobody else learns it or that the course exists, also while the titles cannot be read", async () => {
      const id = await seed("course", { title: secret });
      const unknown = await as(ben)("GET", `course/${randomUUID()}`);
      for (const fails of [null, `no title for "${secret}"`]) {
        titles.fails = fails;
        for (const userId of [ben, admin]) {
          const answer = await as(userId)("GET", `course/${id}`);
          expect(answer.status).toBe(404);
          expect(answer.text).toBe(unknown.text);
        }
      }
      expect(titles.asked.flat()).not.toContain(id);
    });

    it("cannot be read: 503 for who sees the course, and no word of the error, neither in the answer nor in the log", async () => {
      const id = await seed("course", { title: secret });
      titles.fails = `no title for "${secret}"`;
      const dialog = await as(anna)("GET", `course/${id}`);
      expect(dialog.status).toBe(503);
      titles.fails = null;
      await as(anna)("POST", `course/${id}/trash`, {});
      titles.fails = `no title for "${secret}"`;
      const trash = await as(anna)("GET", "trash?type=course");
      expect(trash.status).toBe(503);
      expect(`${dialog.text}${trash.text}${written.join("")}`).not.toContain(
        secret,
      );
    });
  });

  describe("what the law keeps", () => {
    it("a document without a trash: the dialog offers none, and deleting it is refused with a clear code", async () => {
      const id = await seed("kept_document", {
        entries: [[`user:${ben}`, "change"]],
      });
      const { data } = await as(anna)("GET", `kept_document/${id}`);
      expect(data.actions).toMatchObject({ trash: false, purge: false });
      const before = await rowOf("kept_document", id);
      for (const userId of [anna, ben]) {
        const answer = await as(userId)(
          "POST",
          `kept_document/${id}/trash`,
          {},
        );
        expect([answer.status, answer.code]).toEqual([409, "NOT_TRASHABLE"]);
      }
      const purge = await as(anna)(
        "POST",
        `trash/kept_document/${id}/purge`,
        {},
      );
      expect([purge.status, purge.code]).toEqual([409, "NOT_IN_TRASH"]);
      expect(await rowOf("kept_document", id)).toEqual(before);
    });

    it("who does not see the document hears 404, not that it is kept", async () => {
      const id = await seed("kept_document");
      for (const path of [
        (one: string) => `kept_document/${one}/trash`,
        (one: string) => `trash/kept_document/${one}/purge`,
      ]) {
        const answer = await as(ben)("POST", path(id), {});
        expect(answer.status).toBe(404);
        expect(answer.text).toBe(
          (await as(ben)("POST", path(randomUUID()), {})).text,
        );
      }
    });

    it("a course with a trash: no date in the answer or in the trash, never erased by a click, and it can come back", async () => {
      const id = await seed("kept_course", { title: "Fire safety" });
      const deleted = await as(anna)("POST", `kept_course/${id}/trash`, {});
      expect(deleted.status).toBe(200);
      expect(deleted.data.purgeAfter).toBeNull();
      const { data } = await as(anna)("GET", "trash?type=kept_course");
      expect(data.items).toMatchObject([
        {
          title: "Fire safety",
          kept: true,
          purgeAfter: null,
          waitsForOwner: false,
          canPurge: false,
          canRestore: true,
        },
      ]);
      const purge = await as(anna)("POST", `trash/kept_course/${id}/purge`, {
        confirm: true,
      });
      expect([purge.status, purge.code]).toEqual([409, "MUST_KEEP"]);
      const back = await as(anna)(
        "POST",
        `trash/kept_course/${id}/restore`,
        {},
      );
      expect(back.status).toBe(200);
      expect((await rowOf("kept_course", id))?.deletedAt).toBeNull();
    });

    it("a thing that is not kept has its date", async () => {
      const id = await seed("course");
      const deleted = await as(anna)("POST", `course/${id}/trash`, {});
      expect(deleted.data.purgeAfter).toEqual(expect.any(String));
      const { data } = await as(anna)("GET", "trash?type=course");
      expect((data.items as object[])[0]).not.toHaveProperty("kept");
      expect((data.items as object[])[0]).toMatchObject({
        purgeAfter: deleted.data.purgeAfter,
      });
    });

    it("the night when it is due: it stays and is counted", async () => {
      const old = { deletedAt: new Date(0), purgeAfter: new Date(DAY) };
      const id = await seed("kept_course", old);
      expect((await accessPurgeJob(new Date())).counts).toMatchObject({
        purged: 0,
        skipped: 1,
      });
      expect(await rowOf("kept_course", id)).toBeDefined();
    });

    it("attack: the product cannot erase it as expired either", async () => {
      const id = await seed("kept_document");
      await expect(
        withAccessTx((sql) =>
          writeAccess(sql, accessRegistry, {
            ref: { type: "kept_document", id, organisationId: org.id },
            caller: {
              system: true,
              organisationId: org.id,
              service: "product-sync",
            },
            op: "purge",
            reason: "expired",
          }),
        ),
      ).rejects.toThrow("Only a type that declares it");
      expect(await rowOf("kept_document", id)).toBeDefined();
    });

    it("the erasure of a person leaves it with the successor, seen by others or not, and takes his other private things", async () => {
      const kept = [
        ["kept_document", await seed("kept_document")],
        [
          "kept_document",
          await seed("kept_document", { entries: [[`user:${ben}`, "see"]] }),
        ],
        [
          "kept_course",
          await seed("kept_course", {
            deletedAt: new Date(),
            purgeAfter: new Date(Date.now() + DAY),
          }),
        ],
      ] as const;
      const course = await seed("course");
      const free = await catalogueCourse();
      const before = await rowOf("course", free);

      const answer = await deletePerson(org.id, anna, ben, randomUUID());
      expect(answer.failures).toEqual([]);
      for (const [type, id] of kept) {
        const row = await rowOf(type, id);
        expect(row).toMatchObject({ ownerUserId: ben, managedBy: null });
        expect(row?.accessKeys).toEqual([`user:${ben}=own`]);
      }
      expect(await rowOf("course", course)).toBeUndefined();
      expect(await rowOf("course", free)).toEqual(before);
    });

    it("the erasure of the organisation takes it, and leaves the catalogue and the other organisation", async () => {
      const kept = [
        ["kept_document", await seed("kept_document")],
        ["kept_course", await seed("kept_course")],
      ] as const;
      const free = await catalogueCourse();
      const foreign = await seed("kept_document", { organisationId: other.id });
      const answer = await deleteOrganisation(org.id, randomUUID());
      expect(answer.failures).toEqual([]);
      for (const [type, id] of kept)
        expect(await rowOf(type, id)).toBeUndefined();
      expect(await rowOf("course", free)).toBeDefined();
      expect(await rowOf("kept_document", foreign)).toBeDefined();
    });
  });
});

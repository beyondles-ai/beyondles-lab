import { randomUUID } from "node:crypto";

import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  Caller,
  StoredLevel,
} from "@/lib/platform-client/core/access-list";

import { probePointing, type PointingProbe } from "../support/pointing-probe";
import { actorOf, companyKeyActor, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Own rows that point at a thing with an access list (src/lib/access/pointing.ts),
 * on real rows. The template has no such table, so the test makes one, the way a
 * Lab would: a person's bookmarks, each with the id and a copy of the title.
 */
vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { blankHidden, filterId, requirePointable, visibleIds } =
  await import("@/lib/access/pointing");

interface Bookmark {
  id: string;
  noteId: string | null;
  noteTitle: string | null;
  text: string;
}

describe.skipIf(!url)("own rows that point at a thing", () => {
  const client = new Client({ connectionString: url });
  const table = `bookmarks_${randomUUID().replaceAll("-", "")}`;
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;

  const callerOf = async (userId: string, organisationId = org.id) =>
    (await actorOf(organisationId, { userId })).caller;
  const add = (seed: Parameters<typeof seedThing>[2] = {}) =>
    seedThing(client, org, { ownerUserId: anna, ...seed });
  const forBen = (level: StoredLevel): [string, StoredLevel][] => [
    [`user:${ben}`, level],
  ];

  /** What a service of a Lab does, with the four functions. */
  async function point(caller: Caller, id: string, noteId: string) {
    await withAccessTx(async (sql) => {
      await requirePointable(sql, caller, "note", noteId);
      await sql.query(
        `INSERT INTO ${table} (id, owner, note_id, note_title, text)
         SELECT $1, $2, n.id, n.title, 'mine' FROM notes n WHERE n.id = $3
         ON CONFLICT (id) DO UPDATE SET note_id = excluded.note_id, note_title = excluded.note_title`,
        [id, caller.personUserId, noteId],
      );
    });
  }
  const stored = async (caller: Caller): Promise<Bookmark[]> =>
    (
      await client.query(
        `SELECT id, note_id AS "noteId", note_title AS "noteTitle", text FROM ${table} WHERE owner = $1 ORDER BY id`,
        [caller.personUserId],
      )
    ).rows;
  async function list(caller: Caller, noteId?: string) {
    const only =
      noteId === undefined ? null : await filterId(caller, "note", noteId);
    if (noteId !== undefined && only === null) return [];
    const rows = (await stored(caller)).filter(
      (row) => only === null || row.noteId === only,
    );
    const visible = await visibleIds(
      caller,
      "note",
      rows.map((row) => row.noteId),
    );
    return blankHidden(rows, "noteId", visible, ["noteTitle"]);
  }

  async function setList(id: string, entries: [string, StoredLevel][]) {
    await client.query(`DELETE FROM access_entries WHERE object_id = $1`, [id]);
    for (const [principal, level] of entries)
      await client.query(
        `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level, granted_by) VALUES ($1, 'note', $2, $3, $4, $5)`,
        [org.id, id, principal, level, anna],
      );
    await client.query(`UPDATE notes SET "accessKeys" = $2 WHERE id = $1`, [
      id,
      [`user:${anna}=own`, ...entries.map(([who, level]) => `${who}=${level}`)],
    ]);
  }

  /** The probe over the service above. `over` breaks one part of it. */
  function probe(caller: Caller, over: Partial<PointingProbe> = {}) {
    const row = randomUUID();
    return probePointing({
      words: ["Merger with Contoso"],
      share: async (id) => {
        if (id === undefined)
          return add({ title: "Merger with Contoso", entries: forBen("see") });
        await setList(id, forBen("see"));
        return id;
      },
      point: (id) => point(caller, row, id),
      read: () => list(caller),
      filter: (id) => list(caller, id),
      unshare: (id) => setList(id, []),
      trash: (id) =>
        client.query(`UPDATE notes SET "deletedAt" = now() WHERE id = $1`, [
          id,
        ]),
      erase: (id) => client.query(`DELETE FROM notes WHERE id = $1`, [id]),
      ...over,
    });
  }

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
    await client.query(
      `CREATE TABLE ${table} (id text PRIMARY KEY, owner text NOT NULL,
         note_id text REFERENCES notes(id) ON DELETE SET NULL, note_title text, text text NOT NULL)`,
    );
  });
  afterEach(async () => {
    await client.query(`DELETE FROM ${table}`);
    for (const name of ["note_sections", "notes"])
      await client.query(`DELETE FROM ${name} WHERE "organisationId" = $1`, [
        org.id,
      ]);
    await client.query(
      `DELETE FROM access_entries WHERE organisation_id = $1`,
      [org.id],
    );
  });
  afterAll(async () => {
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  describe("the probe", () => {
    it("finds nothing: narrowed, in the trash and erased read the same, and shared again it is back", async () => {
      expect(await probe(await callerOf(ben))).toEqual([]);
    });

    it("finds an id that stays in the answer", async () => {
      const caller = await callerOf(ben);
      const problems = await probe(caller, { read: () => stored(caller) });
      expect(problems).toContainEqual(
        expect.stringMatching(/narrowed.* the id/),
      );
      expect(problems).toContainEqual(
        expect.stringMatching(/in the trash.* the id/),
      );
    });

    it("finds a copied title, also when it stays the same in all three", async () => {
      const caller = await callerOf(ben);
      const read = async () => {
        const rows = await stored(caller);
        const ids = rows.map((row) => row.noteId);
        return blankHidden(
          rows,
          "noteId",
          await visibleIds(caller, "note", ids),
        );
      };
      expect(await probe(caller, { read })).toEqual(
        expect.arrayContaining([expect.stringMatching(/erased.*word 1/)]),
      );
    });

    it("finds a mark that says there is something hidden", async () => {
      const caller = await callerOf(ben);
      const read = async () => {
        const all = await stored(caller);
        return (await list(caller)).map((row, at) => ({
          ...row,
          hidden: row.noteId === null && all[at]?.noteId !== null,
        }));
      };
      expect(await probe(caller, { read })).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/"narrowed" and "erased" differ/),
        ]),
      );
    });

    it("finds a filter that answers differently for a hidden id", async () => {
      const caller = await callerOf(ben);
      const filter = async (id: string) =>
        (await stored(caller)).filter((row) => row.noteId === id).length;
      expect(await probe(caller, { filter })).toContainEqual(
        expect.stringContaining("filter"),
      );
    });

    it("finds a door that points at a hidden thing", async () => {
      const caller = await callerOf(ben);
      const open = (id: string) =>
        client
          .query(
            `INSERT INTO ${table} (id, owner, note_id, text) SELECT $1, $2, n.id, 'x' FROM notes n WHERE n.id = $3`,
            [randomUUID(), ben, id],
          )
          .then(({ rowCount }) => rowCount);
      expect(await probe(caller, { point: open })).toContainEqual(
        expect.stringContaining("pointing"),
      );
    });

    it("says so when it proved nothing", async () => {
      const caller = await callerOf(ben);
      expect(await probe(caller, { read: async () => [] })).toEqual([
        expect.stringContaining("proves nothing"),
      ]);
    });
  });

  describe("visibleIds and blankHidden", () => {
    it("keeps 1,500 rows in their order, and hides in the right ones", async () => {
      const seen = await add({ entries: forBen("see") });
      const hidden = await add();
      const rows = Array.from({ length: 1_500 }, (_, at) => ({
        at,
        noteId: [seen, hidden, null, randomUUID()][at % 4] ?? null,
      }));
      const before = structuredClone(rows);
      const visible = await visibleIds(
        await callerOf(ben),
        "note",
        rows.map((row) => row.noteId),
      );
      expect([...visible]).toEqual([seen]);
      const told = blankHidden(rows, "noteId", visible);
      expect(told).toEqual(
        rows.map(({ at }) => ({ at, noteId: at % 4 === 0 ? seen : null })),
      );
      expect(rows).toEqual(before);
    });

    it("leaves out what the caller only sees when the function asks for use", async () => {
      const see = await add({ entries: forBen("see") });
      const use = await add({ entries: forBen("use") });
      const caller = await callerOf(ben);
      expect([
        ...(await visibleIds(caller, "note", [see, use], "use")),
      ]).toEqual([use]);
      expect((await visibleIds(caller, "note", [see, use])).size).toBe(2);
    });

    it("hides trash, lock, a part of a hidden parent and another organisation", async () => {
      const caller = await callerOf(ben);
      const entries = forBen("change");
      const trashed = await add({ entries, deletedAt: new Date() });
      const locked = await add({ entries, lockedAt: new Date() });
      const open = await add({ entries });
      expect([
        ...(await visibleIds(caller, "note", [trashed, locked, open])),
      ]).toEqual([open]);
      const inTrash = await add({ ownerUserId: null, noteId: trashed });
      const inside = await add({ ownerUserId: null, noteId: open });
      expect([
        ...(await visibleIds(caller, "note_section", [inTrash, inside])),
      ]).toEqual([inside]);
      expect(
        (await visibleIds(await callerOf(ben, other.id), "note", [open])).size,
      ).toBe(0);
    });

    it("a key of the company sees no more than its list", async () => {
      const [note, open] = [
        await add(),
        await add({ entries: [[`org:${org.id}`, "see"]] }),
      ];
      const { caller } = companyKeyActor(org.id);
      expect([...(await visibleIds(caller, "note", [note, open]))]).toEqual([
        open,
      ]);
    });
  });

  it("a list of ids loses only what is hidden, and has no words beside it", async () => {
    const rows = [{ ids: ["a", "b"], title: "Secret" }];
    const visible = new Set(["b"]);
    expect(blankHidden(rows, "ids", visible)).toEqual([
      { ids: ["b"], title: "Secret" },
    ]);
    expect(() => blankHidden(rows, "ids", visible, ["title"])).toThrow(
      /list of ids/,
    );
  });

  it("a filter with a hidden, an invented or an impossible id gives the same", async () => {
    const caller = await callerOf(ben);
    const seen = await add({ entries: forBen("see") });
    expect(await filterId(caller, "note", seen)).toBe(seen);
    for (const id of [await add(), randomUUID(), "", "a\0b"])
      expect(await filterId(caller, "note", id)).toBeNull();
  });

  describe("requirePointable", () => {
    it("404 for a hidden thing, as for an invented id, and nothing is written", async () => {
      const caller = await callerOf(ben);
      const refused = [];
      for (const id of [await add(), randomUUID()]) {
        const error = await point(caller, randomUUID(), id).catch(
          (one: unknown) => one,
        );
        refused.push(error);
      }
      expect(refused[0]).toMatchObject({
        code: "not_found",
        message: "Not found.",
      });
      expect(refused[1]).toEqual(refused[0]);
      expect(await stored(caller)).toEqual([]);
    });

    it("403 when he sees it and the row needs more", async () => {
      const id = await add({ entries: forBen("see") });
      const caller = await callerOf(ben);
      const ask = (min: "see" | "use") =>
        withAccessTx((sql) => requirePointable(sql, caller, "note", id, min));
      await expect(ask("see")).resolves.toBeUndefined();
      await expect(ask("use")).rejects.toMatchObject({ code: "forbidden" });
    });

    it("404, and no broken save, when the thing is erased at the same moment", async () => {
      const id = await add({ entries: forBen("see") });
      const caller = await callerOf(ben);
      await client.query("BEGIN");
      await client.query(`DELETE FROM notes WHERE id = $1`, [id]);
      const saved = point(caller, randomUUID(), id).catch(
        (error: unknown) => error,
      );
      // It waits for the erasure, so it cannot have answered yet.
      await vi.waitFor(async () => {
        const waiting = await db.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(waiting).toHaveLength(1);
      });
      await client.query("COMMIT");
      expect(await saved).toMatchObject({ code: "not_found" });
      expect(await stored(caller)).toEqual([]);
    });
  });
});

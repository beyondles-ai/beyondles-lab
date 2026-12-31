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
  type Caller,
  type SqlExecutor,
  type StoredLevel,
} from "@/lib/platform-client/core/access-list";

import { actorOf, companyKeyActor, type Who } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedEntry, seedOrg, type SeededOrg } from "./seed";

/**
 * Open to people without an account, right now? The entry on the list and the
 * column of a Lab, on real rows with the real rule (src/lib/access/public-switch.ts,
 * contract 5.5 and 24y.8). The template has no switch, so the test makes two
 * tables the way a Lab would: a show, and episodes that lie in it.
 */
vi.mock("server-only", () => ({}));

const tables = vi.hoisted(() => ({
  shows: "probe_public_shows",
  episodes: "probe_public_episodes",
  /** Set by a test: the column cannot be written. */
  broken: false,
}));

vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const { publicFollows } = await import("@/lib/access/public-follows");
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const setColumn =
    (table: string) => async (sql: SqlExecutor, id: string, on: boolean) => {
      if (tables.broken) throw new Error("the column cannot be written");
      await sql.query(`UPDATE ${table} SET active = $2 WHERE id = $1`, [
        id,
        on,
      ]);
    };
  const show = {
    type: "show" as AccessType,
    level: "use" as const,
    ready: (row: { active: boolean; goesLiveAt: Date | null }, now: Date) =>
      row.active && (row.goesLiveAt === null || row.goesLiveAt <= now),
    setColumn: setColumn(tables.shows),
  };
  const episode = {
    type: "episode" as AccessType,
    level: "see" as const,
    ready: (row: { active: boolean }) => row.active,
    setColumn: setColumn(tables.episodes),
  };
  const defined = defineAccessRegistry({
    productKey: "examplelab",
    adminLikeGroups: real.accessRegistry.adminLikeGroups,
    types: {
      show: {
        table: tables.shows,
        columns: "camel",
        titleColumn: "title",
        usable: true,
        parts: ["episode"],
        allowed: {
          user: "change",
          team: "change",
          org: "change",
          public: "use",
        },
        link: (id) => `/shows/${id}`,
        labels: { en: "Show", de: "Sendung" },
        heldColumn: "heldFor",
        hooks: { onAccessChanged: publicFollows(show) },
      },
      episode: {
        table: tables.episodes,
        columns: "camel",
        titleColumn: "title",
        usable: false,
        parent: {
          type: "show",
          column: "noteId",
          relation: "show",
          required: true,
        },
        allowed: {
          user: "change",
          team: "change",
          org: "change",
          public: "see",
        },
        link: (id) => `/episodes/${id}`,
        labels: { en: "Episode", de: "Folge" },
        hooks: { onAccessChanged: publicFollows(episode) },
      },
    },
  });
  const types = Object.fromEntries(
    Object.entries(defined.types).map(([name, type]) => [name, { ...type }]),
  );
  return {
    ...real,
    accessRegistry: { ...defined, types },
    switches: { show, episode },
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { requireThing } = await import("@/lib/access/load");
const { NotPublicError, openToPublic, publicParts, switchPublic } =
  await import("@/lib/access/public-switch");
const { writeThing } = await import("@/lib/access/write");
const registry = (await import("@/lib/access/registry")) as unknown as {
  accessRegistry: { types: Record<string, Record<string, unknown>> };
  switches: {
    show: import("@/lib/access/public-switch").PublicSwitch<Row>;
    episode: import("@/lib/access/public-switch").PublicSwitch<Row>;
  };
};
const { switches } = registry;
const { types } = registry.accessRegistry;

interface Row {
  id: string;
  organisationId: string;
  title: string;
  active: boolean;
  goesLiveAt: Date | null;
  accessVersion: number;
}
type Kind = "show" | "episode";
interface Seed {
  showId?: string;
  active?: boolean;
  goesLiveAt?: Date;
  entries?: [principal: string, level: StoredLevel][];
  marks?: { deletedAt?: Date; lockedAt?: Date; heldFor?: string };
}

const gone = { code: "not_found", message: "Not found." };
const PUBLIC: [string, StoredLevel] = ["public", "use"];

describe.skipIf(!url)("the public switch", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, cleo, dora] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  let org: SeededOrg;
  let other: SeededOrg;

  const drop = () =>
    client.query(
      `DROP TABLE IF EXISTS ${tables.episodes}; DROP TABLE IF EXISTS ${tables.shows}`,
    );
  beforeAll(async () => {
    await client.connect();
    await drop();
    await client.query(`
      CREATE TABLE ${tables.shows} (LIKE notes INCLUDING DEFAULTS);
      ALTER TABLE ${tables.shows} ADD PRIMARY KEY (id), ADD active boolean NOT NULL DEFAULT false,
        ADD "goesLiveAt" timestamptz, ADD "heldFor" text;
      CREATE TABLE ${tables.episodes} (LIKE note_sections INCLUDING DEFAULTS);
      ALTER TABLE ${tables.episodes} ADD PRIMARY KEY (id), ADD active boolean NOT NULL DEFAULT false,
        ADD "goesLiveAt" timestamptz`);
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(() => {
    tables.broken = false;
  });
  afterEach(() => {
    delete types.show!.sources;
    delete types.show!.usedThings;
  });
  afterAll(async () => {
    await drop();
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  /** A show of Anna: Ben may change it, Cleo uses it, Dora sees nothing. */
  async function add(seed: Seed = {}): Promise<string> {
    const id = randomUUID();
    const kind: Kind = seed.showId === undefined ? "show" : "episode";
    const entries: [string, StoredLevel][] = [
      [`user:${ben}`, "change"],
      [`user:${cleo}`, kind === "show" ? "use" : "see"],
      ...(seed.entries ?? []),
    ];
    const row: Record<string, unknown> = {
      id,
      organisationId: org.id,
      title: "A title",
      body: "A body",
      ownerUserId: anna,
      createdBy: anna,
      inherits: false,
      accessKeys: accessKeysOf({
        ownerUserId: anna,
        managedBy: null,
        entries: entries.map(([principal, level]) => ({
          principal,
          level,
        })) as never,
      }),
      createdAt: new Date(),
      updatedAt: new Date(),
      active: seed.active ?? false,
      goesLiveAt: seed.goesLiveAt ?? null,
      ...seed.marks,
      ...(seed.showId === undefined ? {} : { noteId: seed.showId }),
    };
    const names = Object.keys(row);
    await client.query(
      `INSERT INTO ${tables[`${kind}s`]} (${names.map((name) => `"${name}"`).join(", ")})
       VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
      Object.values(row),
    );
    for (const [principal, level] of entries)
      await seedEntry(client, org, kind, id, principal, level, anna);
    return id;
  }
  const rowOf = async (id: string, kind: Kind = "show"): Promise<Row> =>
    (
      await client.query<Row>(
        `SELECT * FROM ${tables[`${kind}s`]} WHERE id = $1`,
        [id],
      )
    ).rows[0]!;
  const publicOf = async (id: string): Promise<string | null> =>
    (
      await client.query<{ level: string }>(
        `SELECT level FROM access_entries WHERE object_id = $1 AND principal = 'public'`,
        [id],
      )
    ).rows[0]?.level ?? null;
  const mark = (id: string, column: string, value: unknown) =>
    client.query(`UPDATE ${tables.shows} SET "${column}" = $2 WHERE id = $1`, [
      id,
      value,
    ]);
  /** Everything a refusal must leave as it was. */
  const stateOf = async (id: string, kind: Kind = "show") => ({
    row: await rowOf(id, kind),
    entry: await publicOf(id),
    events: (
      await client.query(
        `SELECT count(*)::int AS n FROM access_events WHERE object_id = $1`,
        [id],
      )
    ).rows[0].n as number,
  });

  const callerOf = async (userId: string, over: Partial<Who> = {}) =>
    (await actorOf(org.id, { userId, ...over })).caller;
  /** What a service of a Lab does. */
  const turn = (caller: Caller, id: string, on: boolean, kind: Kind = "show") =>
    withAccessTx(async (sql) => {
      const opened = await requireThing(
        sql,
        caller,
        kind as AccessType,
        id,
        "see",
      );
      return switchPublic(sql, caller, opened, switches[kind], on);
    });
  /** The same with something that happens after the thing was opened. */
  const turnAfter = (
    caller: Caller,
    id: string,
    on: boolean,
    between: () => Promise<unknown>,
    kind: Kind = "show",
  ) =>
    withAccessTx(async (sql) => {
      const opened = await requireThing(
        sql,
        caller,
        kind as AccessType,
        id,
        "see",
      );
      await between();
      return switchPublic(sql, caller, opened, switches[kind], on);
    });
  /** The dialog. */
  const dialog = async (
    caller: Caller,
    id: string,
    level: "see" | "use" | null,
    kind: Kind = "show",
  ) => {
    const { accessVersion } = await rowOf(id, kind);
    return withAccessTx((sql) =>
      writeThing(sql, {
        ref: { type: kind, id, organisationId: org.id },
        caller,
        op: "patch",
        patch: { expectedVersion: accessVersion, public: level },
        checked: new Map(),
      }),
    );
  };
  /** The public page. */
  const page = async (id: string, kind: Kind = "show", now?: Date) => {
    const row = await rowOf(id, kind);
    return withAccessTx((sql) =>
      openToPublic(sql, row.organisationId, row, switches[kind], now),
    );
  };

  describe("switching on for the first time", () => {
    it("the owner at the screen: the entry and the column, and the page is open", async () => {
      const id = await add();
      expect(await page(id)).toBe(false);
      expect(await turn(await callerOf(anna), id, true)).toEqual({
        state: "on",
      });
      expect((await rowOf(id)).active).toBe(true);
      expect(await publicOf(id)).toBe("use");
      expect(await page(id)).toBe(true);
    });

    it("raises an entry that is not enough for this page", async () => {
      const id = await add({ entries: [["public", "see"]], active: true });
      expect(await page(id)).toBe(false);
      await expect(turn(await callerOf(ben), id, true)).rejects.toBeInstanceOf(
        NotPublicError,
      );
      await turn(await callerOf(anna), id, true);
      expect(await publicOf(id)).toBe("use");
      expect(await page(id)).toBe(true);
    });

    it("ATTACK: the owner through a chat, a personal key or a run: 403, nothing written", async () => {
      const id = await add();
      const before = await stateOf(id);
      const chat = await callerOf(anna, { mode: "token" });
      for (const caller of [
        chat,
        await callerOf(anna, { mode: "key" }),
        { ...chat, callerKind: "run" as const },
      ]) {
        await expect(turn(caller, id, true)).rejects.toMatchObject({
          code: "forbidden",
        });
        expect(await stateOf(id)).toEqual(before);
      }
    });

    it("an editor at the screen: 409 not public, nothing written", async () => {
      const id = await add();
      const before = await stateOf(id);
      const refusal = await turn(await callerOf(ben), id, true).catch(
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(NotPublicError);
      expect(refusal).toMatchObject({ code: "conflict" });
      expect(String(refusal)).not.toMatch(/A title|user:|anna/i);
      expect(String(refusal)).not.toContain(anna);
      expect(await stateOf(id)).toEqual(before);
    });

    it("an admin of the Lab who stands on no list: not found", async () => {
      const id = await add();
      const before = await stateOf(id);
      await expect(
        turn(await callerOf(dora, { admin: true }), id, true),
      ).rejects.toMatchObject(gone);
      expect(await stateOf(id)).toEqual(before);
    });

    it("the column cannot be written: no entry either", async () => {
      const id = await add();
      const before = await stateOf(id);
      tables.broken = true;
      await expect(turn(await callerOf(anna), id, true)).rejects.toThrow(
        "the column cannot be written",
      );
      expect(await stateOf(id)).toEqual(before);
    });

    it("somebody was asked and has not agreed: waiting, no entry, the column stays off", async () => {
      // The show plays the music of a show of Ben. Anna may use that one, but it is not hers to open.
      const bens = await add({ entries: [[`user:${anna}`, "use"]] });
      await client.query(
        `UPDATE ${tables.shows} SET "ownerUserId" = $2, "accessKeys" = $3 WHERE id = $1`,
        [bens, ben, [`user:${ben}=own`, `user:${anna}=use`]],
      );
      const id = await add();
      types.show!.usedThings = async (
        _sql: SqlExecutor,
        ref: { id: string },
      ) =>
        ref.id === id
          ? [{ product: "examplelab", type: "show", id: bens, slot: "music" }]
          : [];
      expect(await turn(await callerOf(anna), id, true)).toEqual({
        state: "waiting",
      });
      expect((await rowOf(id)).active).toBe(false);
      expect(await publicOf(id)).toBeNull();
      expect(await page(id)).toBe(false);
      // The question stays written: he can answer it.
      const { rows } = await client.query(
        `SELECT principal FROM access_pending_entries WHERE object_id = $1`,
        [id],
      );
      expect(rows).toEqual([{ principal: "public" }]);
    });

    it("a thing that works with one of another product is opened in the dialog, which can ask there", async () => {
      const id = await add();
      const before = await stateOf(id);
      types.show!.usedThings = async () => [
        { product: "connections", type: "connection", id: "c", slot: "mail" },
      ];
      await expect(turn(await callerOf(anna), id, true)).rejects.toMatchObject({
        name: "ServiceError",
      });
      expect(await stateOf(id)).toEqual(before);
    });
  });

  describe("pausing and starting again while the entry stands", () => {
    it("an editor, his chat and the owner's chat: off, the entry stays, and on again", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const { accessVersion } = await rowOf(id);
      for (const caller of [
        await callerOf(ben),
        await callerOf(ben, { mode: "token" }),
        await callerOf(anna, { mode: "token" }),
      ]) {
        expect(await turn(caller, id, false)).toEqual({ state: "off" });
        expect(await publicOf(id)).toBe("use");
        expect(await page(id)).toBe(false);
        expect(await turn(caller, id, true)).toEqual({ state: "on" });
        expect(await page(id)).toBe(true);
      }
      // The list was never touched.
      expect((await rowOf(id)).accessVersion).toBe(accessVersion);
    });

    it("with `use` only: 403 for on and off; without any level: not found", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const before = await stateOf(id);
      for (const on of [true, false]) {
        await expect(turn(await callerOf(cleo), id, on)).rejects.toMatchObject({
          code: "forbidden",
        });
        // Being public gives a signed-in colleague nothing here.
        await expect(turn(await callerOf(dora), id, on)).rejects.toMatchObject(
          gone,
        );
        await expect(
          turn(companyKeyActor(org.id).caller, id, on),
        ).rejects.toMatchObject(gone);
      }
      expect(await stateOf(id)).toEqual(before);
    });

    it("after the owner took the entry away: 409 for the editor, 403 for his chat", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      await dialog(await callerOf(anna), id, null);
      await expect(turn(await callerOf(ben), id, true)).rejects.toBeInstanceOf(
        NotPublicError,
      );
      await expect(
        turn(await callerOf(ben, { mode: "token" }), id, true),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect((await rowOf(id)).active).toBe(false);
    });
  });

  describe("what happened since the thing was opened", () => {
    it.each([
      ["in the trash", "deletedAt", new Date()],
      ["locked", "lockedAt", new Date()],
      ["at rest", "heldFor", "moving"],
    ])(
      "%s: 409, nothing goes on, and off still works",
      async (_name, column, value) => {
        const id = await add({ entries: [PUBLIC] });
        const owner = await callerOf(anna);
        const refusal = await turnAfter(owner, id, true, () =>
          mark(id, column, value),
        ).catch((error: unknown) => error);
        expect(refusal).toMatchObject({ code: "conflict" });
        // Which of the three it is, nobody is told.
        expect(String(refusal)).not.toMatch(/trash|lock|rest|held/i);
        expect((await rowOf(id)).active).toBe(false);
        await mark(id, column, null);
        await mark(id, "active", true);
        expect(
          await turnAfter(owner, id, false, () => mark(id, column, value)),
        ).toEqual({ state: "off" });
        expect((await rowOf(id)).active).toBe(false);
      },
    );

    it("the list changed: the owner opens it only over the list he saw", async () => {
      const id = await add();
      const owner = await callerOf(anna);
      const before = await rowOf(id);
      await expect(
        turnAfter(owner, id, true, () =>
          mark(id, "accessVersion", before.accessVersion + 1),
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await publicOf(id)).toBeNull();
      expect((await rowOf(id)).active).toBe(false);
    });

    it("it was moved into something else: 409, for on and for off", async () => {
      const [from, to] = [await add(), await add()];
      const id = await add({ showId: from, entries: [["public", "see"]] });
      const owner = await callerOf(anna);
      for (const on of [true, false]) {
        await client.query(
          `UPDATE ${tables.episodes} SET "noteId" = $2, active = $3 WHERE id = $1`,
          [id, from, !on],
        );
        await expect(
          turnAfter(
            owner,
            id,
            on,
            () =>
              client.query(
                `UPDATE ${tables.episodes} SET "noteId" = $2 WHERE id = $1`,
                [id, to],
              ),
            "episode",
          ),
        ).rejects.toMatchObject({ code: "conflict" });
        expect((await rowOf(id, "episode")).active).toBe(!on);
      }
    });

    it("the level went away: 404 without one, 403 with a lower one, whatever the opened thing says", async () => {
      const id = await add({ entries: [PUBLIC] });
      const editor = await callerOf(ben);
      const keys = (await rowOf(id)) as Row & { accessKeys: string[] };
      const setKeys = (list: string[]) => mark(id, "accessKeys", list);
      await expect(
        turnAfter(editor, id, true, () => setKeys([`user:${anna}=own`])),
      ).rejects.toMatchObject(gone);
      await setKeys(keys.accessKeys);
      await expect(
        turnAfter(editor, id, true, () =>
          setKeys([`user:${anna}=own`, `user:${ben}=use`]),
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect((await rowOf(id)).active).toBe(false);
    });

    it("ATTACK: the thing of one organisation with a caller of another: not found, and it is not even locked", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const foreign = (await actorOf(other.id, { userId: anna })).caller;
      const own = await callerOf(anna);
      const statements: string[] = [];
      await expect(
        withAccessTx(async (sql) => {
          const opened = await requireThing(
            sql,
            own,
            "show" as AccessType,
            id,
            "see",
          );
          const watched: SqlExecutor = {
            query: (text, params) => {
              statements.push(text);
              return sql.query(text, params);
            },
          };
          return switchPublic(watched, foreign, opened, switches.show, false);
        }),
      ).rejects.toMatchObject(gone);
      expect(statements.join()).not.toMatch(/FOR (UPDATE|SHARE)/);
      expect((await rowOf(id)).active).toBe(true);
    });

    it("refuses a switch of another type and work outside a transaction", async () => {
      const id = await add({ entries: [PUBLIC] });
      const caller = await callerOf(anna);
      const opened = await withAccessTx((sql) =>
        requireThing(sql, caller, "show" as AccessType, id, "see"),
      );
      await expect(
        withAccessTx((sql) =>
          switchPublic(sql, caller, opened, switches.episode, true),
        ),
      ).rejects.toThrow(TypeError);
      const pool: SqlExecutor = {
        query: (text, params) => db.$queryRawUnsafe(text, ...params),
      };
      await expect(
        switchPublic(pool, caller, opened, switches.show, true),
      ).rejects.toThrow();
      expect((await rowOf(id)).active).toBe(false);
    });

    /** Resolves once a second session waits for a lock. */
    const somebodyWaits = async () => {
      for (let round = 0; round < 200; round += 1) {
        const { rows } = await client.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows.length > 0) return;
        await new Promise((done) => setTimeout(done, 25));
      }
      throw new Error("nobody waited for the lock");
    };

    it("ATTACK: the owner takes the entry away while the editor starts again: at the end off", async () => {
      const id = await add({ entries: [PUBLIC] });
      const [owner, editor] = [await callerOf(anna), await callerOf(ben)];
      const { accessVersion } = await rowOf(id);
      let starts: Promise<unknown> = Promise.resolve();
      await withAccessTx(async (sql) => {
        await writeThing(sql, {
          ref: { type: "show", id, organisationId: org.id },
          caller: owner,
          op: "patch",
          patch: { expectedVersion: accessVersion, public: null },
          checked: new Map(),
        });
        // He still reads the entry: this transaction is not committed yet.
        starts = turn(editor, id, true).catch((error: unknown) => error);
        await somebodyWaits();
      });
      expect(await starts).toBeInstanceOf(NotPublicError);
      expect((await rowOf(id)).active).toBe(false);
      expect(await page(id)).toBe(false);
    });

    it("the other way round: he starts first, the entry goes after it: off as well", async () => {
      const id = await add({ entries: [PUBLIC] });
      const [owner, editor] = [await callerOf(anna), await callerOf(ben)];
      let takes: Promise<unknown> = Promise.resolve();
      await withAccessTx(async (sql) => {
        const opened = await requireThing(
          sql,
          editor,
          "show" as AccessType,
          id,
          "change",
        );
        await switchPublic(sql, editor, opened, switches.show, true);
        takes = dialog(owner, id, null);
        await somebodyWaits();
      });
      await takes;
      expect(await publicOf(id)).toBeNull();
      expect((await rowOf(id)).active).toBe(false);
    });
  });

  describe("the column follows the dialog", () => {
    it("the entry is taken away: the column goes off; it comes back: the column stays off", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const owner = await callerOf(anna);
      expect(await page(id)).toBe(true);
      await dialog(owner, id, null);
      expect((await rowOf(id)).active).toBe(false);
      expect(await page(id)).toBe(false);
      await dialog(owner, id, "use");
      expect(await publicOf(id)).toBe("use");
      expect((await rowOf(id)).active).toBe(false);
      expect(await page(id)).toBe(false);
    });

    it("the entry is lowered below what the page needs: off", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      await dialog(await callerOf(anna), id, "see");
      expect((await rowOf(id)).active).toBe(false);
    });

    it("another change of the list leaves a running page alone, also at rest", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const owner = await callerOf(anna);
      const remove = async (userId: string) => {
        const { accessVersion } = await rowOf(id);
        await withAccessTx((sql) =>
          writeThing(sql, {
            ref: { type: "show", id, organisationId: org.id },
            caller: owner,
            op: "patch",
            patch: {
              expectedVersion: accessVersion,
              remove: [`user:${userId}`],
            },
            checked: new Map(),
          }),
        );
      };
      await remove(cleo);
      expect((await rowOf(id)).active).toBe(true);
      await mark(id, "heldFor", "moving");
      await remove(ben);
      expect((await rowOf(id)).active).toBe(true);
    });
  });

  describe("the public page", () => {
    it.each([
      ["in the trash", { deletedAt: new Date() }],
      ["locked", { lockedAt: new Date() }],
      ["at rest", { heldFor: "moving" }],
    ])(
      "%s: closed at once, without waiting for a job",
      async (_name, marks) => {
        const id = await add({ entries: [PUBLIC], active: true, marks });
        expect(await page(id)).toBe(false);
      },
    );

    it("the column on without the entry: closed, and the Lab's own condition is not even asked", async () => {
      const id = await add({
        entries: [[`org:${org.id}`, "change"]],
        active: true,
      });
      const row = await rowOf(id);
      const ready = vi.fn(() => true);
      expect(
        await withAccessTx((sql) =>
          openToPublic(sql, org.id, row, { ...switches.show, ready }),
        ),
      ).toBe(false);
      expect(ready).not.toHaveBeenCalled();
    });

    it("a date ahead: closed until it is reached", async () => {
      const day = new Date("2027-03-01T09:00:00Z");
      const id = await add({
        entries: [PUBLIC],
        active: true,
        goesLiveAt: day,
      });
      expect(await page(id, "show", new Date(day.getTime() - 1))).toBe(false);
      expect(await page(id, "show", day)).toBe(true);
    });

    it("ATTACK: a condition that answers anything but true opens nothing, a forgotten await included", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const row = await rowOf(id);
      for (const answer of [Promise.resolve(false), "no", 1, undefined])
        expect(
          await withAccessTx((sql) =>
            openToPublic(sql, org.id, row, {
              ...switches.show,
              ready: () => answer as never,
            }),
          ),
          String(answer),
        ).toBe(false);
    });

    it("ATTACK: another organisation than that of the row, or a row that is gone: closed", async () => {
      const id = await add({ entries: [PUBLIC], active: true });
      const row = await rowOf(id);
      await seedEntry(client, other, "show", id, "public", "use");
      const ask = (organisationId: string, one: Row) =>
        withAccessTx((sql) =>
          openToPublic(sql, organisationId, one, switches.show),
        );
      expect(await ask(other.id, row)).toBe(false);
      expect(await ask(org.id, { ...row, id: randomUUID() })).toBe(false);
      expect(await ask(org.id, row)).toBe(true);
    });

    it("a row without its id is a mistake of the Lab and says so", async () => {
      await expect(
        withAccessTx((sql) =>
          openToPublic(
            sql,
            org.id,
            { title: "x" } as unknown as Row,
            switches.show,
          ),
        ),
      ).rejects.toThrow(TypeError);
    });
  });

  describe("a part of something else", () => {
    const both = async (showId: string, episodeId: string) =>
      (await page(episodeId, "episode")) && (await page(showId));

    it("needs an entry of its own, and the show's is asked beside it", async () => {
      const open = await add({ entries: [PUBLIC], active: true });
      const closed = await add({ active: true });
      const own: Seed = { entries: [["public", "see"]], active: true };
      expect(await both(open, await add({ showId: open, ...own }))).toBe(true);
      expect(await both(closed, await add({ showId: closed, ...own }))).toBe(
        false,
      );
      // `public` is never inherited.
      expect(
        await page(await add({ showId: open, active: true }), "episode"),
      ).toBe(false);
    });

    it.each([
      ["in the trash", "deletedAt", new Date()],
      ["locked", "lockedAt", new Date()],
      ["at rest", "heldFor", "moving"],
    ])(
      "the show is %s: the page is closed, and it cannot be started",
      async (_name, column, value) => {
        const show = await add({ entries: [PUBLIC], active: true });
        const id = await add({ showId: show, entries: [["public", "see"]] });
        const owner = await callerOf(anna);
        const refusal = await withAccessTx(async (sql) => {
          const opened = await requireThing(
            sql,
            owner,
            "episode" as AccessType,
            id,
            "see",
          );
          await mark(show, column, value);
          return switchPublic(sql, owner, opened, switches.episode, true);
        }).catch((error: unknown) => error);
        expect(refusal).toMatchObject({ code: "conflict" });
        await client.query(
          `UPDATE ${tables.episodes} SET active = true WHERE id = $1`,
          [id],
        );
        expect(await page(id, "episode")).toBe(false);
      },
    );

    it("the owner switches an episode on, and its entry taken away closes it", async () => {
      const show = await add({ entries: [PUBLIC], active: true });
      const id = await add({ showId: show });
      const owner = await callerOf(anna);
      expect(await turn(owner, id, true, "episode")).toEqual({ state: "on" });
      expect(await page(id, "episode")).toBe(true);
      await dialog(owner, id, null, "episode");
      expect((await rowOf(id, "episode")).active).toBe(false);
    });
  });

  it("a thing made from others is never public: 409, and the page stays closed", async () => {
    const id = await add({ entries: [PUBLIC], active: true });
    const source = await add();
    const row = await rowOf(id);
    types.show!.sources = async (_sql: SqlExecutor, ids: readonly string[]) =>
      new Map(ids.map((one) => [one, [{ type: "episode", id: part }]]));
    const part = await add({ showId: source });
    expect(
      await withAccessTx((sql) =>
        openToPublic(sql, org.id, row, switches.show),
      ),
    ).toBe(false);
    await expect(turn(await callerOf(anna), id, true)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("ATTACK: only the named fields leave, whatever else the row holds", async () => {
    const row = {
      id: "1",
      title: "T",
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`],
    };
    const parts = publicParts(row, ["id", "title"]);
    expect(parts).toEqual({ id: "1", title: "T" });
    expect(Object.keys(parts)).toEqual(["id", "title"]);
    expect(JSON.stringify(parts)).not.toContain(anna);
    // A name that is no field of the row brings nothing along, not even from its prototype.
    expect(
      Object.keys(publicParts(row, ["title", "constructor"] as never)),
    ).toEqual(["title"]);
  });
});

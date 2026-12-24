import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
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

import type {
  AccessPatch,
  Caller,
  RunInTransaction,
} from "@/lib/platform-client/core/access-list";

import type { PlatformExport } from "../access-kit";
import { accessWorld, setWorldEnv } from "./access-world";
import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { ProcessDied, dyingProcess } from "./dying-process";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

vi.mock("server-only", () => ({}));

/**
 * The process is killed before statement 1, 2, 3 ... of a save, of the delivery,
 * of an offboarding and of the migration, until it gets through. Every time:
 *  - what stands in the database is whole (the derived keys fit the list, nothing
 *    counts as delivered that nobody received),
 *  - and the same work, started again, ends exactly where an undisturbed one ends.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const rule = await import("@/lib/platform-client/core/access-list");
const { accessRegistry } = await import("@/lib/access/registry");
const { accessPlatform } = await import("@/lib/access/platform");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { accessOutboxInput } = await import("@/server/access/outbox");
const { migrate, restoreOwners } = await import("../access-kit");
const { accessKitConfig } = await import("../access-migration/config");

const [anna, ben, cem] = [
  "a0000000-0000-4000-8000-00000000000a",
  "b0000000-0000-4000-8000-00000000000b",
  "c0000000-0000-4000-8000-00000000000c",
];
const team = "70000000-0000-4000-8000-000000000007";

interface Scene {
  org: SeededOrg;
  /** Name of the thing in the picture, by id. */
  names: Map<string, string>;
}
type Rows = Record<string, unknown>[];

describe.skipIf(!url)("a process that dies in the middle", () => {
  const client = new Client({ connectionString: url });
  const pool = new Pool({ connectionString: url, max: 3 });
  let current: SeededOrg | undefined;
  const orgs: SeededOrg[] = [];
  const world = accessWorld(() => (current as SeededOrg).id);

  const scene = async (): Promise<Scene> => {
    current = await seedOrg(client);
    orgs.push(current);
    __clearAccessCacheForTests();
    return { org: current, names: new Map() };
  };
  const thing = async (
    at: Scene,
    name: string,
    seed: Parameters<typeof seedThing>[2],
  ) => {
    const id = await seedThing(client, at.org, seed);
    at.names.set(id, name);
    return id;
  };

  /** Everything that stands there, without what differs between two runs: ids, times. */
  const picture = async ({ org, names }: Scene) => {
    const read = async (text: string) =>
      (await client.query(text, [org.id])).rows as Rows;
    const fields = `"ownerUserId" AS owner, "managedBy" AS place, inherits, "accessVersion" AS version, "accessKeys" AS keys,
                    "deletedAt" IS NOT NULL AS trashed, "lockedAt" IS NOT NULL AS locked, "purgeAfter" IS NOT NULL AS dated`;
    const all = {
      things: [
        ...(await read(
          `SELECT id, ${fields} FROM notes WHERE "organisationId" = $1`,
        )),
        ...(await read(
          `SELECT id, ${fields} FROM note_sections WHERE "organisationId" = $1`,
        )),
      ],
      entries: await read(
        `SELECT object_id AS id, principal, level, origin FROM access_entries WHERE organisation_id = $1`,
      ),
      blocked: await read(
        `SELECT object_id AS id, principal FROM access_blocked WHERE organisation_id = $1`,
      ),
      events: await read(
        `SELECT object_id AS id, action, actor_user_id AS actor, before, after, delivered_at IS NOT NULL AS delivered FROM access_events WHERE organisation_id = $1`,
      ),
      items: await read(
        `SELECT object_id AS id, item_group, state FROM access_offboarding_items WHERE organisation_id = $1`,
      ),
      moved: await read(
        `SELECT completed_at IS NOT NULL AS completed, report -> 'ownersBefore' AS owners FROM access_migration WHERE organisation_id = $1`,
      ),
    };
    const known = [[org.id, "ORG"], ...names] as [string, string][];
    const named = (row: unknown) =>
      known.reduce(
        (text, [id, name]) => text.replaceAll(id, name),
        JSON.stringify(row),
      );
    return Object.fromEntries(
      Object.entries(all).map(([name, rows]) => [name, rows.map(named).sort()]),
    );
  };

  /** The keys a list query reads are the ones the list gives, on every thing, at any moment. */
  const whole = async ({ org }: Scene) => {
    const { rows } = await client.query(
      `SELECT t.id, t.owner, t.place, t.inherits, t.keys,
              coalesce(jsonb_agg(jsonb_build_object('principal', e.principal, 'level', e.level)) FILTER (WHERE e.principal IS NOT NULL), '[]') AS entries
         FROM (SELECT id, "ownerUserId" AS owner, "managedBy" AS place, inherits, "accessKeys" AS keys FROM notes WHERE "organisationId" = $1
               UNION ALL SELECT id, "ownerUserId", "managedBy", inherits, "accessKeys" FROM note_sections WHERE "organisationId" = $1) t
         LEFT JOIN access_entries e ON e.organisation_id = $1 AND e.object_id = t.id
        GROUP BY t.id, t.owner, t.place, t.inherits, t.keys`,
      [org.id],
    );
    for (const row of rows) {
      // Not moved yet: no list and no keys, so nobody sees it.
      if (row.keys.length === 0 && row.entries.length === 0) continue;
      expect([...row.keys].sort()).toEqual(
        [
          ...rule.accessKeysOf({
            ownerUserId: row.owner,
            managedBy: row.place,
            entries: row.entries,
          }),
        ].sort(),
      );
    }
  };

  /**
   * `work` with a process that dies before statement n, for every n. `died` looks
   * at what is left, then the same work runs again with a process that lives.
   */
  async function killEverywhere<S extends Scene>(input: {
    seed: () => Promise<S>;
    work: (
      at: S,
      transaction: RunInTransaction,
      again: boolean,
    ) => Promise<unknown>;
    died?: (at: S, before: unknown) => Promise<void>;
    after?: (at: S) => Promise<void>;
  }): Promise<number> {
    const lives = async (at: S, again: boolean) => {
      const process = dyingProcess(url as string, 0);
      await input.work(at, process.transaction, again);
      await input.after?.(at);
      await whole(at);
      return picture(at);
    };
    const undisturbed = await lives(await input.seed(), false);
    for (let n = 1; ; n += 1) {
      const at = await input.seed();
      const before = await picture(at);
      const process = dyingProcess(url as string, n);
      const error = await input.work(at, process.transaction, false).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      if (!process.dead()) {
        expect(error).toBeNull();
        return n - 1;
      }
      expect(error, `killed before statement ${n}`).toBeInstanceOf(ProcessDied);
      await whole(at);
      await input.died?.(at, before);
      expect(await lives(at, true), `killed before statement ${n}`).toEqual(
        undisturbed,
      );
    }
  }

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(() => {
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
    forgetMaintenance();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const org of orgs.splice(0)) await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await pool.end();
    await db.$disconnect();
  });

  const callerOf = async (org: SeededOrg, userId: string): Promise<Caller> =>
    (await actorOf(org.id, { userId })).caller;
  const save = (
    transaction: RunInTransaction,
    caller: Caller,
    id: string,
    patch: AccessPatch,
  ) =>
    rule.applyChange(
      {
        registry: accessRegistry,
        transaction,
        platform: accessPlatform(),
        log: () => undefined,
      },
      {
        caller,
        ref: { type: "note", id, organisationId: caller.organisationId },
        patch,
      },
    );
  const note = async () => {
    const at = await scene();
    const id = await thing(at, "NOTE", {
      ownerUserId: anna,
      entries: [
        [`user:${ben}`, "see"],
        [`user:${cem}`, "use"],
      ],
    });
    const part = await thing(at, "PART", { noteId: id });
    return { ...at, id, part };
  };
  type NoteScene = Awaited<ReturnType<typeof note>>;
  const unchanged = async (at: Scene, before: unknown) =>
    expect(await picture(at)).toEqual(before);

  const SAVES: [
    string,
    (
      at: NoteScene,
      transaction: RunInTransaction,
      caller: Caller,
    ) => Promise<{ ok: boolean }>,
  ][] = [
    [
      "people in, up and out",
      (at, tx, caller) =>
        save(tx, caller, at.id, {
          expectedVersion: 1,
          set: [
            { principal: `user:${ben}`, level: "change" },
            { principal: `team:${team}`, level: "see" },
          ],
          remove: [`user:${cem}`],
        }),
    ],
    [
      "open to everybody",
      (at, tx, caller) =>
        save(tx, caller, at.id, { expectedVersion: 1, public: "see" }),
    ],
    [
      "a new owner",
      (at, tx, caller) =>
        save(tx, caller, at.id, {
          expectedVersion: 1,
          transferTo: `user:${ben}`,
        }),
    ],
    [
      "into the trash",
      (at, tx, caller) =>
        tx((sql) =>
          rule.writeAccess(sql, accessRegistry, {
            ref: { type: "note", id: at.id, organisationId: at.org.id },
            caller,
            op: "trash",
            expectedVersion: 1,
          }),
        ),
    ],
  ];
  it.each(SAVES)(
    "a save (%s): all of it or nothing, and it can be done again",
    async (_, work) => {
      const statements = await killEverywhere({
        seed: note,
        work: async (at, transaction) =>
          expect(
            await work(at, transaction, await callerOf(at.org, anna)),
          ).toMatchObject({ ok: true }),
        died: unchanged,
      });
      expect(statements).toBeGreaterThan(5);
    },
    60_000,
  );

  it("a delivery: nothing counts as delivered that nobody got, and nothing is lost", async () => {
    let round: string[] = [];
    const deliver = (transaction: RunInTransaction, again: boolean) =>
      rule.deliverAccessEvents({
        ...accessOutboxInput(),
        transaction,
        // The dead process holds its rows for a minute; the next one comes after it.
        now: () => new Date(Date.now() + (again ? 120_000 : 1_000)),
      });
    const statements = await killEverywhere({
      seed: async () => {
        const at = await note();
        const lives = dyingProcess(url as string, 0).transaction;
        const caller = await callerOf(at.org, anna);
        expect(
          await save(lives, caller, at.id, {
            expectedVersion: 1,
            set: [{ principal: `user:${ben}`, level: "change" }],
          }),
        ).toMatchObject({ ok: true });
        expect(
          await save(lives, caller, at.id, {
            expectedVersion: 2,
            remove: [`user:${cem}`],
          }),
        ).toMatchObject({ ok: true });
        round = (
          await client.query(
            `SELECT id::text FROM access_events WHERE organisation_id = $1`,
            [at.org.id],
          )
        ).rows.map((row) => row.id as string);
        Object.assign(world, { events: [], messages: [] });
        return at;
      },
      work: (_, transaction, again) => deliver(transaction, again),
      died: async (at) => {
        const { rows } = await client.query(
          `SELECT id::text FROM access_events WHERE organisation_id = $1 AND (audit_done_at IS NOT NULL OR delivered_at IS NOT NULL)`,
          [at.org.id],
        );
        for (const { id } of rows) expect(world.events).toContain(id);
      },
      after: async () => {
        expect(round.length).toBeGreaterThan(1);
        for (const id of round) {
          const times = world.events.filter((one) => one === id).length;
          // Twice is allowed: every receiver knows an event by its id.
          expect([1, 2]).toContain(times);
        }
        expect(
          world.messages.filter(({ userId }) => userId === ben).length,
        ).toBeGreaterThan(0);
      },
    });
    expect(statements).toBeGreaterThan(8);
  }, 60_000);

  it("an offboarding: the lists stay whole at every point, and it ends the same", async () => {
    const statements = await killEverywhere({
      seed: async () => {
        const at = await scene();
        await thing(at, "SHARED", {
          ownerUserId: anna,
          entries: [[`user:${ben}`, "see"]],
        });
        await thing(at, "PRIVATE", { ownerUserId: anna });
        await thing(at, "BENS", {
          ownerUserId: ben,
          entries: [
            [`user:${anna}`, "change"],
            [`user:${cem}`, "see"],
          ],
        });
        return { ...at, caseId: randomUUID() };
      },
      work: async ({ org, caseId }, transaction) => {
        const body = { caseId, organisationId: org.id, userId: anna };
        const common = {
          transaction,
          registry: accessRegistry,
          log: () => undefined,
        };
        expect(
          await rule.offboardingInventory({
            ...common,
            body: { ...body, adminUserId: cem, ordinaryMember: true },
            admin: null,
            products: null,
          }),
        ).toMatchObject({ ok: true });
        expect(
          await rule.offboardingExecute({
            ...common,
            body: { ...body, successorUserId: ben },
          }),
        ).toMatchObject({ ok: true });
      },
      after: async ({ org }) => {
        // She is on no list any more, wherever the first process died.
        expect(
          (
            await client.query(
              `SELECT 1 FROM access_entries WHERE organisation_id = $1 AND principal = $2`,
              [org.id, `user:${anna}`],
            )
          ).rows,
        ).toEqual([]);
      },
    });
    expect(statements).toBeGreaterThan(20);
  }, 180_000);

  describe("the migration", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "access-crash-"));
    afterAll(() => rmSync(folder, { recursive: true, force: true }));

    const old = async (
      at: Scene,
      name: string,
      owner: string | null,
      visibility: string,
      collection: string | null = null,
    ) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO notes (id, "organisationId", title, "ownerUserId", visibility, "collectionId", "updatedAt") VALUES ($1, $2, 'Old', $3, $4::"Visibility", $5, now())`,
        [id, at.org.id, owner, visibility, collection],
      );
      at.names.set(id, name);
    };
    const seed = async () => {
      const at = await scene();
      // The old column holds an id in upper case: the run changes the column, and the way back needs the old value.
      await old(at, "UPPER", anna.toUpperCase(), "COLLECTION", team);
      await old(at, "PRIVATE", ben, "PRIVATE");
      await old(at, "COMPANY", null, "ORGANISATION");
      return at;
    };
    const config = (transaction: RunInTransaction, org: SeededOrg) => ({
      ...accessKitConfig({ ACCESS_KIT_FOLDER: folder }, pool),
      transaction: () => transaction,
      batch: 2,
      maintenance: {
        close: (id: string) => closeWrites(id, { wait: async () => undefined }),
        open: openWrites,
      },
      fetchExport: async (): Promise<PlatformExport> => ({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        organisationId: org.id,
        product: "examplelab",
        settings: {
          membersMayShareOrg: true,
          membersMayCreateCollections: true,
          governed: true,
          accessMode: "assigned",
          personalAllowed: true,
        },
        grants: [],
        shares: [],
        teams: [
          {
            id: team,
            archived: false,
            members: [
              { userId: anna, role: "manager" },
              { userId: ben, role: "member" },
            ],
          },
        ],
        members: [anna, ben, cem].map((userId) => ({
          userId,
          active: true,
          orgRole: "member",
          productRole: "user" as const,
        })),
      }),
    });
    const completed = async ({ org }: Scene) =>
      (
        await db.accessMigration.findUnique({
          where: { organisationId: org.id },
        })
      )?.completedAt ?? null;

    it("the final run: never half done and called complete, and started again it ends the same", async () => {
      const statements = await killEverywhere({
        seed,
        work: async ({ org }, transaction) =>
          expect(
            (await migrate(config(transaction, org), org.id, "final")).ok,
          ).toBe(true),
        died: async (at) => expect(await completed(at)).toBeNull(),
        after: async (at) => expect(await completed(at)).not.toBeNull(),
      });
      expect(statements).toBeGreaterThan(30);
    }, 300_000);

    it("instead of again it can go back: the old owners stand there as before", async () => {
      const lives = dyingProcess(url as string, 0).transaction;
      for (let n = 1; ; n += 4) {
        const at = await seed();
        const owners = async () =>
          (
            await client.query(
              `SELECT id, "ownerUserId" FROM notes WHERE "organisationId" = $1 ORDER BY id`,
              [at.org.id],
            )
          ).rows;
        const before = await owners();
        const process = dyingProcess(url as string, n);
        await migrate(
          config(process.transaction, at.org),
          at.org.id,
          "final",
        ).catch(() => undefined);
        if (!process.dead()) break;
        await restoreOwners(config(lives, at.org), at.org.id);
        expect(await owners(), `killed before statement ${n}`).toEqual(before);
      }
    }, 120_000);
  });
});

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

import {
  levelOf,
  loadThing,
  offboardingExecute,
  offboardingInventory,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";

import { actorOf, seedThing, type ThingSeed } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedEntry, seedOrg, type SeededOrg } from "./seed";

/**
 * What nobody but the person ever saw goes with him, through the shared package
 * (contract 18.1, 24y.5, 24z.3), and what a job or the own service creates for a
 * person or for the place. On real rows, with the real rule. The two example
 * types get what a Lab may declare: a step outside, documents that are kept,
 * facts about outsiders.
 */
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const types = Object.fromEntries(
    Object.entries(real.accessRegistry.types).map(([name, type]) => [
      name,
      { ...type },
    ]),
  );
  return { ...real, accessRegistry: { ...real.accessRegistry, types } };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const {
  eraseNeverShared,
  eraseOutsideFirst,
  handOver,
  neverShared,
  settleInBatches,
} = await import("@/lib/access/hand-over");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { ownershipOfNew } = await import("@/lib/access/ownership");
const { accessRegistry } = await import("@/lib/access/registry");
const { writeThing } = await import("@/lib/access/write");
const platformAccess = await import("@/lib/platform/access");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { pendingSources } = await import("@/server/access/sources");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { deletePerson, PERSON_EXECUTORS } =
  await import("@/server/services/platform-delete-member");

/** What the tests change on a type. Only this file's copy of the registry. */
type Declared = {
  -readonly [
    Key in keyof (typeof accessRegistry.types)["note"]
  ]: (typeof accessRegistry.types)["note"][Key];
};
const types = accessRegistry.types as unknown as Record<
  "note" | "note_section",
  Declared
>;
const asDeclared = {
  note: { ...types.note },
  section: { ...types.note_section },
};

/** Who this Lab really asks. A test that plays the other products puts its own in that place. */
const productsAsWired = Object.getOwnPropertyDescriptor(
  pendingSources,
  "products",
) as PropertyDescriptor;
const askInstead = (products: object) =>
  Object.defineProperty(pendingSources, "products", {
    configurable: true,
    enumerable: true,
    value: products,
  });

const DAY = 86_400_000;

describe.skipIf(!url)("a person is erased", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let leaver: string;
  let successor: string;
  const colleague = randomUUID();

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    org = await seedOrg(client);
    leaver = randomUUID();
    successor = randomUUID();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    forgetMaintenance();
    for (const [type, declared] of [
      [types.note, asDeclared.note],
      [types.note_section, asDeclared.section],
    ]) {
      for (const key of Object.keys(type!)) delete (type as never)[key];
      Object.assign(type!, declared);
    }
    Object.defineProperty(pendingSources, "products", productsAsWired);
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  const mine = (seed: ThingSeed = {}) =>
    seedThing(client, org, { ownerUserId: leaver, ...seed });
  const erase = () => deletePerson(org.id, leaver, successor, randomUUID());
  /** As rows from before the lists may still name him. */
  const inCapitals = async (id: string) => {
    for (const table of ["notes", "note_sections"])
      await client.query(
        `UPDATE ${table} SET "ownerUserId" = upper("ownerUserId") WHERE id = $1`,
        [id],
      );
    return id;
  };
  /** `undefined` = the row is gone. */
  const ownerOf = async (id: string): Promise<string | null | undefined> =>
    (
      await client.query<{ owner: string | null }>(
        `SELECT "ownerUserId" AS owner FROM notes WHERE id = $1
         UNION ALL SELECT "ownerUserId" FROM note_sections WHERE id = $1`,
        [id],
      )
    ).rows[0]?.owner;
  const actionsOf = async (id: string) =>
    (
      await client.query<{ action: string }>(
        `SELECT action FROM access_events WHERE object_id = $1`,
        [id],
      )
    ).rows.map(({ action }) => action);
  const facts =
    (
      about: (id: string) => {
        holdsOutsiderData?: boolean;
        hasScheduled?: boolean;
        personal?: boolean;
      },
    ) =>
    async (_sql: SqlExecutor, ids: readonly string[]) =>
      new Map(
        ids.map((id) => [
          id,
          { holdsOutsiderData: false, hasScheduled: false, ...about(id) },
        ]),
      );
  /** A step outside for a type. `says` is asked for each thing. */
  const outside = (
    type: Declared,
    says: (
      id: string,
    ) => "done" | { later: string } | Promise<"done" | { later: string }>,
  ) => {
    for (const one of [types.note, types.note_section])
      one.retention = "deletable";
    const ran: string[] = [];
    type.outsideErase = {
      begin: async () => undefined,
      run: async ({ id }) => {
        ran.push(id);
        return says(id);
      },
    };
    return ran;
  };

  describe("through the shared package", () => {
    it("runs onPurge for the note, for its parts and for a private section elsewhere, and says so in the protocol", async () => {
      const purged: string[] = [];
      for (const type of [types.note, types.note_section]) {
        const { hooks } = type;
        type.hooks = {
          ...hooks,
          onPurge: async (sql, ref) => {
            purged.push(ref.id);
            await hooks?.onPurge?.(sql, ref);
          },
        };
      }
      const note = await mine();
      const follows = await seedThing(client, org, { noteId: note });
      const own = await mine({ noteId: note });
      const elsewhere = await mine({
        noteId: await seedThing(client, org, { ownerUserId: colleague }),
      });
      const answer = await erase();
      expect(answer.failures).toEqual([]);
      expect([...purged].sort()).toEqual(
        [note, follows, own, elsewhere].sort(),
      );
      for (const id of purged) {
        expect(await ownerOf(id)).toBeUndefined();
        expect(await actionsOf(id)).toEqual(["access.purged"]);
      }
      const lines = Object.fromEntries(
        answer.items
          .filter(({ action }) => action === "delete_rows")
          .map(({ target, itemCount }) => [target, itemCount]),
      );
      expect(lines).toMatchObject({
        "notes.ownerUserId": 1,
        "note_sections.ownerUserId": 2,
      });
    });

    it("erases in one run what still names him in capital letters, the note and its section", async () => {
      const LOUD = leaver.toUpperCase();
      const note = await inCapitals(await mine());
      const part = await inCapitals(await mine({ noteId: note }));
      const inSmall = await mine();
      const loudPart = await inCapitals(await mine({ noteId: inSmall }));
      expect(
        (
          await deletePerson(
            org.id.toUpperCase(),
            LOUD,
            successor,
            randomUUID(),
          )
        ).failures,
      ).toEqual([]);
      for (const id of [note, part, inSmall, loudPart])
        expect(await ownerOf(id)).toBeUndefined();
    });

    it("the note first or its sections first: the same end", async () => {
      const [plain, kept] = [await mine(), await mine()];
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === kept,
      }));
      const gone = [plain, await mine({ noteId: plain, inherits: true })];
      const stay = [kept, await mine({ noteId: kept, inherits: true })];
      await withAccessTx(async (sql) => {
        const whose = { organisationId: org.id, userId: leaver };
        for (const type of ["note", "note_section"] as const) {
          await eraseNeverShared(sql, { ...whose, type });
          await handOver(sql, {
            organisationId: org.id,
            type,
            fromUserId: leaver,
            toUserId: successor,
            everSharedOnly: true,
          });
        }
      });
      for (const id of gone) expect(await ownerOf(id)).toBeUndefined();
      for (const id of stay) expect(await ownerOf(id)).toBe(successor);
    });

    it("the same end when it is asked again", async () => {
      const note = await mine();
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      expect((await erase()).ok).toBe(true);
      const again = await erase();
      expect(again.ok).toBe(true);
      expect(again.items.every(({ itemCount }) => itemCount === 0)).toBe(true);
      expect(await ownerOf(note)).toBeUndefined();
      expect(await ownerOf(shared)).toBe(successor);
    });

    it("one transaction: a failure in its last line leaves every private thing in place", async () => {
      const note = await mine();
      const part = await mine({ noteId: note });
      vi.spyOn(PERSON_EXECUTORS, "api_keys_worker").mockRejectedValueOnce(
        new Error("the last line fails"),
      );
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.items[0]?.detail).toContain("nothing was erased");
      for (const id of [note, part]) {
        expect(await ownerOf(id)).toBe(leaver);
        expect(await actionsOf(id)).toEqual([]);
      }
    });

    it.each(["retention", "offboardingFacts"] as const)(
      "a type without %s: not done, nothing erased and nothing handed over",
      async (missing) => {
        types.note[missing] = undefined;
        const note = await mine();
        const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
        expect((await erase()).ok).toBe(false);
        for (const id of [note, shared]) expect(await ownerOf(id)).toBe(leaver);
      },
    );
  });

  describe("what has to stay goes to the successor", () => {
    it.each([
      ["data of outsiders", { holdsOutsiderData: true }],
      ["something planned", { hasScheduled: true }],
    ])(
      "%s: with the sections that follow the note, and with nothing else",
      async (_name, about) => {
        const [kept, plain] = [await mine(), await mine()];
        types.note.offboardingFacts = facts((id) => (id === kept ? about : {}));
        const follows = await mine({ noteId: kept, inherits: true });
        const nobodys = await seedThing(client, org, { noteId: kept });
        const secret = await mine({ noteId: kept });
        const plainPart = await mine({ noteId: plain, inherits: true });
        expect((await erase()).failures).toEqual([]);
        expect(await ownerOf(kept)).toBe(successor);
        expect(await ownerOf(follows)).toBe(successor);
        // A part without an owner of its own belongs to whoever has the note.
        expect(await ownerOf(nobodys)).toBeNull();
        for (const id of [secret, plain, plainPart])
          expect(await ownerOf(id)).toBeUndefined();
        const { rows } = await client.query(
          `SELECT "createdBy", "accessKeys" FROM notes WHERE id = $1`,
          [kept],
        );
        expect(JSON.stringify(rows)).not.toContain(leaver);
      },
    );

    it("a section with data of outsiders keeps its note, and what follows the same note", async () => {
      const note = await mine();
      const kept = await mine({ noteId: note, inherits: true });
      const beside = await mine({ noteId: note, inherits: true });
      types.note_section.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === kept,
      }));
      expect((await erase()).failures).toEqual([]);
      for (const id of [note, kept, beside])
        expect(await ownerOf(id)).toBe(successor);
    });

    it("a document the law keeps, and one whose earlier sharing nobody knows", async () => {
      const unknown = await mine();
      await client.query(
        `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = $1`,
        [unknown],
      );
      const known = await mine();
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(unknown)).toBe(successor);
      expect(await ownerOf(known)).toBeUndefined();

      types.note.retention = "keep";
      const document = await mine();
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(document)).toBe(successor);
    });

    it("what a capability uses: the other product is asked before the transaction, and no answer keeps it", async () => {
      const cap = (id: string) => `cap:${id}`;
      const [alone, others, silent] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      const used = async (capability: string) => {
        const id = await mine();
        await seedEntry(client, org, "note", id, cap(capability), "see");
        return id;
      };
      const notes = [await used(alone), await used(others), await used(silent)];
      const asked: object[] = [];
      askInstead({
        thingsSummary: async (
          product: string,
          _org: string,
          body: { usedBy: string[]; soleUserId: string },
        ) => {
          asked.push({ product, soleUserId: body.soleUserId });
          return {
            items: [
              { usedBy: cap(alone), othersCanUse: false },
              { usedBy: cap(others), othersCanUse: true },
            ],
          };
        },
      });
      expect((await erase()).failures).toEqual([]);
      expect(asked).toEqual([{ product: "horaizon", soleUserId: leaver }]);
      expect(await Promise.all(notes.map(ownerOf))).toEqual([
        undefined,
        successor,
        successor,
      ]);
    });

    it("without anybody to ask, what a capability uses is never erased on a guess", async () => {
      const id = await mine();
      await seedEntry(client, org, "note", id, `cap:${randomUUID()}`, "see");
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(id)).toBe(successor);
    });
  });

  it("attack: handing over alone never moves what could be erased, and the question leaves no trace", async () => {
    const [note, kept] = [await mine(), await mine()];
    types.note.offboardingFacts = facts((id) => ({
      holdsOutsiderData: id === kept,
    }));
    const moved = await withAccessTx((sql) =>
      handOver(sql, {
        organisationId: org.id,
        type: "note",
        fromUserId: leaver,
        toUserId: successor,
        everSharedOnly: true,
      }),
    );
    expect(moved).toBe(1);
    expect(await ownerOf(kept)).toBe(successor);
    expect(await ownerOf(note)).toBe(leaver);
    expect(await actionsOf(note)).toEqual([]);
    expect(await db.note.findUnique({ where: { id: note } })).toMatchObject({
      deletedAt: null,
      accessVersion: 1,
    });
  });

  it("every thing it finds is erased or has to stay, over random trees", async () => {
    // A fixed row of numbers, so a failure comes back.
    let state = 453;
    const dice = (sides: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % sides;
    };
    const pick = <T>(...from: T[]): T => from[dice(from.length)] as T;
    const outsiders = new Set<string>();
    const about = facts((id) => ({ holdsOutsiderData: outsiders.has(id) }));
    types.note.offboardingFacts = about;
    types.note_section.offboardingFacts = about;
    const all: { id: string; type: "note" | "note_section" }[] = [];
    const seed = async (type: "note" | "note_section", noteId?: string) => {
      const holder = pick<ThingSeed>(
        { ownerUserId: leaver },
        { ownerUserId: leaver },
        { ownerUserId: colleague },
        { managedBy: org.place },
        ...(noteId === undefined ? [] : [{ ownerUserId: null }]),
      );
      const followsNote = noteId !== undefined && dice(2) === 0;
      const id = await seedThing(client, org, {
        ...holder,
        ...(noteId === undefined ? {} : { noteId }),
        ...(noteId === undefined || holder.ownerUserId === null
          ? {}
          : { inherits: followsNote }),
        entries:
          dice(5) === 0 && !followsNote && holder.ownerUserId !== null
            ? [[`user:${colleague}`, "see"]]
            : [],
        ...(dice(6) === 0
          ? { deletedAt: new Date(), purgeAfter: new Date(Date.now() + DAY) }
          : {}),
      });
      if (dice(6) === 0) outsiders.add(id);
      if (holder.ownerUserId === leaver && dice(4) === 0) await inCapitals(id);
      if (dice(8) === 0)
        await client.query(
          `UPDATE ${type}s SET "privateHistory" = 'unknown' WHERE id = $1`,
          [id],
        );
      all.push({ id, type });
      return id;
    };
    for (let tree = 0; tree < 60; tree += 1) {
      const note = await seed("note");
      for (let part = dice(4); part > 0; part -= 1)
        await seed("note_section", note);
    }
    const whose = { organisationId: org.id, userId: leaver };
    const sql = (
      await import("@/lib/platform-client/core/access-list")
    ).fromPrisma(db);
    const found = [
      ...(await neverShared(sql, { ...whose, type: "note" })),
      ...(await neverShared(sql, { ...whose, type: "note_section" })),
    ];
    expect(found.length).toBeGreaterThan(20);
    const foreign = new Map<string, string | null | undefined>();
    for (const { id } of all) {
      const owner = await ownerOf(id);
      if (owner?.toLowerCase() !== leaver) foreign.set(id, owner);
    }

    const answer = await erase();
    expect(answer.failures).toEqual([]);

    let [gone, kept] = [0, 0];
    for (const id of found) {
      const owner = await ownerOf(id);
      if (owner === undefined) {
        gone += 1;
        expect(outsiders.has(id), id).toBe(false);
      } else {
        kept += 1;
        expect(owner, id).toBe(successor);
      }
    }
    expect(gone).toBeGreaterThan(5);
    expect(kept).toBeGreaterThan(3);
    // Nothing keeps his name, and nobody else lost anything.
    for (const { id } of all)
      expect((await ownerOf(id))?.toLowerCase()).not.toBe(leaver);
    for (const [id, owner] of foreign) {
      const now = await ownerOf(id);
      if (owner !== null) expect(now, id).toBe(owner);
    }
  }, 60_000);

  describe("a container that stays, and what follows its list", () => {
    const reasons: [string, (note: string) => Promise<void>][] = [
      [
        "data of outsiders",
        async (note) => {
          types.note.offboardingFacts = facts((id) => ({
            holdsOutsiderData: id === note,
          }));
        },
      ],
      [
        "something planned",
        async (note) => {
          types.note.offboardingFacts = facts((id) => ({
            hasScheduled: id === note,
          }));
        },
      ],
      [
        "the law",
        async () => {
          types.note.retention = "keep";
        },
      ],
      [
        "a capability that others may use",
        (note) =>
          seedEntry(client, org, "note", note, `cap:${randomUUID()}`, "see"),
      ],
      [
        "a history nobody knows",
        async (note) => {
          await client.query(
            `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = $1`,
            [note],
          );
        },
      ],
    ];
    it.each(reasons)(
      "%s: the text stays in the note, also when another section in it was shared or is somebody else's",
      async (_name, keep) => {
        const note = await mine();
        const follows = await mine({ noteId: note, inherits: true });
        const secret = await mine({ noteId: note });
        const shared = await mine({
          noteId: note,
          entries: [[`user:${colleague}`, "see"]],
        });
        const foreign = await seedThing(client, org, {
          noteId: note,
          ownerUserId: colleague,
        });
        await keep(note);
        expect((await erase()).failures).toEqual([]);
        for (const id of [note, follows, shared])
          expect(await ownerOf(id)).toBe(successor);
        expect(await ownerOf(secret)).toBeUndefined();
        expect(await ownerOf(foreign)).toBe(colleague);
        // The question left no trace on what is not his.
        const { rows } = await client.query(
          `SELECT "managedBy", "accessVersion" FROM note_sections WHERE id = $1`,
          [foreign],
        );
        expect(rows).toEqual([{ managedBy: null, accessVersion: 1 }]);
      },
    );

    it("nothing demands that it stays: what only he saw in it goes with him", async () => {
      const note = await mine();
      const follows = await mine({ noteId: note, inherits: true });
      await mine({ noteId: note, entries: [[`user:${colleague}`, "see"]] });
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(note)).toBe(successor);
      expect(await ownerOf(follows)).toBeUndefined();
    });

    it.each([false, true])(
      "attack: his own outside account in it is never handed on (with a step outside: %s)",
      async (withOutside) => {
        const note = await mine();
        const account = await mine({ noteId: note, inherits: true });
        const text = await mine({ noteId: note, inherits: true });
        const ran = withOutside
          ? outside(types.note_section, () => "done")
          : null;
        types.note.offboardingFacts = facts(() => ({
          holdsOutsiderData: true,
        }));
        types.note_section.offboardingFacts = facts((id) => ({
          personal: id === account,
        }));
        expect((await erase()).failures).toEqual([]);
        for (const id of [note, text])
          expect(await ownerOf(id)).toBe(successor);
        expect(await ownerOf(account)).toBeUndefined();
        if (ran) expect(ran).toEqual([account]);
      },
    );

    it("attack: a Lab that hands over the note first is stopped while his account is still in it", async () => {
      const note = await mine();
      const account = await mine({ noteId: note, inherits: true });
      types.note.offboardingFacts = facts(() => ({ holdsOutsiderData: true }));
      types.note_section.offboardingFacts = facts(() => ({ personal: true }));
      await expect(
        withAccessTx((sql) =>
          handOver(sql, {
            organisationId: org.id,
            type: "note",
            fromUserId: leaver,
            toUserId: successor,
            everSharedOnly: true,
          }),
        ),
      ).rejects.toThrow(/private account/);
      for (const id of [note, account]) expect(await ownerOf(id)).toBe(leaver);
    });

    it.each(["retention", "offboardingFacts"] as const)(
      "a note without %s: its sections do not go either, with a step outside",
      async (missing) => {
        const note = await mine();
        const part = await mine({ noteId: note, inherits: true });
        const ran = outside(types.note_section, () => "done");
        types.note[missing] = undefined;
        expect((await erase()).ok).toBe(false);
        expect(ran).toEqual([]);
        for (const id of [note, part]) expect(await ownerOf(id)).toBe(leaver);
      },
    );
  });

  describe("after an offboarding locked what looked private", () => {
    const leave = async () => {
      const answer = await offboardingInventory({
        transaction: (work) => withAccessTx((sql) => work(sql)),
        registry: accessRegistry,
        body: {
          caseId: randomUUID(),
          organisationId: org.id,
          userId: leaver,
          adminUserId: successor,
          ordinaryMember: true,
        },
        admin: null,
        products: null,
        log: () => undefined,
      });
      expect(answer.ok).toBe(true);
    };
    const marksOf = async (id: string) =>
      (
        await client.query(
          `SELECT "lockedAt", "deletedAt", "purgeAfter" FROM notes WHERE id = $1
           UNION ALL SELECT "lockedAt", "deletedAt", "purgeAfter" FROM note_sections WHERE id = $1`,
          [id],
        )
      ).rows[0];
    const levelOfSuccessor = async (
      type: "note" | "note_section",
      id: string,
    ) => {
      const { caller } = await actorOf(org.id, { userId: successor });
      const found = await withAccessTx((sql) =>
        loadThing(sql, accessRegistry, { type, id, organisationId: org.id }),
      );
      return found && levelOf(found.thing, org.id, caller, found.parent);
    };

    it("what has to stay is open for the successor and survives the night", async () => {
      const [plain, unknown, outsiders, planned] = [
        await mine(),
        await mine(),
        await mine(),
        await mine(),
      ];
      const part = await mine({ noteId: outsiders, inherits: true });
      await client.query(
        `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = $1`,
        [unknown],
      );
      await leave();
      for (const id of [plain, unknown, outsiders, planned, part])
        expect((await marksOf(id)).lockedAt).not.toBeNull();
      // Both came up after the lock.
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === outsiders,
        hasScheduled: id === planned,
      }));
      expect((await erase()).failures).toEqual([]);
      const { counts } = await accessPurgeJob(new Date(Date.now() + 31 * DAY));
      expect(counts).toEqual({ purged: 0, skipped: 0, waiting: 0 });
      expect(await ownerOf(plain)).toBeUndefined();
      for (const id of [unknown, outsiders, planned, part]) {
        expect(await ownerOf(id)).toBe(successor);
        expect(await marksOf(id)).toEqual({
          lockedAt: null,
          deletedAt: null,
          purgeAfter: null,
        });
        expect(
          await levelOfSuccessor(id === part ? "note_section" : "note", id),
        ).toBe("owner");
      }
      // Nothing waits for a purge any more, so no row of the case keeps his id.
      const { rows } = await client.query(
        `SELECT 1 FROM access_offboarding_items WHERE user_id = $1`,
        [leaver],
      );
      expect(rows).toEqual([]);
    });

    it("a date he set himself in his trash stays", async () => {
      const [deletedAt, purgeAfter, lockedAt] = [
        new Date(Date.now() - DAY),
        new Date(Date.now() + 5 * DAY),
        new Date(),
      ];
      const id = await mine({ deletedAt, purgeAfter, lockedAt });
      types.note.offboardingFacts = facts(() => ({ holdsOutsiderData: true }));
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(id)).toBe(successor);
      expect(await marksOf(id)).toEqual({
        lockedAt: null,
        deletedAt,
        purgeAfter,
      });
    });

    it("attack: the hand-over of everything, which judges nothing, opens nothing", async () => {
      const id = await mine({ lockedAt: new Date() });
      await withAccessTx((sql) =>
        handOver(sql, {
          organisationId: org.id,
          type: "note",
          fromUserId: leaver,
          toUserId: successor,
        }),
      );
      expect(await levelOfSuccessor("note", id)).toBeNull();
    });
  });

  describe("somebody with very many things", () => {
    const LAST_LINE = "api_keys_worker";
    const many = async (
      count: number,
      type: "note" | "note_section" = "note",
      noteId?: string,
    ) => {
      const ids = Array.from({ length: count }, () => randomUUID());
      await client.query(
        `INSERT INTO ${type}s (id, "organisationId", ${noteId ? `"noteId", "inherits",` : ""} title, body, "ownerUserId", "createdBy", "accessKeys", "updatedAt")
         SELECT id, $2, ${noteId ? "$4, true," : ""} 'Many', '', $3, $3, ARRAY['user:' || $3], now() FROM unnest($1::text[]) AS t(id)`,
        [ids, org.id, leaver, ...(noteId ? [noteId] : [])],
      );
      return ids;
    };
    const left = async () =>
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM (SELECT 1 FROM notes WHERE "ownerUserId" = $1
             UNION ALL SELECT 1 FROM note_sections WHERE "ownerUserId" = $1) AS his`,
          [leaver],
        )
      ).rows[0]!.n;

    it("a run that breaks off is not lost: the next one finds less, and what stays is the successor's", async () => {
      const ids = await many(230);
      const kept = ids.slice(0, 40);
      const parts = await many(30, "note_section", kept[0]);
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: kept.some((one) => one === id),
      }));
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      vi.spyOn(PERSON_EXECUTORS, LAST_LINE).mockRejectedValueOnce(
        new Error("the last line fails"),
      );
      const broken = await erase();
      expect(broken.ok).toBe(false);
      expect(broken.failures.join()).not.toContain("nothing was erased");
      expect(broken.items).toContainEqual(
        expect.objectContaining({
          target: "notes.ownerUserId",
          action: "delete_rows",
          itemCount: 190,
          outcome: "success",
        }),
      );
      expect(broken.items).toContainEqual(
        expect.objectContaining({
          target: "notes.ownerUserId",
          action: "reassign_rows",
          itemCount: 41,
          outcome: "success",
        }),
      );
      expect(await left()).toBe(0);
      for (const id of [...kept, ...parts, shared])
        expect(await ownerOf(id)).toBe(successor);
      expect((await erase()).failures).toEqual([]);
    }, 60_000);

    it("the time is up: not done, with the number, nothing handed over, and every run comes further", async () => {
      await many(60);
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      const run = () =>
        settleInBatches({
          organisationId: org.id,
          userId: leaver,
          toUserId: successor,
          types: ["note_section", "note"],
          until: 0,
          log: () => undefined,
        });
      expect(await run()).toEqual({
        settled: [{ type: "note", erased: 25, handedOver: 0 }],
        open: "NOT_ASKED",
      });
      expect(await ownerOf(shared)).toBe(leaver);
      for (const erased of [25, 10])
        expect(await run()).toMatchObject({ settled: [{ erased }] });
      expect(await run()).toEqual({
        settled: [{ type: "note", erased: 0, handedOver: 1 }],
        open: null,
      });
      expect(await left()).toBe(0);
    });

    const step = () =>
      settleInBatches({
        organisationId: org.id,
        userId: leaver,
        toUserId: successor,
        types: ["note_section", "note"],
        until: 0,
        log: () => undefined,
      });

    it("only things that have to stay, and no time: every run hands some over", async () => {
      const ids = await many(60);
      await client.query(
        `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = ANY($1)`,
        [ids],
      );
      for (const rest of [35, 10, 0]) {
        expect((await step()).settled).toEqual([
          { type: "note", erased: 0, handedOver: rest === 0 ? 10 : 25 },
        ]);
        expect(await left()).toBe(rest);
      }
      expect(await step()).toEqual({ settled: [], open: null });
      for (const id of ids) expect(await ownerOf(id)).toBe(successor);
    });

    it("the text of a kept note, and no time: every run comes further, and his accounts in it are never handed on", async () => {
      const note = await mine();
      const parts = await many(60, "note_section", note);
      const accounts = await many(5, "note_section", note);
      const secret = await mine({ noteId: note });
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === note,
      }));
      types.note_section.offboardingFacts = facts((id) => ({
        personal: accounts.some((one) => one === id),
      }));
      for (let before = await left(), runs = 0; before > 0; runs += 1) {
        expect(runs).toBeLessThan(6);
        await step();
        const after = await left();
        expect(after).toBeLessThan(before);
        before = after;
      }
      for (const id of [note, ...parts])
        expect(await ownerOf(id)).toBe(successor);
      for (const id of [...accounts, secret])
        expect(await ownerOf(id)).toBeUndefined();
    });

    /** What goes before the transaction for types with a step outside. Every look at the clock takes a second. */
    const outsideFirst = async (seconds: number) => {
      const start = Date.now();
      let clock = 0;
      const now = vi
        .spyOn(Date, "now")
        .mockImplementation(() => start + 1000 * clock++);
      try {
        const answers = [];
        for (const type of ["note_section", "note"] as const) {
          const answer = await eraseOutsideFirst(
            { organisationId: org.id, type, userId: leaver },
            {
              toUserId: successor,
              log: () => undefined,
              until: start + 1000 * seconds,
            },
          );
          answers.push(answer);
          if (answer.open.length > 0) break;
        }
        return answers;
      } finally {
        now.mockRestore();
      }
    };

    it("with a step outside, only things that have to stay, and too little time: every run hands some over", async () => {
      const ids = await many(60);
      const ran = outside(types.note, () => "done");
      types.note.offboardingFacts = facts(() => ({ hasScheduled: true }));
      for (let before = 60, runs = 0; before > 0; runs += 1) {
        expect(runs).toBeLessThan(60);
        await outsideFirst(30);
        const after = await left();
        expect(after).toBeLessThan(before);
        before = after;
      }
      expect(ran).toEqual([]);
      for (const id of ids) expect(await ownerOf(id)).toBe(successor);
    });

    it("attack: with a step outside, a kept note never goes while an account in it is still there", async () => {
      const note = await mine();
      const parts = await many(40, "note_section", note);
      const accounts = await many(30, "note_section", note);
      let up = false;
      const ran = outside(types.note_section, (id) =>
        up || id !== accounts[0] ? "done" : { later: "PROVIDER_DOWN" },
      );
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === note,
      }));
      types.note_section.offboardingFacts = facts((id) => ({
        personal: accounts.some((one) => one === id),
      }));
      const [first] = await outsideFirst(100_000);
      expect(first).toMatchObject({ erased: 29, open: ["ERASE_LATER"] });
      for (const id of [note, accounts[0]!, ...parts])
        expect(await ownerOf(id)).toBe(leaver);
      up = true;
      for (const { open } of await outsideFirst(100_000))
        expect(open).toEqual([]);
      expect(await ownerOf(note)).toBe(successor);
      // From here on the other parts follow the successor, and go with what others saw.
      while ((await step()).open !== null)
        expect(await left()).toBeLessThan(40);
      for (const id of parts) expect(await ownerOf(id)).toBe(successor);
      expect(new Set(ran)).toEqual(new Set(accounts));
      expect(await left()).toBe(0);
    }, 60_000);

    it("the whole deletion with a step outside: a line says what was handed over", async () => {
      await many(201);
      outside(types.note, () => "done");
      types.note.offboardingFacts = facts(() => ({ hasScheduled: true }));
      const answer = await erase();
      expect(answer.failures).toEqual([]);
      expect(answer.items).toContainEqual(
        expect.objectContaining({
          target: "notes.ownerUserId",
          action: "reassign_rows",
          itemCount: 201,
          detail: expect.stringContaining("small steps"),
        }),
      );
      expect(await left()).toBe(0);
    }, 60_000);

    it("very many shared things go in small steps too, not all in the last transaction", async () => {
      const ids = await many(201);
      await client.query(
        `UPDATE notes SET "firstSharedAt" = now() WHERE id = ANY($1)`,
        [ids],
      );
      vi.spyOn(PERSON_EXECUTORS, LAST_LINE).mockRejectedValueOnce(
        new Error("the last line fails"),
      );
      expect((await erase()).ok).toBe(false);
      expect(await left()).toBe(0);
      for (const id of ids) expect(await ownerOf(id)).toBe(successor);
    }, 60_000);

    it("his own account of a kept type in a kept note: it is erased, the note goes to the successor, and no run is stopped by it", async () => {
      const note = await mine();
      const account = await mine({ noteId: note, inherits: true });
      types.note.offboardingFacts = facts(() => ({ holdsOutsiderData: true }));
      types.note_section.offboardingFacts = facts(() => ({ personal: true }));
      types.note_section.retention = "keep";
      const { open } = await settleInBatches({
        organisationId: org.id,
        userId: leaver,
        toUserId: successor,
        types: ["note_section", "note"],
        until: Date.now() + 60_000,
        log: () => undefined,
      });
      expect(open).toBeNull();
      expect(await ownerOf(note)).toBe(successor);
      expect(await ownerOf(account)).toBeUndefined();
    });

    it("the writes close: not done, nothing more is touched", async () => {
      await many(201);
      await closeWrites(org.id, { wait: async () => undefined });
      expect(
        await settleInBatches({
          organisationId: org.id,
          userId: leaver,
          toUserId: successor,
          types: ["note_section", "note"],
          until: Date.now() + 60_000,
          log: () => undefined,
        }),
      ).toEqual({ settled: [], open: "PAUSED" });
      expect(await left()).toBe(201);
      await openWrites(org.id);
    });
  });

  describe("attack: his own outside account that nobody else can use today", () => {
    const setUp = async (shape: string) => {
      const ofPerson = new Set<string>();
      const about = facts((id) => ({
        personal: ofPerson.has(id),
        holdsOutsiderData: id === part,
      }));
      let part: string | null = null;
      types.note.offboardingFacts = about;
      types.note_section.offboardingFacts = about;
      const note = await mine();
      let account = note;
      if (shape === "shared once")
        await client.query(
          `UPDATE notes SET "firstSharedAt" = now() WHERE id = $1`,
          [note],
        );
      if (shape === "in a note that was shared once") {
        account = await mine({ noteId: note, inherits: true });
        await client.query(
          `UPDATE notes SET "firstSharedAt" = now() WHERE id = $1`,
          [note],
        );
      }
      if (shape === "with a part that holds data of outsiders")
        part = await seedThing(client, org, { noteId: note });
      if (shape === "shared by the old column")
        await client.query(
          `UPDATE notes SET visibility = 'ORGANISATION' WHERE id = $1`,
          [note],
        );
      ofPerson.add(account);
      return { account, note, part };
    };
    const lock = async (id: string) => {
      for (const table of ["notes", "note_sections"])
        await client.query(
          `UPDATE ${table} SET "lockedAt" = now(), "purgeAfter" = now() + interval '30 days' WHERE id = $1`,
          [id],
        );
    };
    const lockOf = async (id: string) =>
      (
        await client.query<{ locked: Date | null }>(
          `SELECT "lockedAt" AS locked FROM notes WHERE id = $1
           UNION ALL SELECT "lockedAt" FROM note_sections WHERE id = $1`,
          [id],
        )
      ).rows[0]?.locked;
    const filler = async (count: number) => {
      const ids = Array.from({ length: count }, () => randomUUID());
      await client.query(
        `INSERT INTO notes (id, "organisationId", title, body, "ownerUserId", "createdBy", "accessKeys", "updatedAt")
         SELECT id, $2, 'Many', '', $3, $3, ARRAY['user:' || $3], now() FROM unnest($1::text[]) AS t(id)`,
        [ids, org.id, leaver],
      );
      return ids;
    };

    // The package refuses to erase these. Until it does not, "not done" is the only right answer.
    const REFUSED = [
      ["shared once", "PRIVATE_ACCOUNT_WAS_SHARED"],
      ["with a part that holds data of outsiders", "PRIVATE_ACCOUNT_MUST_KEEP"],
    ] as const;
    /** No hand-over takes these, whatever the deletion does with them. */
    const NEVER_HANDED_OVER = [
      ...REFUSED.map(([shape]) => shape),
      "in a note that was shared once",
    ];

    // Locked, only his own history counts: the note around it says nothing (contract 24z.18 c).
    it.each([false, true])(
      "in a note that was shared once, locked (with a step outside: %s): it is erased at once, and the note is the successor's",
      async (withOutside) => {
        const { account, note } = await setUp("in a note that was shared once");
        const ran = withOutside
          ? outside(types.note_section, () => "done")
          : [];
        await lock(account);
        const answer = await erase();
        expect(answer.failures).toEqual([]);
        expect(answer.ok).toBe(true);
        expect(ran).toEqual(withOutside ? [account] : []);
        expect(await ownerOf(account)).toBeUndefined();
        expect(await ownerOf(note)).toBe(successor);
      },
    );

    it("in a note that was shared once, and more than 200 things: the account goes with the others, what was shared is handed over", async () => {
      const { account, note } = await setUp("in a note that was shared once");
      await lock(account);
      const plain = await filler(201);
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      expect((await erase()).failures).toEqual([]);
      for (const id of [account, ...plain])
        expect(await ownerOf(id)).toBeUndefined();
      for (const id of [note, shared])
        expect(await ownerOf(id)).toBe(successor);
    }, 60_000);

    // The fence: an account at work is judged with the note it follows, as before.
    it.each([false, true])(
      "in a note that was shared once, neither locked nor in the trash (with a step outside: %s): not done, still his",
      async (withOutside) => {
        const { account, note } = await setUp("in a note that was shared once");
        const ran = withOutside
          ? outside(types.note_section, () => "done")
          : [];
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.failures.join()).toContain("PRIVATE_ACCOUNT_WAS_SHARED");
        expect(ran).toEqual([]);
        for (const id of [account, note])
          expect(await ownerOf(id)).toBe(leaver);
      },
    );

    it.each(
      REFUSED.flatMap(([shape, code]) =>
        [false, true].map((step) => [shape, step, code] as const),
      ),
    )(
      "%s (with a step outside: %s): not done, still his and still locked",
      async (shape, withOutside, code) => {
        const { account, note } = await setUp(shape);
        const ran = withOutside
          ? outside(
              account === note ? types.note : types.note_section,
              () => "done",
            )
          : [];
        await lock(account);
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.failures.join()).toContain(code);
        expect(ran).toEqual([]);
        for (const id of [account, note])
          expect(await ownerOf(id)).toBe(leaver);
        expect(await lockOf(account)).toBeInstanceOf(Date);
      },
    );

    it.each(REFUSED)(
      "%s, and more than 200 things: the others go, the account stays his and locked",
      async (shape, code) => {
        const { account, note } = await setUp(shape);
        await lock(account);
        const plain = await filler(201);
        const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
        const answer = await erase();
        expect(answer.failures.join()).toContain(code);
        expect(await lockOf(account)).toBeInstanceOf(Date);
        for (const id of [account, note, shared])
          expect(await ownerOf(id)).toBe(leaver);
        for (const id of plain) expect(await ownerOf(id)).toBeUndefined();
      },
      60_000,
    );

    it.each([0, 201])(
      "shared by the old column, which nobody reads any more: erased (beside %i others)",
      async (others) => {
        const { account } = await setUp("shared by the old column");
        await filler(others);
        await lock(account);
        expect((await erase()).failures).toEqual([]);
        expect(await ownerOf(account)).toBeUndefined();
      },
      60_000,
    );

    it.each(NEVER_HANDED_OVER)(
      "%s: a Lab that only hands over is stopped too",
      async (shape) => {
        const { account, note } = await setUp(shape);
        await lock(account);
        for (const type of ["note", "note_section"] as const)
          await withAccessTx((sql) =>
            handOver(sql, {
              organisationId: org.id,
              type,
              fromUserId: leaver,
              toUserId: successor,
              everSharedOnly: true,
            }),
          ).catch((error: Error) => error);
        for (const id of [account, note])
          expect(await ownerOf(id)).toBe(leaver);
        expect(await lockOf(account)).toBeInstanceOf(Date);
      },
    );

    /** The normal order: he leaves first, inventory and hand-over, and is erased later. */
    const leaves = async () => {
      const whose = {
        caseId: randomUUID(),
        organisationId: org.id,
        userId: leaver,
      };
      const common = {
        transaction: <T>(work: (sql: SqlExecutor) => Promise<T>) =>
          withAccessTx((sql) => work(sql)),
        registry: accessRegistry,
        log: () => undefined,
      };
      const listed = await offboardingInventory({
        ...common,
        body: { ...whose, adminUserId: successor, ordinaryMember: true },
        admin: null,
        products: null,
      });
      expect(listed.ok).toBe(true);
      const done = await offboardingExecute({
        ...common,
        body: { ...whose, successorUserId: successor },
      });
      expect(done).toMatchObject({ ok: true, answer: { changed: [] } });
    };
    /** A note that goes to the successor although nobody stands on it, and his account in it. */
    const accountInside = async (shape: string) => {
      const note = await mine();
      const account = await mine({ noteId: note, inherits: true });
      const about = facts((id) => ({
        personal: id === account,
        holdsOutsiderData: id === note && shape === "holds data of outsiders",
      }));
      types.note.offboardingFacts = about;
      types.note_section.offboardingFacts = about;
      if (shape === "was shared once")
        await client.query(
          `UPDATE notes SET "firstSharedAt" = now() WHERE id = $1`,
          [note],
        );
      return { note, account };
    };
    const HANDED_ON = ["was shared once", "holds data of outsiders"] as const;

    it.each(
      HANDED_ON.flatMap((shape) =>
        [false, true].flatMap((step) =>
          [0, 201].map((others) => [shape, step, others] as const),
        ),
      ),
    )(
      "he left before, and the note around it, which %s, is the successor's (with a step outside: %s, beside %i others): the locked account is erased with him at once",
      async (shape, withOutside, others) => {
        const { note, account } = await accountInside(shape);
        const ran = withOutside
          ? outside(types.note_section, () => "done")
          : [];
        const plain = await filler(others);
        await leaves();
        expect(await ownerOf(note)).toBe(successor);
        expect(await lockOf(account)).toBeInstanceOf(Date);
        const answer = await erase();
        expect(answer.failures).toEqual([]);
        expect(answer.ok).toBe(true);
        expect(ran).toEqual(withOutside ? [account] : []);
        for (const id of [account, ...plain])
          expect(await ownerOf(id)).toBeUndefined();
        expect(await ownerOf(note)).toBe(successor);
      },
      60_000,
    );

    it.each(HANDED_ON)(
      "he left before, and nobody deletes him: the night erases the locked account in a note that %s",
      async (shape) => {
        const { note, account } = await accountInside(shape);
        await leaves();
        await accessPurgeJob(new Date(Date.now() + 31 * DAY));
        expect(await ownerOf(account)).toBeUndefined();
        expect(await ownerOf(note)).toBe(successor);
      },
    );

    it.each(["locked", "in his own trash"])(
      "he left before, and the successor shares the note since, the account is %s: it is erased, never opened or handed over",
      async (state) => {
        const { note, account } = await accountInside("was shared once");
        if (state === "in his own trash")
          await client.query(
            `UPDATE note_sections SET "deletedAt" = now(), "deletedBy" = $2, "purgeAfter" = now() + interval '30 days' WHERE id = $1`,
            [account, leaver],
          );
        await leaves();
        expect(await ownerOf(note)).toBe(successor);
        expect(await ownerOf(account)).toBe(leaver);
        await seedEntry(client, org, "note", note, `user:${colleague}`, "see");
        expect((await erase()).failures).toEqual([]);
        expect(await ownerOf(account)).toBeUndefined();
        expect(await ownerOf(note)).toBe(successor);
      },
    );

    it.each(HANDED_ON)(
      "he left before, and a Lab only hands over: the account in a note that %s is not among it",
      async (shape) => {
        const { account } = await accountInside(shape);
        await leaves();
        await expect(
          withAccessTx((sql) =>
            handOver(sql, {
              organisationId: org.id,
              type: "note_section",
              fromUserId: leaver,
              toUserId: successor,
              everSharedOnly: true,
            }),
          ),
        ).rejects.toThrow("PRIVATE_ACCOUNT_NOT_ERASED");
        expect(await ownerOf(account)).toBe(leaver);
        expect(await lockOf(account)).toBeInstanceOf(Date);
      },
    );

    it("in his trash, in a note he shares today: it goes to the successor with the note", async () => {
      const note = await mine({ entries: [[`user:${colleague}`, "see"]] });
      const account = await mine({
        noteId: note,
        inherits: true,
        deletedAt: new Date(),
        deletedBy: leaver,
        purgeAfter: new Date(Date.now() + 30 * DAY),
      });
      types.note_section.offboardingFacts = facts(() => ({ personal: true }));
      expect((await erase()).failures).toEqual([]);
      for (const id of [note, account])
        expect(await ownerOf(id)).toBe(successor);
    });

    it("a kept part he owns himself does not take the account along", async () => {
      const account = await mine();
      const part = await mine({ noteId: account, inherits: true });
      const about = facts((id) => ({
        personal: id === account,
        holdsOutsiderData: id === part,
      }));
      types.note.offboardingFacts = about;
      types.note_section.offboardingFacts = about;
      expect((await erase()).ok).toBe(false);
      await filler(201);
      expect((await erase()).ok).toBe(false);
      expect(await ownerOf(account)).toBe(leaver);
    }, 60_000);

    it("what he shares today goes to the successor: by its own list, by the note around it, by a part nobody owns", async () => {
      const see: ThingSeed["entries"] = [[`user:${colleague}`, "see"]];
      const listed = await mine({ entries: see });
      const around = await mine({ entries: see });
      const inside = await mine({ noteId: around, inherits: true });
      const holder = await mine();
      await seedThing(client, org, {
        noteId: holder,
        entries: see,
      });
      const accounts = [listed, inside, holder];
      const about = facts((id) => ({ personal: accounts.includes(id) }));
      types.note.offboardingFacts = about;
      types.note_section.offboardingFacts = about;
      expect((await erase()).failures).toEqual([]);
      for (const id of accounts) expect(await ownerOf(id)).toBe(successor);
    });
  });

  it("the writes close while the other product is asked: not done, every thing untouched", async () => {
    const [used, plain] = [await mine(), await mine()];
    await seedEntry(client, org, "note", used, `cap:${randomUUID()}`, "see");
    askInstead({
      thingsSummary: async () => {
        await closeWrites(org.id, { wait: async () => undefined });
        return { items: [] };
      },
    });
    const answer = await erase();
    expect(answer.failures.join()).toContain("changes are paused");
    for (const id of [used, plain]) expect(await ownerOf(id)).toBe(leaver);
    await openWrites(org.id);
  });

  it("the text in The Brain is gone and the transaction fails: it does not say that nothing was erased", async () => {
    resetBrainClientForTests();
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) =>
        Response.json({
          success: true,
          data: String(input).endsWith("/api/on-behalf/token")
            ? {
                token: "obo",
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
              }
            : { deleted: 1 },
        }),
      ),
    );
    try {
      const note = await mine();
      vi.spyOn(PERSON_EXECUTORS, "api_keys_worker").mockRejectedValueOnce(
        new Error("the last line fails"),
      );
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain(
        "The Brain has already forgotten",
      );
      expect(answer.failures.join()).toContain("transaction rolled back");
      expect(answer.failures.join()).not.toContain("nothing was erased");
      expect(await ownerOf(note)).toBe(leaver);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetBrainClientForTests();
    }
  });

  describe("with a step outside", () => {
    it("two types with one: they share the time, it is not counted anew for each", async () => {
      const [note, section] = [
        await mine(),
        await mine({
          noteId: await seedThing(client, org, { ownerUserId: colleague }),
        }),
      ];
      const start = Date.now();
      let clock = 0;
      vi.spyOn(Date, "now").mockImplementation(() => start + clock);
      outside(types.note_section, () => {
        clock = 61_000;
        return "done";
      });
      const ran = outside(types.note, () => "done");
      const answer = await erase();
      expect(answer.failures.join()).toContain("NOT_ASKED");
      expect(ran).toEqual([]);
      expect(await ownerOf(section)).toBeUndefined();
      expect(await ownerOf(note)).toBe(leaver);
    });

    it("it says later: not done, the successor got nothing, and the next run completes it", async () => {
      let up = false;
      const [slow, quick] = [await mine(), await mine()];
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      const ran = outside(types.note, (id) =>
        id === quick || up ? "done" : { later: "BRAIN_DOWN" },
      );
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(ran.sort()).toEqual([slow, quick].sort());
      expect(await ownerOf(quick)).toBeUndefined();
      for (const id of [slow, shared]) expect(await ownerOf(id)).toBe(leaver);
      // It must not claim that nothing was erased.
      expect(answer.items.filter(({ store }) => store === "postgres")).toEqual([
        expect.objectContaining({
          target: "notes.ownerUserId",
          itemCount: 1,
          outcome: "failed",
          detail: expect.stringContaining("ERASE_LATER"),
        }),
      ]);
      up = true;
      expect((await erase()).ok).toBe(true);
      expect(await ownerOf(slow)).toBeUndefined();
      expect(await ownerOf(shared)).toBe(successor);
    });

    it("a refusal stops the run before anything outside is touched", async () => {
      const note = await mine();
      const ran = outside(types.note, () => "done");
      types.note.offboardingFacts = undefined;
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain("FACTS_MISSING");
      expect(ran).toEqual([]);
      expect(await ownerOf(note)).toBe(leaver);
    });

    it("what has to stay goes to the successor, and its outside is never touched", async () => {
      const [kept, plain] = [await mine(), await mine()];
      const follows = await mine({ noteId: kept, inherits: true });
      const gone = await mine({ noteId: plain, inherits: true });
      const ran = outside(types.note_section, () => "done");
      types.note.offboardingFacts = facts((id) => ({
        holdsOutsiderData: id === kept,
      }));
      const answer = await erase();
      expect(answer.failures).toEqual([]);
      expect(ran).toEqual([gone]);
      for (const id of [kept, follows])
        expect(await ownerOf(id)).toBe(successor);
      for (const id of [plain, gone]) expect(await ownerOf(id)).toBeUndefined();
      expect(answer.items).toContainEqual(
        expect.objectContaining({
          target: "notes.ownerUserId",
          itemCount: 1,
          outcome: "success",
        }),
      );
    });

    it("something that came up since the step outside rolls everything back, and is not handed on", async () => {
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      let late = "";
      await mine();
      outside(types.note, async () => {
        late = await mine();
        return "done" as const;
      });
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.items[0]?.detail).not.toContain("nothing was erased");
      for (const id of [late, shared]) expect(await ownerOf(id)).toBe(leaver);
    });

    it("the writes close while it runs: not done, and nothing in the rest is touched", async () => {
      const [first, shared] = [
        await mine(),
        await mine({ entries: [[`user:${colleague}`, "see"]] }),
      ];
      outside(types.note, async () => {
        await closeWrites(org.id, { wait: async () => undefined });
        return "done" as const;
      });
      const answer = await erase();
      expect(answer.failures.join()).toContain("PAUSED");
      for (const id of [first, shared]) expect(await ownerOf(id)).toBe(leaver);
      await openWrites(org.id);
    });

    it("attack: inside the transaction such a thing is never erased without its step", async () => {
      const note = await mine();
      const ran = outside(types.note, () => "done");
      await expect(
        withAccessTx((sql) =>
          eraseNeverShared(sql, {
            organisationId: org.id,
            type: "note",
            userId: leaver,
          }),
        ),
      ).rejects.toThrow(/OUTSIDE_FIRST/);
      expect(ran).toEqual([]);
      expect(await ownerOf(note)).toBe(leaver);
    });

    it("the nightly job counts what waits for the outside, and only then", async () => {
      const due = { deletedAt: new Date(0), purgeAfter: new Date(0) };
      const note = await mine(due);
      let up = false;
      outside(types.note, () => (up ? "done" : { later: "BRAIN_DOWN" }));
      expect((await accessPurgeJob(new Date())).counts).toEqual({
        purged: 0,
        skipped: 0,
        waiting: 0,
        later: 1,
      });
      up = true;
      expect((await accessPurgeJob(new Date())).counts).toEqual({
        purged: 1,
        skipped: 0,
        waiting: 0,
      });
      expect(await ownerOf(note)).toBeUndefined();
    });
  });

  describe("creating for the place and for a person", () => {
    /** As a service of a Lab does it. */
    const create = async (
      caller: Parameters<typeof ownershipOfNew>[0],
      options: Omit<Parameters<typeof ownershipOfNew>[2], "insideParent"> = {},
    ) => {
      const ownership = await ownershipOfNew(caller, "note", {
        insideParent: false,
        ...options,
      });
      const id = await withAccessTx(async (sql, tx) => {
        const row = await tx.note.create({
          data: {
            organisationId: org.id,
            title: "Made",
            body: "",
            createdBy: ownership.createdBy,
          },
        });
        await writeThing(sql, {
          ref: { type: "note", id: row.id, organisationId: org.id },
          caller,
          op: "create",
          ownership,
        });
        return row.id;
      });
      const { rows: entries } = await client.query(
        `SELECT principal, level FROM access_entries WHERE object_id = $1 ORDER BY principal`,
        [id],
      );
      const { rows: events } = await client.query(
        `SELECT DISTINCT actor_user_id AS actor FROM access_events WHERE object_id = $1`,
        [id],
      );
      const row = await db.note.findUniqueOrThrow({
        where: { id },
        select: { ownerUserId: true, managedBy: true, createdBy: true },
      });
      return { row, entries, actors: events.map(({ actor }) => actor) };
    };
    const job = () => platformAccess.ownJobCaller(org.id);
    const own = () => ({
      principal: `svc:examplelab:${org.id}`,
      level: "change",
    });

    it("a type of the place: the list of the type, and the product only where no person acted", async () => {
      const company = { principal: `org:${org.id}`, level: "see" };
      types.note.placeAtCreate = (organisationId: string) => ({
        entries: [{ principal: `org:${organisationId}`, level: "see" }],
      });
      const { caller } = await actorOf(org.id, { userId: leaver });
      // The answer of the platform "nobody may share with everybody" changes nothing here (24y.4).
      const strict = {
        ...caller,
        context: { ...caller.context!, membersMayShareOrg: false },
      };
      for (const person of [caller, strict])
        expect(await create(person)).toMatchObject({
          row: { ownerUserId: null, managedBy: org.place, createdBy: leaver },
          entries: [company],
        });
      expect(await create(job())).toMatchObject({
        row: { ownerUserId: null, managedBy: org.place, createdBy: null },
        entries: [company, own()],
      });
      await expect(
        ownershipOfNew(
          platformAccess.companyKeyCaller({
            id: "k",
            organisationId: org.id,
            scopes: [],
          }),
          "note",
          {
            insideParent: false,
            forPersonUserId: leaver,
          },
        ),
      ).rejects.toThrow(/Only a job/);
    });

    it("an admin puts a thing into the place: the place holds it, no entry, his name in the protocol", async () => {
      const { caller: askedBy } = await actorOf(org.id, {
        userId: leaver,
        admin: true,
      });
      expect(await create(job(), { askedBy })).toEqual({
        row: { ownerUserId: null, managedBy: org.place, createdBy: null },
        entries: [],
        actors: [leaver],
      });
    });

    it("a job makes something for a member: his, nobody created it, and nothing for somebody who left", async () => {
      vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
      vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
      let gone = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            success: true,
            data: {
              userId: leaver,
              organisationId: org.id,
              email: null,
              orgRole: "member",
              revokedAt: null,
              memberActive: !gone,
              collections: [],
              settings: {
                membersMayShareOrg: true,
                membersMayCreateCollections: true,
              },
              product: {
                key: "examplelab",
                productRole: "user",
                mayPublish: false,
                releaseStep: null,
                accessMode: "assigned",
                personalAllowed: true,
                governed: true,
              },
              grantedObjects: {},
              grantedLevels: {},
            },
          }),
        ),
      );
      try {
        expect(await create(job(), { forPersonUserId: leaver })).toMatchObject({
          row: { ownerUserId: leaver, managedBy: null, createdBy: null },
          entries: [own()],
        });
        gone = true;
        platformAccess.accessClient.clear();
        const before = await db.note.count({
          where: { organisationId: org.id },
        });
        await expect(
          create(job(), { forPersonUserId: leaver }),
        ).rejects.toMatchObject({ code: "forbidden" });
        expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
          before,
        );
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
  });
});

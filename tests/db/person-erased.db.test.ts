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

import type { SqlExecutor } from "@/lib/platform-client/core/access-list";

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
const { eraseNeverShared, handOver, neverShared } =
  await import("@/lib/access/hand-over");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { ownershipOfNew } = await import("@/lib/access/ownership");
const { accessRegistry } = await import("@/lib/access/registry");
const { writeThing } = await import("@/lib/access/write");
const platformAccess = await import("@/lib/platform/access");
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
    delete (pendingSources as { products?: unknown }).products;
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
      Object.assign(pendingSources, {
        products: {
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

  describe("with a step outside", () => {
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

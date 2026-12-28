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

vi.mock("server-only", () => ({}));

import type { ThingHooks } from "@/lib/platform-client/core/access-list";

import { testDatabaseUrl } from "./database-url";
import { actorOf, companyKeyActor, seedThing, type Who } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * The notes functions on the access lists, on real rows: every row of the
 * action table allowed at exactly its level and refused one below, with the
 * same "not found" for whoever sees nothing.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { accessRegistry } = await import("@/lib/access/registry");
const { accessPlatform } = await import("@/lib/access/platform");
const { forgetMaintenance, closeWrites, openWrites } =
  await import("@/lib/access/maintenance");
const notes = await import("@/server/services/notes");

describe.skipIf(!url)("the notes functions on the access lists", () => {
  const client = new Client({ connectionString: url });
  const anna = randomUUID();
  const ben = randomUUID();
  const cleo = randomUUID();
  const team = randomUUID();
  let org: SeededOrg;
  let other: SeededOrg;
  let audit: string[];
  let restoreAudit: () => void;

  const person = (userId: string, over: Partial<Who> = {}) =>
    actorOf(org.id, { userId, ...over });
  const missing = { code: "not_found", message: "Not found." };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(() => {
    forgetMaintenance();
    audit = [];
    restoreAudit = __setAuditWriterForTests(async (_actor, line) => {
      audit.push(
        [
          line.action,
          line.objectId ?? "",
          line.details ? JSON.stringify(line.details) : "",
        ]
          .join(" ")
          .trim(),
      );
      return true;
    });
  });
  afterEach(async () => {
    restoreAudit();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const one of [org, other]) {
      for (const table of ["access_entries", "access_events"])
        await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
          one.id,
        ]);
      await client.query(`DELETE FROM notes WHERE "organisationId" = $1`, [
        one.id,
      ]);
    }
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  const note = (over: Parameters<typeof seedThing>[2] = {}) =>
    seedThing(client, org, { ownerUserId: anna, ...over });

  describe("who sees a note", () => {
    it("see is enough to read, list and count; without an entry the note does not exist", async () => {
      const id = await note({ entries: [[`user:${ben}`, "see"]] });
      expect(await notes.getNote(await person(ben), id)).toMatchObject({
        id,
        access: { level: "see" },
        ownerUserId: anna,
      });
      expect(
        (await notes.listNotes(await person(ben))).map((one) => one.id),
      ).toEqual([id]);
      expect(await notes.countVisibleNotes(await person(ben))).toBe(1);

      const stranger = await person(cleo);
      await expect(notes.getNote(stranger, id)).rejects.toMatchObject(missing);
      await expect(notes.getNote(stranger, randomUUID())).rejects.toMatchObject(
        missing,
      );
      expect(await notes.listNotes(stranger)).toEqual([]);
      expect(await notes.listNotes(stranger, { search: "title" })).toEqual([]);
      expect(await notes.countVisibleNotes(stranger)).toBe(0);
    });

    it("nobody of another organisation, whatever its list says", async () => {
      const id = await note({
        entries: [
          [`org:${org.id}`, "change"],
          [`user:${ben}`, "change"],
        ],
      });
      const foreign = await actorOf(other.id, { userId: ben });
      await expect(notes.getNote(foreign, id)).rejects.toMatchObject(missing);
      await expect(
        notes.updateNote(foreign, id, { title: "x" }),
      ).rejects.toMatchObject(missing);
      await expect(notes.deleteNote(foreign, id)).rejects.toMatchObject(
        missing,
      );
      expect(await notes.countVisibleNotes(foreign)).toBe(0);
    });

    it("an administrator sees a private note no more than anybody else", async () => {
      const id = await note();
      await expect(
        notes.getNote(await person(cleo, { admin: true }), id),
      ).rejects.toMatchObject(missing);
    });

    it("everybody with the link is no sight in lists, not even for a person signed in", async () => {
      const id = await note({ entries: [["public", "see"]] });
      await expect(notes.getNote(await person(ben), id)).rejects.toMatchObject(
        missing,
      );
      expect(await notes.countVisibleNotes(await person(ben))).toBe(0);
    });

    it("a locked note and one in the trash are gone for everybody, the owner included", async () => {
      const trashed = await note({
        entries: [[`user:${ben}`, "change"]],
        deletedAt: new Date(),
      });
      const locked = await note({
        entries: [[`user:${ben}`, "change"]],
        lockedAt: new Date(),
      });
      for (const who of [await person(anna), await person(ben)]) {
        for (const id of [trashed, locked])
          await expect(notes.getNote(who, id)).rejects.toMatchObject(missing);
        expect(await notes.countVisibleNotes(who)).toBe(0);
      }
    });

    it("search reads text of visible notes only, and the limit holds", async () => {
      await note({ title: "Alpha secret" });
      const seen = await note({
        title: "Alpha open",
        entries: [[`team:${team}`, "see"]],
      });
      const who = await person(ben, { teams: [team] });
      expect(
        (await notes.listNotes(who, { search: "alpha" })).map((one) => one.id),
      ).toEqual([seen]);
      expect(
        await notes.listNotes(await person(anna), { limit: 1 }),
      ).toHaveLength(1);
    });
  });

  describe("the old fields, read out of the list", () => {
    it("say private, collection, organisation and custom, and never carry an access field", async () => {
      const cases: [Parameters<typeof seedThing>[2], string, string | null][] =
        [
          [{}, "PRIVATE", null],
          [{ entries: [[`cap:${randomUUID()}`, "change"]] }, "PRIVATE", null],
          [{ entries: [[`team:${team}`, "change"]] }, "COLLECTION", team],
          [
            {
              entries: [
                [`org:${org.id}`, "see"],
                [`user:${ben}`, "change"],
              ],
            },
            "ORGANISATION",
            null,
          ],
          [{ entries: [[`user:${ben}`, "see"]] }, "CUSTOM", null],
          [
            {
              entries: [
                [`team:${team}`, "see"],
                [`team:${randomUUID()}`, "see"],
              ],
            },
            "CUSTOM",
            null,
          ],
          [{ entries: [["public", "see"]] }, "CUSTOM", null],
        ];
      for (const [seed, visibility, collectionId] of cases) {
        const view = await notes.getNote(await person(anna), await note(seed));
        expect(view).toMatchObject({
          visibility,
          collectionId,
          access: { level: "owner" },
        });
        expect(Object.keys(view).sort()).toEqual([
          "access",
          "body",
          "collectionId",
          "createdAt",
          "id",
          "ownerUserId",
          "title",
          "updatedAt",
          "visibility",
        ]);
      }
    });

    it("are accepted when they say what is, and refused when they would change it", async () => {
      const id = await note({ entries: [[`team:${team}`, "change"]] });
      const who = await person(anna);
      expect(
        (
          await notes.updateNote(who, id, {
            title: "New",
            visibility: "collection",
            collectionId: team,
          })
        ).title,
      ).toBe("New");
      for (const patch of [
        { visibility: "private" as const },
        { visibility: "ORGANISATION" as const },
        { collectionId: null },
        { collectionId: randomUUID() },
      ]) {
        await expect(
          notes.updateNote(who, id, { title: "Other", ...patch }),
        ).rejects.toMatchObject({ code: "invalid_request" });
      }
      expect((await notes.getNote(who, id)).title).toBe("New");
      expect(
        (
          await notes.createNote(who, {
            title: "x",
            body: "",
            visibility: "private",
            collectionId: null,
          })
        ).visibility,
      ).toBe("PRIVATE");
      await expect(
        notes.createNote(who, {
          title: "x",
          body: "",
          visibility: "organisation",
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        2,
      );
    });
  });

  describe("creating", () => {
    it("a person owns what he creates, and nobody else sees it", async () => {
      const view = await notes.createNote(await person(anna), {
        title: "Mine",
        body: "text",
      });
      expect(view).toMatchObject({
        title: "Mine",
        ownerUserId: anna,
        visibility: "PRIVATE",
        access: { level: "owner" },
      });
      await expect(
        notes.getNote(await person(ben), view.id),
      ).rejects.toMatchObject(missing);
      expect(audit).toEqual([
        `object.created ${view.id} {"visibility":"private"}`,
      ]);
      expect(
        await db.note.findUnique({
          where: { id: view.id },
          select: { createdBy: true, accessKeys: true },
        }),
      ).toEqual({
        createdBy: anna,
        accessKeys: [`user:${anna}=own`],
      });
    });

    it("a worker key creates at the place of this Lab, for the whole organisation, and is no owner", async () => {
      const key = companyKeyActor(org.id);
      const view = await notes.createNote(key, {
        title: "From a program",
        body: "",
        visibility: "organisation",
      });
      expect(view).toMatchObject({
        ownerUserId: "",
        visibility: "ORGANISATION",
        access: { level: "change" },
      });
      const row = await db.note.findUniqueOrThrow({ where: { id: view.id } });
      expect(row.managedBy).toBe(org.place);
      expect(row.accessKeys).toEqual(
        [
          `${org.place}=own`,
          `key:${key.caller.keyId}=change`,
          `org:${org.id}=change`,
        ].sort(),
      );
      expect(
        (await notes.getNote(await person(ben), view.id)).access.level,
      ).toBe("change");
    });

    it("a refused list write leaves no row behind", async () => {
      const who = await person(anna);
      const nobody = {
        ...who,
        caller: {
          ...who.caller,
          callerKind: "thing" as const,
          personUserId: null,
        },
      };
      await expect(
        notes.createNote(nobody, { title: "x", body: "" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        0,
      );
    });
  });

  describe("changing", () => {
    it("needs change: refused with see and use, not found without sight", async () => {
      const id = await note({
        entries: [
          [`user:${ben}`, "change"],
          [`user:${cleo}`, "use"],
        ],
      });
      expect(
        await notes.updateNote(await person(ben), id, { title: "By Ben" }),
      ).toMatchObject({ title: "By Ben", access: { level: "change" } });
      await expect(
        notes.updateNote(await person(cleo), id, { title: "x" }),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        notes.updateNote(await person(randomUUID()), id, { title: "x" }),
      ).rejects.toMatchObject(missing);
      expect(audit).toEqual([`object.updated ${id}`]);
      expect((await notes.getNote(await person(anna), id)).title).toBe(
        "By Ben",
      );
    });

    it("an erased note stays erased", async () => {
      const id = await note();
      await client.query(
        `UPDATE notes SET title = '[redacted]', body = '', "redactedAt" = now() WHERE id = $1`,
        [id],
      );
      await expect(
        notes.updateNote(await person(anna), id, { title: "back" }),
      ).rejects.toMatchObject({ code: "conflict" });
    });
  });

  describe("deleting is the trash", () => {
    it("needs change; the note is hidden, not erased, and waits for its owner", async () => {
      const id = await note({
        entries: [
          [`user:${ben}`, "change"],
          [`user:${cleo}`, "use"],
        ],
      });
      await expect(
        notes.deleteNote(await person(cleo), id),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        notes.deleteNote(await person(randomUUID()), id),
      ).rejects.toMatchObject(missing);
      expect(await notes.deleteNote(await person(ben), id)).toEqual({
        id,
        deleted: true,
      });
      const row = await db.note.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({
        deletedBy: ben,
        purgeAfter: null,
        title: "A title",
      });
      await expect(notes.getNote(await person(anna), id)).rejects.toMatchObject(
        missing,
      );
      // A second click finds nothing, like everybody else.
      await expect(
        notes.deleteNote(await person(ben), id),
      ).rejects.toMatchObject(missing);
      expect(audit).toEqual([`object.deleted ${id} {"trash":true}`]);
    });

    it("starts the 30 days only for the owner at the screen", async () => {
      const atScreen = await note();
      const byKey = await note();
      await notes.deleteNote(await person(anna), atScreen);
      await notes.deleteNote(await person(anna, { mode: "key" }), byKey);
      const purge = async (id: string) =>
        (await db.note.findUniqueOrThrow({ where: { id } })).purgeAfter;
      expect((await purge(atScreen))!.getTime()).toBeGreaterThan(
        Date.now() + 29 * 86_400_000,
      );
      expect(await purge(byKey)).toBeNull();
    });
  });

  describe("expire-notes", () => {
    const old = new Date(Date.now() - 400 * 86_400_000);
    const run = (over = {}) =>
      notes.expireNotes(companyKeyActor(org.id), {
        olderThanDays: 365,
        dryRun: false,
        ...over,
      });
    beforeEach(() => vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "1"));

    it("erases old notes of this Lab's place and nothing a person or a team manager owns", async () => {
      const gone = await note({
        ownerUserId: null,
        managedBy: org.place,
        createdAt: old,
        entries: [[`org:${org.id}`, "change"]],
      });
      const trashed = await note({
        ownerUserId: null,
        managedBy: org.place,
        createdAt: old,
        deletedAt: new Date(),
      });
      const kept = [
        await note({ ownerUserId: null, managedBy: org.place }),
        await note({ createdAt: old, entries: [[`org:${org.id}`, "change"]] }),
        await note({
          ownerUserId: null,
          managedBy: `group:team-managers:${team}`,
          createdAt: old,
        }),
        await note({
          ownerUserId: null,
          managedBy: org.place,
          createdAt: old,
          lockedAt: new Date(),
        }),
        await seedThing(client, other, {
          ownerUserId: null,
          managedBy: other.place,
          createdAt: old,
        }),
      ];
      expect(await run()).toEqual({ deleted: 2, expired: 2, dryRun: false });
      const left = await db.note.findMany({
        where: { id: { in: [gone, trashed, ...kept] } },
        select: { id: true },
      });
      expect(left.map((row) => row.id).sort()).toEqual([...kept].sort());
      const { rows } = await client.query(
        `SELECT after, actor_user_id FROM access_events WHERE object_id = $1 AND action = 'access.purged'`,
        [gone],
      );
      expect(rows).toEqual([
        { after: { reason: "expired" }, actor_user_id: null },
      ]);
      expect(await db.accessEntry.count({ where: { objectId: gone } })).toBe(0);
      expect(audit).toEqual([
        'examplelab.notes_expired  {"deleted":2,"olderThanDays":365}',
      ]);
    });

    it("the writes close during the first batch: the rest waits, it is said, and the next run erases it", async () => {
      for (let i = 0; i < 51; i += 1)
        await note({
          ownerUserId: null,
          managedBy: org.place,
          createdAt: old,
        });
      // The notes have every hook; the type of the package leaves each one open.
      const hooks = accessRegistry.types.note.hooks as Required<ThingHooks>;
      const real = hooks.onPurge;
      vi.spyOn(hooks, "onPurge").mockImplementationOnce(async (...input) => {
        await closeWrites(org.id, { wait: async () => undefined });
        return real(...input);
      });
      expect(await run()).toEqual({
        deleted: 50,
        expired: 51,
        dryRun: false,
        waiting: 1,
      });
      const left = () => db.note.count({ where: { organisationId: org.id } });
      expect(await left()).toBe(1);
      await openWrites(org.id);
      expect(await run()).toEqual({ deleted: 1, expired: 1, dryRun: false });
      expect(await left()).toBe(0);
    });

    it("leaves a note that holds somebody's own section, and says so in the numbers", async () => {
      const warned = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const id = await note({
        ownerUserId: null,
        managedBy: org.place,
        createdAt: old,
      });
      await client.query(
        `INSERT INTO note_sections (id, "organisationId", "noteId", title, "ownerUserId", inherits, "accessKeys", "updatedAt")
         VALUES ($1, $2, $3, 'Own', $4, false, ARRAY['user:' || $4 || '=own'], now())`,
        [randomUUID(), org.id, id, anna],
      );
      expect(await run()).toEqual({ deleted: 0, expired: 1, dryRun: false });
      expect(warned.mock.calls.join()).toContain("CONTAINS_OTHER_OWNERS");
      expect(audit).toEqual([]);
    });

    it.each([
      ["taken over by a person", `"managedBy" = NULL, "ownerUserId" = $2`],
      ["locked by an offboarding", `"lockedAt" = now(), body = $2`],
    ])(
      "keeps a note that is %s after it was counted and before it is erased",
      async (_what, change) => {
        const id = await note({
          ownerUserId: null,
          managedBy: org.place,
          createdAt: old,
        });
        // Somebody holds the note: it is counted as he found it, and changed when its turn comes.
        await client.query("BEGIN");
        await client.query(`UPDATE notes SET ${change} WHERE id = $1`, [
          id,
          anna,
        ]);
        const { rows: me } = await client.query("SELECT pg_backend_pid() AS pid");
        const running = run();
        const waits = async () =>
          (
            await db.$queryRaw<unknown[]>`
              SELECT 1 FROM pg_stat_activity WHERE ${me[0].pid}::int = ANY(pg_blocking_pids(pid))`
          ).length > 0;
        await vi.waitFor(async () => expect(await waits()).toBe(true), 5_000);
        await client.query("COMMIT");
        expect(await running).toEqual({
          deleted: 0,
          expired: 1,
          dryRun: false,
        });
        expect(await db.note.count({ where: { id } })).toBe(1);
      },
    );

    it("counts only in a dry run, and stops at the deletion guard", async () => {
      await note({ ownerUserId: null, managedBy: org.place, createdAt: old });
      await note({ ownerUserId: null, managedBy: org.place });
      expect(await run({ dryRun: true })).toEqual({
        deleted: 0,
        expired: 1,
        dryRun: true,
      });
      vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "0.1");
      await expect(run()).rejects.toMatchObject({ code: "conflict" });
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        2,
      );
    });

    it("is for a worker key alone", async () => {
      await expect(
        notes.expireNotes(await person(anna), {
          olderThanDays: 1,
          dryRun: false,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    });
  });

  it("makes no note when the writes close while the platform is asked about a capability", async () => {
    const key = companyKeyActor(org.id);
    const run = {
      ...key,
      caller: {
        ...key.caller,
        callerKind: "run",
        reach: "org",
        capabilityId: randomUUID(),
      },
    } as typeof key;
    const asked = vi
      .spyOn(accessPlatform(), "capabilityCircle")
      .mockImplementationOnce(async () => {
        await closeWrites(org.id, { wait: async () => {} });
        return null;
      });
    try {
      await expect(
        notes.createNote(run, { title: "x", body: "" }),
      ).rejects.toMatchObject({ code: "maintenance" });
      expect(asked).toHaveBeenCalledTimes(1);
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        0,
      );
    } finally {
      await openWrites(org.id);
    }
  });

  it("refuses every write while the writes are closed, the same for a note nobody may know about, and reads go on", async () => {
    const id = await note();
    const stranger = await person(cleo);
    await closeWrites(org.id, { wait: async () => {} });
    const refused = { code: "maintenance" };
    await expect(
      notes.createNote(stranger, { title: "x", body: "" }),
    ).rejects.toMatchObject(refused);
    await expect(
      notes.updateNote(stranger, id, { title: "x" }),
    ).rejects.toMatchObject(refused);
    await expect(notes.deleteNote(stranger, id)).rejects.toMatchObject(refused);
    await expect(
      notes.expireNotes(companyKeyActor(org.id), {
        olderThanDays: 1,
        dryRun: false,
      }),
    ).rejects.toMatchObject(refused);
    expect((await notes.getNote(await person(anna), id)).id).toBe(id);
    await openWrites(org.id);
  });
});

import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { testDatabaseUrl } from "./database-url";
import {
  dropOrg,
  seedEntry,
  seedNote,
  seedOrg,
  seedSection,
  type SeededOrg,
} from "./seed";
import { actorOf, seedThing } from "./actors";

/**
 * Ownership goes to a successor through the shared package only: the derived
 * keys follow in the same transaction, so the person who left sees nothing any
 * more and the successor sees it at once.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { accessRegistry } = await import("@/lib/access/registry");
const { writeAccess } = await import("@/lib/platform-client/core/access-list");
const { reassignOwner } = await import("@/server/services/platform-reassign");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const { getNoteSection } = await import("@/server/services/note-sections");

describe.skipIf(!url)("handing things over", () => {
  const client = new Client({ connectionString: url });
  const [leaver, successor, colleague] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  let org: SeededOrg;
  let other: SeededOrg;

  beforeAll(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  const row = async (table: string, id: string) =>
    (
      await client.query(
        `SELECT "ownerUserId" AS owner, "accessKeys" AS keys FROM ${table} WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const sharedNote = async () => {
    const id = await seedNote(client, org, {
      ownerUserId: leaver,
      firstSharedAt: new Date(),
      accessKeys: [
        `user:${leaver}=own`,
        `user:${successor}=see`,
        `user:${colleague}=use`,
      ],
    });
    await seedEntry(client, org, "note", id, `user:${successor}`, "see");
    await seedEntry(client, org, "note", id, `user:${colleague}`, "use");
    return id;
  };
  const events = async (id: string) =>
    (
      await client.query(
        `SELECT action, after FROM access_events WHERE object_id = $1 ORDER BY action`,
        [id],
      )
    ).rows;

  it("reassigns notes and sections, rebuilds their keys and says so in the protocol", async () => {
    const id = await sharedNote();
    const part = await seedSection(client, org, id, {
      ownerUserId: leaver,
      accessKeys: [`user:${leaver}=own`],
    });
    const foreign = await seedNote(client, other, {
      ownerUserId: leaver,
      accessKeys: [`user:${leaver}=own`],
    });

    const out = await reassignOwner(
      org.id.toUpperCase(),
      leaver.toUpperCase(),
      successor.toUpperCase(),
    );
    expect(out.reassigned).toEqual({ note: 1, note_section: 1 });

    expect(await row("notes", id)).toEqual({
      owner: successor,
      keys: expect.arrayContaining([
        `user:${successor}=own`,
        `user:${colleague}=use`,
      ]),
    });
    expect((await row("notes", id)).keys).toHaveLength(2);
    expect(await row("note_sections", part)).toEqual({
      owner: successor,
      keys: [`user:${successor}=own`],
    });
    expect(await row("notes", foreign)).toEqual({
      owner: leaver,
      keys: [`user:${leaver}=own`],
    });
    expect((await events(id)).map((event) => event.action)).toContain(
      "access.owner_changed",
    );
    // The case it needed for that is not left behind as an offboarding of the platform.
    expect(
      (
        await client.query(
          `SELECT 1 FROM access_offboarding_items WHERE organisation_id = $1`,
          [org.id],
        )
      ).rows,
    ).toEqual([]);

    expect((await reassignOwner(org.id, leaver, successor)).reassigned).toEqual(
      { note: 0, note_section: 0 },
    );
  });

  it("finds a note whose owner still stands in the old spelling", async () => {
    const id = await seedNote(client, org, {
      ownerUserId: leaver.toUpperCase(),
      visibility: "ORGANISATION",
    });
    expect(
      (await reassignOwner(org.id, leaver, successor)).reassigned.note,
    ).toBe(1);
    expect((await row("notes", id)).owner).toBe(successor);
  });

  it("does the same when the person is erased, and leaves no key of him anywhere", async () => {
    const id = await sharedNote();
    const part = await seedSection(client, org, id, {
      ownerUserId: leaver,
      firstSharedAt: new Date(),
      accessKeys: [`user:${leaver}=own`],
    });
    expect(
      (await deletePerson(org.id, leaver, successor, randomUUID())).failures,
    ).toEqual([]);
    for (const [table, thing] of [
      ["notes", id],
      ["note_sections", part],
    ]) {
      const now = await row(table, thing);
      expect(now.owner, table).toBe(successor);
      expect(now.keys, table).toContain(`user:${successor}=own`);
      expect(JSON.stringify(now.keys), table).not.toContain(leaver);
    }
    // The protocol keeps the change without the person.
    expect(JSON.stringify(await events(id))).not.toContain(leaver);
  });

  /** Every row the lists hold about one thing. */
  const listRows = async (id: string) => {
    const found: string[] = [];
    for (const table of [
      "access_entries",
      "access_pending_entries",
      "access_blocked",
      "access_consents",
    ]) {
      const { rows } = await client.query(
        `SELECT 1 FROM ${table} WHERE organisation_id = $1 AND object_id = $2`,
        [org.id, id],
      );
      found.push(...rows.map(() => table));
    }
    return found;
  };

  it("keeps a note nobody else ever saw when a section inside it was shared, or belongs to somebody else", async () => {
    const mine = { ownerUserId: leaver };
    const ofCompany = await seedThing(client, org, mine);
    const forAll = await seedThing(client, org, {
      ...mine,
      noteId: ofCompany,
      entries: [[`org:${org.id}`, "see"]],
    });
    const secret = await seedThing(client, org, { ...mine, noteId: ofCompany });
    const ofColleague = await seedThing(client, org, mine);
    const theirs = await seedThing(client, org, {
      noteId: ofColleague,
      ownerUserId: colleague,
    });
    const ofPlace = await seedThing(client, org, mine);
    const managed = await seedThing(client, org, {
      noteId: ofPlace,
      managedBy: org.place,
    });

    expect(
      (await deletePerson(org.id, leaver, successor, randomUUID())).failures,
    ).toEqual([]);

    for (const id of [ofCompany, ofColleague, ofPlace])
      expect((await row("notes", id))?.owner).toBe(successor);
    expect((await row("note_sections", forAll))?.owner).toBe(successor);
    expect((await row("note_sections", theirs))?.owner).toBe(colleague);
    expect(await row("note_sections", managed)).toBeDefined();
    // Whoever could read the shared section still can.
    const reader = await actorOf(org.id, { userId: colleague });
    expect((await getNoteSection(reader, forAll)).id).toBe(forAll);
    // The section nobody else ever saw goes with the person, also out of a note that stays.
    expect(await row("note_sections", secret)).toBeUndefined();
  });

  it("asks who sees the note around a section that follows it", async () => {
    const mine = { ownerUserId: leaver, inherits: true };
    const ofColleague = await seedThing(client, org, {
      ownerUserId: colleague,
    });
    const ofPlace = await seedThing(client, org, { managedBy: org.place });
    const seen = [
      await seedThing(client, org, { ...mine, noteId: ofColleague }),
      await seedThing(client, org, { ...mine, noteId: ofPlace }),
    ];
    // This note stays for the section somebody else reads. Nobody but the person ever saw the other two.
    const own = await seedThing(client, org, { ownerUserId: leaver });
    const read = await seedThing(client, org, {
      ownerUserId: leaver,
      noteId: own,
      entries: [[`user:${colleague}`, "see"]],
    });
    const unseen = [
      await seedThing(client, org, { ...mine, noteId: own }),
      await seedThing(client, org, {
        ownerUserId: leaver,
        noteId: ofColleague,
      }),
    ];

    expect(
      (await deletePerson(org.id, leaver, successor, randomUUID())).failures,
    ).toEqual([]);

    for (const id of [...seen, read])
      expect((await row("note_sections", id))?.owner).toBe(successor);
    expect((await row("notes", own))?.owner).toBe(successor);
    for (const id of unseen)
      expect(await row("note_sections", id)).toBeUndefined();
  });

  it("keeps a section that others saw through its note before it got a list of its own, or was moved", async () => {
    const mine = { ownerUserId: leaver, inherits: true };
    const inNote = async (owner: string, entries: [string, "see"][] = []) =>
      seedThing(client, org, {
        ...mine,
        noteId: await seedThing(client, org, { ownerUserId: owner, entries }),
      });
    const ofColleague = await inNote(colleague);
    const ofReaders = await inNote(leaver, [[`user:${colleague}`, "see"]]);
    const moved = await inNote(leaver, [[`user:${colleague}`, "see"]]);
    const alone = await inNote(leaver);
    const { caller } = await actorOf(org.id, { userId: leaver });
    const write = async (id: string, change: object) => {
      const result = await withAccessTx((sql) =>
        writeAccess(sql, accessRegistry, {
          ref: { type: "note_section", id, organisationId: org.id },
          caller,
          checked: new Map(),
          ...change,
        } as never),
      );
      expect(result).toMatchObject({ ok: true });
    };
    for (const id of [ofColleague, ofReaders, alone])
      await write(id, {
        op: "patch",
        patch: { expectedVersion: 1, inherits: false },
      });
    await write(moved, {
      op: "move",
      expectedVersion: 1,
      toParentId: await seedThing(client, org, { ownerUserId: leaver }),
    });

    expect(
      (await deletePerson(org.id, leaver, successor, randomUUID())).failures,
    ).toEqual([]);
    for (const id of [ofColleague, ofReaders, moved])
      expect((await row("note_sections", id))?.owner).toBe(successor);
    expect(await row("note_sections", alone)).toBeUndefined();
  });

  it("erases what nobody else ever saw together with everything the lists hold about it", async () => {
    const id = await seedThing(client, org, { ownerUserId: leaver });
    const part = await seedThing(client, org, {
      ownerUserId: leaver,
      noteId: id,
    });
    const follows = await seedThing(client, org, { noteId: id });
    for (const [type, thing] of [
      ["note", id],
      ["note_section", part],
      ["note_section", follows],
    ]) {
      await client.query(
        `INSERT INTO access_pending_entries (organisation_id, object_type, object_id, principal, level, asked_by)
         VALUES ($1, $2, $3, 'user:' || $4, 'see', $5)`,
        [org.id, type, thing, colleague, leaver],
      );
      await client.query(
        `INSERT INTO access_blocked (organisation_id, object_type, object_id, principal, blocked_by)
         VALUES ($1, $2, $3, 'user:' || $4, $5)`,
        [org.id, type, thing, colleague, leaver],
      );
    }
    expect(
      (await deletePerson(org.id, leaver, successor, randomUUID())).failures,
    ).toEqual([]);
    expect(await row("notes", id)).toBeUndefined();
    for (const thing of [id, part, follows])
      expect(await listRows(thing), thing).toEqual([]);
  });
});

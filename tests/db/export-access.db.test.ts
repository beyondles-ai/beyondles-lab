import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { omitAccessFields } from "@/lib/platform-client/core/access-list";

import { testDatabaseUrl } from "./database-url";
import {
  ACCESS_TABLES,
  dropOrg,
  seedEntry,
  seedNote,
  seedOrg,
  seedPersonEverywhere,
  seedSection,
  type SeededOrg,
} from "./seed";

/**
 * The seven access tables in the three doors every Lab has (contract 18.5):
 * tenant export, tenant deletion and person deletion. The lists leave the Lab
 * as `access_entries`; the derived fields on a thing never do (6.6).
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { exportOrganisation } =
  await import("@/server/services/platform-export");
const { deleteOrganisation } =
  await import("@/server/services/platform-delete");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");

const NOBODY = "00000000-0000-0000-0000-000000000000";

describe.skipIf(!url)("the access lists in export and deletion", () => {
  const client = new Client({ connectionString: url });
  const person = randomUUID();
  const successor = randomUUID();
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

  const count = async (table: string, column: string, id: string) =>
    (
      await client.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
        [id],
      )
    ).rows[0].n as number;

  it("exports the lists as rows and none of the fields they are derived into", async () => {
    const noteId = await seedNote(client, org, {
      ownerUserId: person,
      visibility: "ORGANISATION",
      createdBy: person,
      firstSharedAt: new Date(),
      accessKeys: [`org:${org.id}=see`, `user:${person}=own`],
    });
    await seedSection(client, org, noteId);
    const onlyMine = await seedSection(client, org, noteId, {
      ownerUserId: person,
      accessKeys: [`user:${person}=own`],
    });
    await seedPersonEverywhere(client, org, person, noteId);
    await client.query(
      `INSERT INTO access_migration (organisation_id, export_checksum) VALUES ($1, 'abc')`,
      [org.id],
    );
    const foreign = await seedNote(client, other, { ownerUserId: person });
    await seedPersonEverywhere(client, other, person, foreign);

    // The consent of `seedPersonEverywhere` names a thing of another product and stays. This one leaves.
    const user = `thing:examplelab/note/${await seedNote(client, org, {
      ownerUserId: person,
      accessKeys: [`org:${org.id}=see`, `user:${person}=own`],
    })}`;
    await client.query(
      `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_by)
       VALUES (gen_random_uuid(), $1, 'note', $2, $3, 'source', '{}', $4)`,
      [org.id, noteId, user, person],
    );

    const { entities } = await exportOrganisation(org.id);
    expect(entities.access_consents).toEqual([
      expect.objectContaining({ objectId: noteId, usedBy: user }),
    ]);
    for (const table of [...ACCESS_TABLES, "note_sections"])
      expect(entities[table]?.length, table).toBeGreaterThan(0);
    expect(entities.access_entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          objectType: "note",
          objectId: noteId,
          principal: `user:${person}`,
          level: "change",
        }),
        expect.objectContaining({
          objectType: "note",
          objectId: noteId,
          principal: `org:${org.id}`,
          level: "see",
        }),
      ]),
    );

    for (const thing of [
      ...entities.notes,
      ...entities.note_sections,
    ] as object[])
      for (const field of Object.keys(omitAccessFields.camel))
        expect(thing, field).not.toHaveProperty(field);
    const text = JSON.stringify(entities);
    expect(text).not.toMatch(/accessKeys|access_keys/);
    expect(text).not.toMatch(/=(see|use|change|own)\b/);
    // Another organisation's rows never travel along, also not those of the same person.
    expect(text).not.toContain(other.id);
    expect(text).not.toContain(foreign);
    // The person's own part inside the shared note stays out (tests/db/export-visible.db.test.ts).
    expect(text).not.toContain(onlyMine);
  });

  it("takes a person out of every table, and leaves the same person in another organisation alone", async () => {
    const privateNote = await seedNote(client, org, {
      ownerUserId: person,
      title: "Only mine",
    });
    const listShared = await seedNote(client, org, {
      ownerUserId: person,
      title: "Shared by list",
      firstSharedAt: new Date(),
    });
    const foreignNote = await seedNote(client, org, {
      ownerUserId: successor,
      createdBy: person,
      deletedBy: person,
    });
    const privatePart = await seedSection(client, org, foreignNote, {
      ownerUserId: person,
    });
    const sharedPart = await seedSection(client, org, foreignNote, {
      ownerUserId: person,
      createdBy: person,
      firstSharedAt: new Date(),
    });

    // Ids arrive in the platform's spelling; the lists hold lower case.
    const out = await deletePerson(
      org.id,
      person.toUpperCase(),
      successor,
      randomUUID(),
    );
    expect(out.failures).toEqual([]);

    for (const [table, column] of [
      ["access_entries", "principal"],
      ["access_blocked", "principal"],
      ["access_pending_entries", "principal"],
    ]) {
      const { rows } = await client.query(
        `SELECT 1 FROM ${table} WHERE organisation_id = $1 AND ${column} = $2`,
        [org.id, `user:${person}`],
      );
      expect(rows, table).toEqual([]);
    }
    for (const [table, column] of [
      ["access_entries", "granted_by"],
      ["access_events", "actor_user_id"],
      ["access_consents", "requested_by"],
      ["access_consents", "given_by"],
      ["access_consents", "ended_by"],
      ["access_blocked", "blocked_by"],
      ["access_pending_entries", "asked_by"],
      ["access_offboarding_items", "user_id"],
    ]) {
      const { rows } = await client.query(
        `SELECT 1 FROM ${table} WHERE organisation_id = $1 AND ${column} = $2`,
        [org.id, person],
      );
      expect(rows, `${table}.${column}`).toEqual([]);
    }
    const consent = (
      await client.query(
        `SELECT circle, requested_by FROM access_consents WHERE organisation_id = $1 AND used_by = 'thing:leadlab/lead/1'`,
        [org.id],
      )
    ).rows[0];
    expect(consent).toEqual({
      circle: [`org:${org.id}`],
      requested_by: NOBODY,
    });
    // The entry the person gave to the company stays; only who gave it is gone.
    expect(await count("access_entries", "organisation_id", org.id)).toBe(1);

    // "Only me" goes, whatever was ever shared goes to the successor.
    expect(await count("notes", "id", privateNote)).toBe(0);
    expect(await count("note_sections", "id", privatePart)).toBe(0);
    const owner = async (table: string, id: string) =>
      (
        await client.query(
          `SELECT "ownerUserId" AS owner, "createdBy" AS made FROM ${table} WHERE id = $1`,
          [id],
        )
      ).rows[0];
    expect(await owner("notes", listShared)).toEqual({
      owner: successor,
      made: null,
    });
    expect(await owner("note_sections", sharedPart)).toEqual({
      owner: successor,
      made: null,
    });
    const made = await client.query(
      `SELECT "createdBy", "deletedBy" FROM notes WHERE id = $1`,
      [foreignNote],
    );
    expect(made.rows[0]).toEqual({ createdBy: null, deletedBy: null });

    expect(await count("access_entries", "granted_by", person)).toBe(1);
    expect(await count("notes", '"ownerUserId"', person)).toBe(1);
  });

  it("rebuilds the keys of every thing the person stood on, and touches nobody else's", async () => {
    const colleague = randomUUID();
    const noteId = await seedNote(client, org, {
      ownerUserId: successor,
      firstSharedAt: new Date(),
      accessKeys: [
        `user:${successor}=own`,
        `user:${person}=change`,
        `user:${colleague}=see`,
      ],
    });
    await seedEntry(client, org, "note", noteId, `user:${person}`, "change");
    await seedEntry(client, org, "note", noteId, `user:${colleague}`, "see");
    expect(
      (await deletePerson(org.id, person, successor, randomUUID())).failures,
    ).toEqual([]);
    const { rows } = await client.query(
      `SELECT "accessKeys" AS keys FROM notes WHERE id = $1`,
      [noteId],
    );
    expect(rows[0].keys.sort()).toEqual(
      [`user:${colleague}=see`, `user:${successor}=own`].sort(),
    );
  });

  it("keeps the offboarding items while something of the person waits for its purge", async () => {
    const handedOn = await seedNote(client, org, { ownerUserId: successor });
    const itemsLeft = async (state: string, noteId: string) => {
      await client.query(
        `DELETE FROM access_offboarding_items WHERE organisation_id = $1`,
        [org.id],
      );
      await client.query(
        `INSERT INTO access_offboarding_items (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version, state)
         VALUES (gen_random_uuid(), $1, $2, 'note', $4, 'private', 1, $3), (gen_random_uuid(), $1, $2, 'note', $5, 'shared', 1, 'transferred')`,
        [org.id, person, state, noteId, handedOn],
      );
      expect(
        (await deletePerson(org.id, person, successor, randomUUID())).failures,
      ).toEqual([]);
      return count("access_offboarding_items", "organisation_id", org.id);
    };
    const shared = await seedNote(client, org, {
      ownerUserId: person,
      firstSharedAt: new Date(),
    });
    expect(await itemsLeft("locked", shared)).toBe(2);
    expect(await itemsLeft("transferred", shared)).toBe(0);
    // Nothing waits for a thing that is gone: this deletion takes the person's own private note.
    expect(
      await itemsLeft(
        "locked",
        await seedNote(client, org, { ownerUserId: person }),
      ),
    ).toBe(0);
  });

  it("removes the person while the writes are closed: nothing, and says so", async () => {
    await client.query(
      `UPDATE access_migration SET report = '{"finalRun":{"startedAt":"2026-12-24T08:00:00Z"}}' WHERE organisation_id = $1`,
      [org.id],
    );
    const { forgetMaintenance } = await import("@/lib/access/maintenance");
    forgetMaintenance();
    const noteId = await seedNote(client, org, { ownerUserId: person });
    const out = await deletePerson(org.id, person, successor, randomUUID());
    expect(out.ok).toBe(false);
    expect(out.failures[0]).toMatch(/paused/);
    expect(await count("notes", "id", noteId)).toBe(1);
    await client.query(
      `UPDATE access_migration SET report = '{}' WHERE organisation_id = $1`,
      [org.id],
    );
    forgetMaintenance();
  });

  it("removes every row of an organisation, and none of another one", async () => {
    const countAll = async () => {
      const all: number[] = [];
      for (const table of ACCESS_TABLES)
        all.push(await count(table, "organisation_id", other.id));
      return all;
    };
    const before = await countAll();
    const out = await deleteOrganisation(org.id.toUpperCase(), randomUUID());
    expect(out.failures).toEqual([]);
    for (const table of ACCESS_TABLES) {
      expect(await count(table, "organisation_id", org.id), table).toBe(0);
      expect(
        out.items.map((item) => item.target),
        table,
      ).toContain(table);
    }
    expect(await count("note_sections", '"organisationId"', org.id)).toBe(0);
    expect(await countAll()).toEqual(before);
    expect(before.some((n) => n > 0)).toBe(true);
  });
});

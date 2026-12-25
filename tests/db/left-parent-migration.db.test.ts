import { randomUUID } from "node:crypto";

import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { testDatabaseUrl } from "./database-url";
import { migrationSql, schemaBefore } from "./own-schema";

/**
 * Migration 0006: a section that left a note others could see, before the
 * shared package stamped such a section itself (contract 24u.2, HOST-CONTRACT
 * 9.6). Without the stamp it counts as "nobody else ever saw it" and is erased
 * with its owner.
 */
const url = testDatabaseUrl();
const NAME = "0006_stamp_sections_that_left";

const ORG = randomUUID();
const [ANNA, BEN] = [randomUUID(), randomUUID()];
const PLACE = `group:product-admins:examplelab:${ORG}`;
const EARLIER = new Date("2026-12-01T08:00:00Z");
const LEFT = new Date("2026-12-20T10:00:00Z");

describe.skipIf(!url)("migration 0006 on a database with sections", () => {
  let client: Client;
  let close: () => Promise<void> = async () => undefined;

  const note = async (
    fields: {
      owner?: string | null;
      place?: boolean;
      sharedAt?: Date;
      visibility?: string;
    } = {},
  ): Promise<string> => {
    const id = randomUUID();
    const owner = fields.place ? null : (fields.owner ?? ANNA);
    await client.query(
      `INSERT INTO notes (id, "organisationId", title, body, "ownerUserId", "managedBy", "firstSharedAt", visibility, "updatedAt")
       VALUES ($1, $2, 'A title', '', $3, $4, $5, $6::text::"Visibility", now())`,
      [
        id,
        ORG,
        owner,
        fields.place ? PLACE : null,
        fields.sharedAt ?? null,
        fields.visibility ?? "PRIVATE",
      ],
    );
    return id;
  };
  const section = async (
    noteId: string,
    sharedAt: Date | null = null,
  ): Promise<string> => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO note_sections (id, "organisationId", "noteId", title, "ownerUserId", inherits, "firstSharedAt", "updatedAt")
       VALUES ($1, $2, $3, 'Part', $4, false, $5, now())`,
      [id, ORG, noteId, ANNA, sharedAt],
    );
    return id;
  };
  const event = (id: string, before: object, after: object, at = LEFT) =>
    client.query(
      `INSERT INTO access_events (id, organisation_id, object_type, object_id, action, before, after, created_at)
       VALUES (gen_random_uuid(), $1, 'note_section', $2, 'access.inheritance_changed', $3, $4, $5)`,
      [ORG, id, before, after, at],
    );
  const ownList = (id: string) =>
    event(id, { inherits: true }, { inherits: false });
  const moved = (id: string, from: string, to: string) =>
    event(id, { parentId: from }, { parentId: to });
  const stampOf = async (id: string): Promise<Date | null> =>
    (
      await client.query(
        `SELECT "firstSharedAt" AS at FROM note_sections WHERE id = $1`,
        [id],
      )
    ).rows[0].at;

  const seen: Record<string, string> = {};
  const unseen: Record<string, string> = {};
  let stamped: string;

  beforeAll(async () => {
    ({ client, close } = await schemaBefore(url as string, NAME));
    await client.query(
      `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
      [ORG],
    );
    const mine = await note();
    for (const [name, around] of [
      ["shared once", await note({ sharedAt: EARLIER })],
      ["shared by the old column", await note({ visibility: "ORGANISATION" })],
      ["of a colleague", await note({ owner: BEN })],
      ["of a place", await note({ place: true })],
    ] as const) {
      seen[`own list in a note ${name}`] = await section(around);
      await ownList(seen[`own list in a note ${name}`]);
      seen[`moved out of a note ${name}`] = await section(mine);
      await moved(seen[`moved out of a note ${name}`], around, mine);
    }
    // The note it left is erased since: nobody can say any more who saw it.
    seen["moved out of a note that is gone"] = await section(mine);
    await moved(seen["moved out of a note that is gone"], randomUUID(), mine);
    const shared = await note({ sharedAt: EARLIER });
    unseen["own list in a note only Anna saw"] = await section(mine);
    await ownList(unseen["own list in a note only Anna saw"]);
    unseen["moved between two notes only Anna saw"] = await section(mine);
    await moved(
      unseen["moved between two notes only Anna saw"],
      await note(),
      mine,
    );
    unseen["never followed the shared note it lies in"] = await section(shared);
    unseen["went back to the list of its note"] = await section(shared);
    await event(
      unseen["went back to the list of its note"],
      { inherits: false },
      { inherits: true },
    );
    stamped = await section(shared, EARLIER);
    await ownList(stamped);
    await client.query(migrationSql(NAME));
  });
  afterAll(() => close());

  it("stamps what others could see through the note it left, with the day it left", async () => {
    expect(Object.keys(seen)).toHaveLength(9);
    for (const [name, id] of Object.entries(seen))
      expect(await stampOf(id), name).toEqual(LEFT);
  });

  it("leaves alone what nobody else could see, and a stamp that is there", async () => {
    for (const [name, id] of Object.entries(unseen))
      expect(await stampOf(id), name).toBeNull();
    expect(await stampOf(stamped)).toEqual(EARLIER);
  });

  it("changes nothing when it is applied again", async () => {
    const all = async () =>
      (await client.query(`SELECT * FROM note_sections ORDER BY id`)).rows;
    const once = await all();
    await client.query(migrationSql(NAME));
    expect(await all()).toEqual(once);
  });
});

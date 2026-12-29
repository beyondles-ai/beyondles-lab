import { randomUUID } from "node:crypto";

import type { Client } from "pg";

/**
 * Rows for the database tests. An organisation of its own per test file, so
 * the files never see each other's rows; `drop` takes everything away again.
 */
export const ACCESS_TABLES = [
  "access_entries",
  "access_events",
  "access_consents",
  "access_blocked",
  "access_pending_entries",
  "access_offboarding_items",
  "access_migration",
] as const;

export interface SeededOrg {
  id: string;
  /** Who manages what belongs to no person. */
  place: string;
}

export async function seedOrg(client: Client): Promise<SeededOrg> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
    [id],
  );
  return { id, place: `group:product-admins:examplelab:${id}` };
}

export async function dropOrg(client: Client, org: SeededOrg): Promise<void> {
  for (const table of ACCESS_TABLES)
    await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
      org.id,
    ]);
  await client.query(`DELETE FROM organisations WHERE id = $1`, [org.id]);
}

export interface NoteSeed {
  title?: string;
  ownerUserId?: string | null;
  managedBy?: string | null;
  visibility?: "PRIVATE" | "COLLECTION" | "ORGANISATION";
  accessKeys?: string[];
  firstSharedAt?: Date | null;
  createdBy?: string | null;
  deletedBy?: string | null;
}

export async function seedNote(
  client: Client,
  org: SeededOrg,
  note: NoteSeed = {},
): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO notes (id, "organisationId", title, body, "ownerUserId", "managedBy", visibility, "accessKeys",
                        "firstSharedAt", "createdBy", "deletedBy", "updatedAt")
     VALUES (gen_random_uuid()::text, $1, $2, 'A body', $3, $4, $5::"Visibility", $6, $7, $8, $9, now()) RETURNING id`,
    [
      org.id,
      note.title ?? "A title",
      note.ownerUserId ?? null,
      note.managedBy ?? null,
      note.visibility ?? "PRIVATE",
      note.accessKeys ?? [],
      note.firstSharedAt ?? null,
      note.createdBy ?? null,
      note.deletedBy ?? null,
    ],
  );
  return rows[0].id as string;
}

export async function seedSection(
  client: Client,
  org: SeededOrg,
  noteId: string,
  section: {
    ownerUserId?: string | null;
    createdBy?: string | null;
    accessKeys?: string[];
    firstSharedAt?: Date | null;
  } = {},
): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO note_sections (id, "organisationId", "noteId", title, body, "ownerUserId", "createdBy", "inherits", "accessKeys",
                                "firstSharedAt", "updatedAt")
     VALUES (gen_random_uuid()::text, $1, $2, 'A part', 'Its text', $3, $4, $5, $6, $7, now()) RETURNING id`,
    [
      org.id,
      noteId,
      section.ownerUserId ?? null,
      section.createdBy ?? null,
      !section.ownerUserId,
      section.accessKeys ?? [],
      section.firstSharedAt ?? null,
    ],
  );
  return rows[0].id as string;
}

export async function seedEntry(
  client: Client,
  org: SeededOrg,
  type: string,
  objectId: string,
  principal: string,
  level: string,
  grantedBy: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level, granted_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [org.id, type, objectId, principal, level, grantedBy],
  );
}

/**
 * Another thing of this Lab works with these. When `by` belongs to somebody else, that proves that others
 * use them (contract 24z.39), and the rows here prove it: no other product has to be asked.
 */
export async function seedUse(
  client: Client,
  org: SeededOrg,
  type: string,
  objectIds: readonly string[],
  by: { type: string; id: string },
): Promise<void> {
  await client.query(
    `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level)
     SELECT $1, $2, id, $3, 'see' FROM unnest($4::text[]) AS t(id)`,
    [org.id, type, `thing:examplelab/${by.type}/${by.id}`, objectIds],
  );
}

/** One row in each of the seven tables that names `person` in every column that can hold a person. */
export async function seedPersonEverywhere(
  client: Client,
  org: SeededOrg,
  person: string,
  objectId: string,
): Promise<void> {
  const other = randomUUID();
  await seedEntry(
    client,
    org,
    "note",
    objectId,
    `user:${person}`,
    "change",
    other,
  );
  await seedEntry(
    client,
    org,
    "note",
    objectId,
    `org:${org.id}`,
    "see",
    person,
  );
  await client.query(
    `INSERT INTO access_events (id, organisation_id, object_type, object_id, action, actor_user_id)
     VALUES (gen_random_uuid(), $1, 'note', $2, 'access.granted', $3)`,
    [org.id, objectId, person],
  );
  await client.query(
    `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_by,
                                  given_by, given_at, ended_by, ended_at, end_reason)
     VALUES (gen_random_uuid(), $1, 'note', $2, 'thing:leadlab/lead/1', 'entry', ARRAY['org:' || $1, 'user:' || $3], $3, $3, now(), $3, now(), 'owner')`,
    [org.id, objectId, person],
  );
  await client.query(
    `INSERT INTO access_blocked (organisation_id, object_type, object_id, principal, blocked_by)
     VALUES ($1, 'note', $2, 'user:' || $3, $4), ($1, 'note', $2, 'user:' || $4, $3)`,
    [org.id, objectId, person, other],
  );
  await client.query(
    `INSERT INTO access_pending_entries (organisation_id, object_type, object_id, principal, level, asked_by)
     VALUES ($1, 'note', $2, 'user:' || $3, 'see', $4), ($1, 'note', $2, 'user:' || $4, 'see', $3)`,
    [org.id, objectId, person, other],
  );
  await client.query(
    `INSERT INTO access_offboarding_items (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version)
     VALUES (gen_random_uuid(), $1, $2, 'note', $3, 'shared', 1)`,
    [org.id, person, objectId],
  );
}

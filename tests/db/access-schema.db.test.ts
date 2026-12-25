import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { testDatabaseUrl } from "./database-url";

/**
 * Migration 0004 against a REAL Postgres: what the database refuses by itself,
 * whatever the application sends (contract 2.2, 6.2, 6.3). The rule lives in
 * the shared package; these checks are the last line behind it.
 */
const url = testDatabaseUrl();

/** Contract 6.2: exactly these columns, in every product. */
const ACCESS_TABLES: Record<string, string[]> = {
  access_entries: [
    "organisation_id",
    "object_type",
    "object_id",
    "principal",
    "level",
    "granted_by",
    "granted_at",
    "origin",
  ],
  access_events: [
    "id",
    "organisation_id",
    "object_type",
    "object_id",
    "action",
    "actor_user_id",
    "via",
    "key_id",
    "before",
    "after",
    "batch_id",
    "created_at",
    "attempts",
    "next_attempt_at",
    "last_error",
    "audit_done_at",
    "notify_done_at",
    "mirror_done_at",
    "delivered_at",
  ],
  access_consents: [
    "id",
    "organisation_id",
    "object_type",
    "object_id",
    "used_by",
    "slot_or_kind",
    "scope",
    "circle",
    "requested_level",
    "requested_by",
    "requested_at",
    "given_by",
    "given_at",
    "origin",
    "ended_at",
    "ended_by",
    "end_reason",
  ],
  access_blocked: [
    "organisation_id",
    "object_type",
    "object_id",
    "principal",
    "blocked_by",
    "blocked_at",
  ],
  access_pending_entries: [
    "organisation_id",
    "object_type",
    "object_id",
    "principal",
    "level",
    "asked_by",
    "asked_at",
  ],
  access_offboarding_items: [
    "case_id",
    "organisation_id",
    "user_id",
    "object_type",
    "object_id",
    "item_group",
    "access_version",
    "state",
    "created_at",
  ],
  access_migration: [
    "organisation_id",
    "export_checksum",
    "started_at",
    "completed_at",
    "report",
  ],
};

const THING_FIELDS = [
  "managedBy",
  "createdBy",
  "inherits",
  "accessVersion",
  "firstSharedAt",
  "privateHistory",
  "deletedAt",
  "deletedBy",
  "lockedAt",
  "purgeAfter",
  "accessKeys",
];

describe.skipIf(!url)(
  "migration 0004: the access lists in the database",
  () => {
    const client = new Client({ connectionString: url });
    const org = randomUUID();
    const owner = randomUUID();
    const place = `group:product-admins:examplelab:${org}`;

    beforeAll(async () => {
      await client.connect();
      await client.query(
        `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
        [org],
      );
    });
    afterEach(async () => {
      for (const table of Object.keys(ACCESS_TABLES))
        await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
          org,
        ]);
    });
    afterAll(async () => {
      await client.query(`DELETE FROM organisations WHERE id = $1`, [org]);
      await client.end();
    });

    async function columnsOf(
      table: string,
    ): Promise<Map<string, { default: string | null; nullable: boolean }>> {
      const { rows } = await client.query(
        `SELECT column_name, column_default, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1`,
        [table],
      );
      return new Map(
        rows.map((r) => [
          r.column_name as string,
          {
            default: r.column_default as string | null,
            nullable: r.is_nullable === "YES",
          },
        ]),
      );
    }

    /** A note as the old code writes it: nothing about access. */
    async function note(ownerUserId: string | null = owner): Promise<string> {
      const { rows } = await client.query(
        `INSERT INTO notes (id, "organisationId", title, body, "ownerUserId", "updatedAt")
       VALUES (gen_random_uuid()::text, $1, 'A title', 'A body', $2, now()) RETURNING id`,
        [org, ownerUserId],
      );
      return rows[0].id as string;
    }

    async function section(noteId: string): Promise<string> {
      const { rows } = await client.query(
        `INSERT INTO note_sections (id, "organisationId", "noteId", title, "updatedAt")
       VALUES (gen_random_uuid()::text, $1, $2, 'Part', now()) RETURNING id`,
        [org, noteId],
      );
      return rows[0].id as string;
    }

    const entry = (principal: string, level: string, organisation = org) =>
      client.query(
        `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level) VALUES ($1, 'note', 'n1', $2, $3)`,
        [organisation, principal, level],
      );

    it.each(Object.entries(ACCESS_TABLES))(
      "%s has exactly the columns of the contract",
      async (table, columns) => {
        expect([...(await columnsOf(table)).keys()].sort()).toEqual(
          [...columns].sort(),
        );
      },
    );

    it("notes and note_sections carry the access fields, and the old columns keep a default", async () => {
      for (const table of ["notes", "note_sections"]) {
        const columns = await columnsOf(table);
        for (const field of THING_FIELDS)
          expect(columns.has(field), `${table}.${field}`).toBe(true);
        expect(columns.get("ownerUserId")?.nullable, table).toBe(true);
      }
      const notes = await columnsOf("notes");
      // The new code neither reads nor writes it, so an insert without it must work (6.6).
      expect(notes.get("visibility")?.default).toContain("PRIVATE");
      expect(notes.get("inherits")?.default).toBe("false");
      expect((await columnsOf("note_sections")).get("inherits")?.default).toBe(
        "true",
      );
      expect((await columnsOf("api_keys")).get("frozenAt")?.nullable).toBe(
        true,
      );
    });

    it("has the indexes the lists and the jobs need", async () => {
      const { rows } = await client.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`,
      );
      const names = rows.map((r) => r.indexname as string);
      for (const name of [
        "access_entries_principal_idx",
        "access_events_due_idx",
        "access_events_object_idx",
        "access_consents_open_idx",
        "access_consents_live_idx",
        "access_consents_nobody_asked_idx",
        "access_consents_used_by_idx",
        "access_offboarding_person_idx",
        "notes_accessKeys_idx",
        "notes_live_idx",
        "notes_purge_idx",
        "note_sections_accessKeys_idx",
        "note_sections_live_idx",
        "note_sections_purge_idx",
      ])
        expect(names, name).toContain(name);
    });

    it("takes every kind of principal of the contract", async () => {
      const id = randomUUID();
      const good = [
        `user:${id}`,
        `org:${org}`,
        `team:${id}`,
        `cap:${id}`,
        `runs:${id}`,
        "key:abc_1",
        `svc:leadlab:${org}`,
        "thing:leadlab/lead/42",
        `group:team-managers:${id}`,
        `group:org-admins:${org}`,
        place,
        `group:examplelab:editors:${org}`,
      ];
      for (const principal of good) await entry(principal, "see");
      await entry("public", "use");
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM access_entries WHERE organisation_id = $1`,
        [org],
      );
      expect(rows[0].n).toBe(good.length + 1);
    });

    it.each([
      ["an empty one", ""],
      ["an unknown kind", "robot:1"],
      ["a person that is no uuid", "user:jane"],
      ["capital letters", `user:${"A".repeat(8)}-0000-4000-8000-000000000000`],
      ["a level smuggled in", `user:00000000-0000-4000-8000-000000000000=own`],
      ["a second line", `user:00000000-0000-4000-8000-000000000000\nx`],
      ["a group without a place", "group:product-admins:examplelab"],
    ])("refuses a bad principal: %s", async (_name, principal) => {
      await expect(entry(principal, "see")).rejects.toMatchObject({
        code: "23514",
      });
      for (const [table, extra] of [
        ["access_blocked", ""],
        ["access_pending_entries", ", level, asked_by"],
      ] as const) {
        await expect(
          client.query(
            `INSERT INTO ${table} (organisation_id, object_type, object_id, principal${extra}) VALUES ($1, 'note', 'n1', $2${extra ? ", 'see', $3" : ""})`,
            extra ? [org, principal, owner] : [org, principal],
          ),
          table,
        ).rejects.toMatchObject({ code: "23514" });
      }
    });

    it("refuses public=change, an unknown level and an organisation in capital letters", async () => {
      await expect(entry("public", "change")).rejects.toMatchObject({
        constraint: "access_entries_public_level",
      });
      await expect(entry(`org:${org}`, "own")).rejects.toMatchObject({
        code: "23514",
      });
      await expect(
        entry("public", "see", "ABCDEF00-0000-4000-8000-000000000000"),
      ).rejects.toMatchObject({
        constraint: "access_entries_org_lower",
      });
    });

    it("refuses a second open consent for the same use and one a person asked for without a name", async () => {
      const consent = (requestedBy: string | null) =>
        client.query(
          `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_by)
         VALUES (gen_random_uuid(), $1, 'note', 'n1', 'thing:leadlab/lead/1', 'entry', '{}', $2)`,
          [org, requestedBy],
        );
      await expect(consent(null)).rejects.toMatchObject({
        constraint: "access_consents_person",
      });
      await consent(owner);
      await expect(consent(owner)).rejects.toMatchObject({
        constraint: "access_consents_open_idx",
      });
    });

    it("refuses two owners, and none, on a note somebody can see; a note without keys passes", async () => {
      const id = await note();
      const set = (fields: string, params: unknown[] = []) =>
        client.query(`UPDATE notes SET ${fields} WHERE id = $1`, [
          id,
          ...params,
        ]);
      await expect(
        set(`"managedBy" = $2, "accessKeys" = ARRAY[$2 || '=own']`, [place]),
      ).rejects.toMatchObject({
        constraint: "notes_one_owner",
      });
      await expect(
        set(`"ownerUserId" = NULL, "accessKeys" = '{x=see}'`),
      ).rejects.toMatchObject({ constraint: "notes_one_owner" });
      await set(`"ownerUserId" = NULL`);
      await set(`"managedBy" = $2, "accessKeys" = ARRAY[$2 || '=own']`, [
        place,
      ]);
    });

    it("refuses a place that is no group, and an unknown private history", async () => {
      const id = await note(null);
      await expect(
        client.query(`UPDATE notes SET "managedBy" = $2 WHERE id = $1`, [
          id,
          `user:${owner}`,
        ]),
      ).rejects.toMatchObject({
        constraint: "notes_managed_by_group",
      });
      await expect(
        client.query(
          `UPDATE notes SET "privateHistory" = 'maybe' WHERE id = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("lets a section go without an owner only while it inherits, and removes it with its note", async () => {
      const noteId = await note();
      const id = await section(noteId);
      const set = (fields: string, params: unknown[] = []) =>
        client.query(`UPDATE note_sections SET ${fields} WHERE id = $1`, [
          id,
          ...params,
        ]);
      await set(`"accessKeys" = '{x=see}'`);
      await expect(set(`"inherits" = false`)).rejects.toMatchObject({
        constraint: "note_sections_one_owner",
      });
      await expect(
        set(`"managedBy" = $2`, [`user:${owner}`]),
      ).rejects.toMatchObject({ constraint: "note_sections_managed_by_group" });
      await expect(
        set(`"ownerUserId" = $2, "managedBy" = $3`, [owner, place]),
      ).rejects.toMatchObject({ constraint: "note_sections_one_owner" });
      await set(`"inherits" = false, "ownerUserId" = $2`, [owner]);

      await client.query(`DELETE FROM notes WHERE id = $1`, [noteId]);
      expect(
        (await client.query(`SELECT 1 FROM note_sections WHERE id = $1`, [id]))
          .rowCount,
      ).toBe(0);
    });

    it("writes access fields on a redacted row, and never its old content", async () => {
      const noteId = await note();
      const sectionId = await section(noteId);
      for (const [table, id] of [
        ["notes", noteId],
        ["note_sections", sectionId],
      ] as const) {
        await client.query(
          `UPDATE ${table} SET title = '[redacted]', body = '', "redactedAt" = now() WHERE id = $1`,
          [id],
        );
        await client.query(
          `UPDATE ${table} SET "ownerUserId" = NULL, "managedBy" = $2, "accessKeys" = ARRAY[$2 || '=own'], "accessVersion" = 2,
                "deletedAt" = now(), "purgeAfter" = now(), "lockedAt" = now() WHERE id = $1`,
          [id, place],
        );
        await expect(
          client.query(`UPDATE ${table} SET title = 'A title' WHERE id = $1`, [
            id,
          ]),
          table,
        ).rejects.toThrow(/cannot be written back/);
        await expect(
          client.query(
            `UPDATE ${table} SET body = 'A body', "accessVersion" = 3 WHERE id = $1`,
            [id],
          ),
          table,
        ).rejects.toThrow(/cannot be written back/);
        await expect(
          client.query(
            `UPDATE ${table} SET "redactedAt" = NULL WHERE id = $1`,
            [id],
          ),
          table,
        ).rejects.toThrow();
        const { rows } = await client.query(
          `SELECT title, body, "accessVersion" AS version FROM ${table} WHERE id = $1`,
          [id],
        );
        expect(rows[0]).toEqual({ title: "[redacted]", body: "", version: 2 });
      }
    });
  },
);

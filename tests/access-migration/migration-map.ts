import type { MigrationMap, SqlExecutor, TodayThing } from "../access-kit";

/**
 * What every thing of this Lab is TODAY, read from its old columns. The kit
 * turns that into the list of the thing by the general table (docs/ACCESS-LISTS.md,
 * "The mapping"); this Lab needs no exception from it.
 *
 * A Lab with an exception adds `exception` to the type and one comparison test
 * per exception in tests/db/access-migration.db.test.ts.
 */
type Row = TodayThing & { visibility: string; collectionId: string | null };

async function notes(
  sql: SqlExecutor,
  organisationId: string,
): Promise<TodayThing[]> {
  return sql.query<Row>(
    `SELECT id, "ownerUserId", visibility::text AS visibility, "collectionId" FROM notes WHERE "organisationId" = $1 ORDER BY id`,
    [organisationId],
  );
}

/** A section has no container of its own: whoever sees the note sees it. So it follows the note's list. */
async function sections(
  sql: SqlExecutor,
  organisationId: string,
): Promise<TodayThing[]> {
  return sql.query<TodayThing>(
    `SELECT id, "ownerUserId", "noteId" AS "parentId" FROM note_sections WHERE "organisationId" = $1 ORDER BY id`,
    [organisationId],
  );
}

export const MIGRATION_MAP: MigrationMap = {
  note: { read: notes },
  note_section: { read: sections },
};

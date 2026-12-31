import type { MigrationMap, SqlExecutor, TodayThing } from "../access-kit";
import type { MoveConfig } from "../support/brain-after-move";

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

/**
 * `brainToday`: where the old code wrote a thing in The Brain, read from the old
 * columns. The example notes never wrote anything. A Lab that did answers with
 * the place, for example `{ kind: "company" }` for a row everybody saw, with the
 * ids spelled as the old code sent them. Every type with an `entriesOf` in
 * src/lib/access/hooks.ts needs it: without it the migration does not start.
 */
const neverWrote = () => ({ kind: "none" }) as const;

export const MIGRATION_MAP: MigrationMap = {
  note: { read: notes, brainToday: neverWrote },
  note_section: { read: sections, brainToday: neverWrote },
};

/**
 * The same for what is no type of the registry and has an `entriesOf` (a report
 * over things): by the name of its follower a function that reads all of them of
 * one organisation and says where the old code wrote each. Without it the
 * migration does not start either. The template has none.
 */
export const MADE_TODAY: NonNullable<MoveConfig["madeToday"]> = {};

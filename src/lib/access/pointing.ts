import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import { blankUnexported, type NamingField } from "@/lib/access/export-rows";
import { requireThing } from "@/lib/access/load";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  judgedIds,
  quoteIdentifier,
  type Caller,
  type MinLevel,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

/**
 * Rows a person owns that hold the id of a thing with an access list: a
 * bookmark, a reminder, a draft (Dev #453). He may lose sight of the thing. Then
 * his row stays and does not say that the thing exists: taken off the list, in
 * the trash and erased read the same. Shared again, the row points at it as before.
 *
 * So the column is emptied in the ANSWER and never in the table. Only erasing
 * the thing empties it there: the column has `ON DELETE SET NULL`.
 *
 * Every door goes through this: the list, the single row, a count, the filter
 * and the text of a mail. The proof is `tests/support/pointing-probe.ts`.
 */

/** Which of these the caller sees now. Judged one by one like a single read, with trash, lock and parent. */
export async function visibleIds(
  caller: Caller,
  type: AccessType,
  ids: readonly (string | null)[],
  min: MinLevel = "see",
): Promise<ReadonlySet<string>> {
  const asked = [...new Set(ids)].filter((id): id is string => Boolean(id));
  if (asked.length === 0) return new Set();
  return new Set(
    await withAccessTx((sql) =>
      judgedIds(
        sql,
        accessRegistry,
        type,
        caller.organisationId,
        caller,
        min,
        asked,
      ),
    ),
  );
}

/** The row of an answer: what may be emptied may be `null`. */
export type Blanked<Row, Name extends keyof Row> = Omit<Row, Name> & {
  [Field in Name]: Row[Field] | null;
};

/**
 * Empties the id of everything that is not in `visible`, and the fields in
 * `also` that speak of the same thing: a copied title, the name of its owner.
 * They are emptied as well when the id is gone already, because nobody can tell
 * then whose words they are. The rows handed in are not changed.
 *
 * `field` holds one id. For a list of ids the words beside it cannot be told
 * apart, so `also` is refused there.
 */
export function blankHidden<Row extends object, Name extends keyof Row>(
  rows: readonly Row[],
  field: Name,
  visible: ReadonlySet<string>,
  also: readonly Name[] = [],
): Blanked<Row, Name>[] {
  const fields: { [Field in keyof Row]?: NamingField<keyof Row> } = {};
  fields[field] = { exported: visible, with: also };
  return rows.map((row) => {
    if (Array.isArray(row[field]) && also.length > 0)
      throw new TypeError(
        `"${String(field)}" holds a list of ids: words beside it cannot be emptied one by one`,
      );
    return blankUnexported(row, fields) as Blanked<Row, Name>;
  });
}

/** For a filter like `?case=<id>`: `null` = answer an empty list, as for an id that never was. */
export async function filterId(
  caller: Caller,
  type: AccessType,
  id: string,
): Promise<string | null> {
  return (await visibleIds(caller, type, [id])).has(id) ? id : null;
}

/**
 * Before a row is pointed at a thing, in the transaction that saves it: 404 for
 * one the caller does not see, 403 when the row needs more than he has.
 *
 * The thing cannot be erased from here to the end of the transaction. With
 * several of them ask in the order of their ids, so that two saves never wait
 * for each other crosswise.
 */
export async function requirePointable(
  sql: SqlExecutor,
  caller: Caller,
  type: AccessType,
  id: string,
  min: MinLevel = "see",
): Promise<void> {
  await requireThing(sql, caller, type, id, min);
  // Only now: what he does not see is never locked, so he cannot tell by the time it takes either.
  const { table, columns, idType } = accessRegistry.types[type];
  const held = await sql.query(
    `SELECT 1 FROM ${quoteIdentifier(table)}
      WHERE ${quoteIdentifier(columns.id)} = $1::text${idType === "uuid" ? "::uuid" : ""} FOR KEY SHARE`,
    [id],
  );
  if (held.length === 0) throw new ServiceError("not_found", "Not found.");
}

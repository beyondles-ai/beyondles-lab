/**
 * Lists that stay fast (SPEC-access-core 9.5). The ids are an ADDITION to `whereAccess`: a
 * mistake here can hide something, but never show it. For a type that declares `sources` they are
 * the only list that is right: `whereAccess` and `sqlAccess` do not know what a thing is made from.
 */
import { loadThings } from "./executor";
import { quoteIdentifier, sqlAccess } from "./filters";
import { levelJudge, reaches } from "./levels";
import { typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessRegistry,
  type Caller,
  type ListPlan,
  type MinLevel,
  type RunInTransaction,
  type SqlExecutor,
} from "./types";

const DEFAULT_CAP = 2_000;
/** Things judged with their sources in one go, so that a long list does not lie in memory whole. */
const JUDGED_AT_ONCE = 1_000;

/**
 * Of these ids the ones this caller has at least `min` on, in the order they came in. Every thing
 * is loaded with its parent and its sources and judged by the rule of `can`, so the answer is that of a single
 * read. For ids that come from somewhere else: a search store, or a query of the product.
 */
export async function judgedIds(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  caller: Caller,
  min: MinLevel,
  ids: readonly string[],
): Promise<string[]> {
  const right: string[] = [];
  for (let from = 0; from < ids.length; from += JUDGED_AT_ONCE) {
    const some = ids.slice(from, from + JUDGED_AT_ONCE);
    const things = await loadThings(tx, registry, type, orgId, some);
    // One judge for the things loaded together: a source many of them share is judged once.
    const judge = levelJudge(orgId, caller);
    for (const id of some) {
      const loaded = things.get(id);
      if (loaded !== undefined && reaches(judge(loaded.thing, loaded.parent), min)) right.push(id);
    }
  }
  return right;
}

/**
 * The ids this caller has at least `min` on, or `null` when there are more than `cap`. Two
 * branches: a key on the thing itself, and a key on the parent of a thing that inherits. An
 * empty list is an empty list, never "no filter".
 *
 * Of a type that declares `sources` every id found is judged once more, with them (5.4). `cap`
 * does not count there and the answer is never `null`: `null` sends the list to the filter alone,
 * and the filter would show what the sources forbid.
 */
export async function accessIds(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  caller: Caller,
  min: MinLevel,
  options: { cap?: number } = {},
): Promise<string[] | null> {
  const cap = options.cap ?? DEFAULT_CAP;
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new AccessUsageError("FILTER_INVALID", "cap is a whole number from 1 on.");
  }
  const declared = typeOf(registry, type);
  const table = `${quoteIdentifier(declared.table)} AS "t"`;
  const id = `"t".${quoteIdentifier(declared.columns.id)}::text AS "id"`;
  const own = sqlAccess(orgId, caller, min, { alias: "t", columns: declared.columns, firstParam: 1 });

  let text: string;
  let params: unknown[];
  if (declared.parent === undefined) {
    text = `SELECT ${id} FROM ${table} WHERE ${own.text}`;
    params = own.params;
  } else {
    const above = typeOf(registry, declared.parent.type);
    const live = (alias: "t" | "p", columns: typeof declared.columns, orgParam: string): string =>
      [
        ...(columns.organisationId === null
          ? []
          : [`"${alias}".${quoteIdentifier(columns.organisationId)} = ${orgParam}`]),
        `"${alias}".${quoteIdentifier(columns.deletedAt)} IS NULL`,
        `"${alias}".${quoteIdentifier(columns.lockedAt)} IS NULL`,
      ].join(" AND ");
    const parentTable = `${quoteIdentifier(above.table)} AS "p"`;
    const on = `"p".${quoteIdentifier(above.columns.id)} = "t".${quoteIdentifier(declared.parent.column)}`;
    const inherited = sqlAccess(orgId, caller, min, {
      alias: "p",
      columns: above.columns,
      firstParam: own.nextParam,
    });
    params = [...own.params, ...inherited.params];
    // One more organisation parameter for the conditions `sqlAccess` does not write here.
    const needsOrg = declared.columns.organisationId !== null || above.columns.organisationId !== null;
    const orgParam = needsOrg ? `$${inherited.nextParam}` : "";
    if (needsOrg) params.push(orgId);
    const parentId = `"t".${quoteIdentifier(declared.parent.column)}`;
    const noParent = declared.parent.required ? "" : `${parentId} IS NULL OR `;
    text =
      `SELECT ${id} FROM ${table} LEFT JOIN ${parentTable} ON ${on}` +
      ` WHERE ${own.text} AND (${noParent}("p".${quoteIdentifier(above.columns.id)} IS NOT NULL AND ${live("p", above.columns, orgParam)}))` +
      ` UNION SELECT ${id} FROM ${parentTable} JOIN ${table} ON ${on}` +
      ` WHERE ${inherited.text} AND "t".${quoteIdentifier(declared.columns.inherits)} AND ${live("t", declared.columns, orgParam)}`;
  }
  if (declared.sources !== undefined) {
    const found = await tx.query<{ id: string }>(text, params);
    return judgedIds(tx, registry, type, orgId, caller, min, found.map((row) => row.id));
  }
  const rows = await tx.query<{ id: string }>(`${text} LIMIT ${cap + 1}`, params);
  return rows.length > cap ? null : rows.map((row) => row.id);
}

/**
 * `accessIds` in a short transaction of its own, with the two settings that make Postgres use
 * the index over the keys. They end with the transaction, so no other query ever sees them.
 *
 * `ids`: add `id: { in: ids }` to `whereAccess`. `filter`: `whereAccess` alone. A type that
 * declares `sources` always gets `ids`, however many there are.
 */
export async function listPlan(
  run: RunInTransaction,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  caller: Caller,
  min: MinLevel,
): Promise<ListPlan> {
  const ids = await run(async (tx) => {
    await tx.query("SET LOCAL enable_seqscan = off", []);
    await tx.query("SET LOCAL enable_indexscan = off", []);
    return accessIds(tx, registry, type, orgId, caller, min);
  });
  return ids === null ? { kind: "filter" } : { kind: "ids", ids };
}

/**
 * Lists that stay fast (SPEC-access-core 9.5). The ids are an ADDITION to `whereAccess`: a
 * mistake here can hide something, but never show it.
 */
import { quoteIdentifier, sqlAccess } from "./filters";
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

/**
 * The ids this caller has at least `min` on, or `null` when there are more than `cap`. Two
 * branches: a key on the thing itself, and a key on the parent of a thing that inherits. An
 * empty list is an empty list, never "no filter".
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
  const rows = await tx.query<{ id: string }>(`${text} LIMIT ${cap + 1}`, params);
  return rows.length > cap ? null : rows.map((row) => row.id);
}

/**
 * `accessIds` in a short transaction of its own, with the two settings that make Postgres use
 * the index over the keys. They end with the transaction, so no other query ever sees them.
 *
 * `ids`: add `id: { in: ids }` to `whereAccess`. `filter`: `whereAccess` alone.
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

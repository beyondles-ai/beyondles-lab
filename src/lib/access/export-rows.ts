import { accessRegistry } from "@/lib/access/registry";
import { exportableAccessRows } from "@/lib/platform-client/core/access-list";

/**
 * What of a row may leave the Lab in the tenant export (contract 24i.4, 24k.9
 * and 24u.9). Whoever reads the export must not learn from it that a thing
 * exists which is not in it.
 */

/**
 * The rows of the access tables that leave. `things` holds `<type>:<id>` of
 * every thing that is exported.
 *
 * A row about a thing travels with the thing. A row about an exported thing
 * that NAMES one which stays (who uses it, where it lay before) stays as well,
 * and a thing of another product always counts as one that stays.
 */
export function rowsOfExported<
  Row extends { objectType: string; objectId: string },
>(things: ReadonlySet<string>, rows: readonly Row[]): Row[] {
  const exported = [...things].map((name) => {
    const at = name.indexOf(":");
    return { type: name.slice(0, at), id: name.slice(at + 1) };
  });
  return exportableAccessRows(accessRegistry, rows, exported);
}

export interface NamingField<Name> {
  /** The ids that are exported: of things, or of people. */
  exported: ReadonlySet<string>;
  /**
   * Fields that speak of the same thing in other words: the address of its
   * calendar, the text of its last error. They are emptied with the id, also
   * when it is gone already: then nobody can tell whose words these are.
   */
  with?: readonly Name[];
}

/**
 * A row of any other table that leaves, although single fields of it name
 * something that stays. Such a field becomes `null`; a list of ids loses only
 * the ones that stay. The row handed in is not changed.
 */
export function blankUnexported<Row extends object>(
  row: Row,
  fields: { readonly [Name in keyof Row]?: NamingField<keyof Row> },
): Record<keyof Row, unknown> {
  const told: Record<keyof Row, unknown> = { ...row };
  for (const name of Object.keys(fields) as (keyof Row)[]) {
    const field = fields[name];
    if (field === undefined) continue;
    const { exported, with: others = [] } = field;
    const value = row[name] as unknown;
    if (Array.isArray(value)) {
      told[name] = value.filter((id) => exported.has(id as string));
    } else if (typeof value !== "string" || !exported.has(value)) {
      told[name] = null;
      for (const other of others) told[other] = null;
    }
  }
  return told;
}

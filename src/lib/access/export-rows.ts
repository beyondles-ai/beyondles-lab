import { LAB_KEY } from "@/lib/lab";

/** `thing:<this lab>/<type>/<id>`, wherever it stands in a row. */
const NAMED_THING = new RegExp(`thing:${LAB_KEY}/([a-z_]+)/([^"\\\\/\\s]+)`, "g");

/**
 * The rows of the access tables that may leave the Lab in the tenant export
 * (contract 24i.4 and 24k.9). `things` holds `<type>:<id>` of every thing that
 * is exported.
 *
 * A row about a thing travels with the thing. Alone it would tell that a
 * private one exists, and whose it is. The same goes for a row about a shared
 * thing that NAMES a private one: the consent by which a private thing uses it
 * (`usedBy`), and what an event says about it (`before`, `after`).
 */
export function rowsOfExported<
  Row extends { objectType: string; objectId: string },
>(things: ReadonlySet<string>, rows: readonly Row[]): Row[] {
  return rows.filter(
    (row) =>
      things.has(`${row.objectType}:${row.objectId}`) &&
      [...JSON.stringify(row).matchAll(NAMED_THING)].every((named) =>
        things.has(`${named[1]}:${named[2]}`),
      ),
  );
}

import { accessRegistry, type AccessType } from "@/lib/access/registry";
import type { TenantExport } from "@/server/services/platform-export";

/**
 * What is in a tenant export, and what is not (contract 24x.22, 24y.9).
 *
 * One set decides over rows and files: what stands in the finished export. And
 * what stayed out is said as a number for each table, never for a person, never
 * with an id or a name.
 */

export interface ExportScope {
  /** `<type>:<id>` of every exported thing. The ONE set for rows and files. */
  readonly things: ReadonlySet<string>;
  /** The same for one type, for `blankUnexported`. A type that is not exported: empty. */
  ids(type: AccessType): ReadonlySet<string>;
  /** Did this thing leave? `null`, an unknown id and an unknown type: no. */
  has(type: AccessType, id: string | null): boolean;
}

const NOTHING: ReadonlySet<string> = new Set();

/**
 * The set, read from the export itself: for each type of the registry the ids
 * that stand in `exported.entities` under the name of its table. So a thing is
 * in it only if its row left, and a table that is missing there is empty.
 *
 * A row without its id stops the export: its files would stay behind and the
 * archive would look whole.
 */
export function scopeOfExported(
  exported: Pick<TenantExport, "entities">,
): ExportScope {
  const byType = new Map<string, ReadonlySet<string>>();
  for (const [type, { table, idColumn = "id" }] of Object.entries(
    accessRegistry.types,
  )) {
    const rows = Object.hasOwn(exported.entities, table)
      ? (exported.entities[table] ?? [])
      : [];
    byType.set(
      type,
      new Set(
        rows.map((row) => {
          const id = (row as Record<string, unknown> | null)?.[idColumn];
          if (typeof id !== "string" || id === "")
            throw new Error(
              `tenant export: a row of ${table} has no ${idColumn}, so nobody can tell which files belong to it`,
            );
          return id;
        }),
      ),
    );
  }
  const ids = (type: AccessType) => byType.get(type) ?? NOTHING;
  return {
    things: new Set(
      [...byType].flatMap(([type, of]) => [...of].map((id) => `${type}:${id}`)),
    ),
    ids,
    has: (type, id) => id !== null && ids(type).has(id),
  };
}

/**
 * Personal rows (a chat, a score) without an access list: only those of the
 * person who exports. Nobody named: none. `left` counts the others, also a row
 * that names no person.
 *
 * Hand in `exportedBy` only after `callerOfPerson` found this person: the
 * header alone does not say that somebody is still a member.
 */
export function ownRowsOnly<Row extends object>(
  rows: readonly Row[],
  personField: keyof Row,
  exportedBy: string | undefined,
): { rows: Row[]; left: number } {
  const me = exportedBy?.toLowerCase();
  const own = rows.filter((row) => {
    const person: unknown = row[personField];
    return !!me && typeof person === "string" && person.toLowerCase() === me;
  });
  return { rows: own, left: rows.length - own.length };
}

export interface OmittedRows {
  table: string;
  rows: number;
  /**
   * `personal`: rows of colleagues. `not-shared`: things with a list the whole
   * organisation does not see. `outside-product`: what this Lab does not hold itself.
   */
  reason: "personal" | "not-shared" | "outside-product";
}

/**
 * The field `omitted` of the export, to be spread into it. No field at all when
 * nothing is missing. Only the three fields leave, whatever a line carries.
 */
export function omittedRows(lines: readonly OmittedRows[]): {
  omitted?: OmittedRows[];
} {
  const sums = new Map<string, OmittedRows>();
  for (const { table, rows, reason } of lines) {
    if (!Number.isSafeInteger(rows) || rows < 0)
      throw new Error(
        `tenant export: ${rows} is no number of left out rows of ${table}`,
      );
    if (rows === 0) continue;
    const key = `${reason} ${table}`;
    sums.set(key, { table, rows: rows + (sums.get(key)?.rows ?? 0), reason });
  }
  return sums.size === 0 ? {} : { omitted: [...sums.values()] };
}

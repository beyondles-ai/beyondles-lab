/**
 * The proof that an organisation has nothing to move (SPEC-access-core 24x.5): no row in a registered
 * table and none in a table of the old way. Then one release is enough. It only counts and only reads.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { namedDatabases, type MigrationConfig } from "./migrate";
import { quoted, type AccessRegistry, type SqlExecutor } from "./rule";

export interface NothingToMoveOptions {
  /** Tables of the old way that must be empty too, as an old member table. */
  oldTables?: ReadonlyArray<{ table: string; organisationColumn: string }>;
  /** Why this product has no type at all, in at least 10 characters. The same word as in the guard of `doors`. */
  noTables?: string;
}
type Config = Pick<MigrationConfig, "registry" | "transaction" | "databases" | "workFolder"> & NothingToMoveOptions;

export interface TableCount {
  table: string;
  /** Of the organisation, the trash included. Of the whole table where it has no column for the organisation. */
  rows: number;
  /** A catalogue of the product. It belongs to nobody, and the new code shows it to nobody. */
  withoutOrganisation: number;
}
export interface NothingToMove {
  product: string;
  countedAt: string;
  ok: boolean;
  organisations: Array<{ organisationId: string; tables: TableCount[] }>;
  /**
   * Rows of organisations nobody named. For one organisation only where `config.databases` is missing:
   * then nobody can tell an organisation without rows from one that does not exist.
   */
  unnamed: Array<{ table: string; rows: number }>;
}

/** `of` is an organisation, or `all`. */
export const nothingToMoveFile = (folder: string, of: string) => join(folder, `access-nothing-to-move.${of}.json`);

/** A sentence when the count would prove nothing, else `null`. */
export function nothingToMoveProblem({ registry, noTables }: { registry: AccessRegistry } & NothingToMoveOptions): string | null {
  const types = Object.keys(registry.types).length;
  if (types > 0) return noTables === undefined ? null : "config.noTables is only for a product without any type. This one has types.";
  return typeof noTables === "string" && noTables.trim().length >= 10
    ? null
    : "The registry has no type, so a count proves nothing. Say why in config.noTables, in at least 10 characters.";
}

/** Counts one organisation, or every one of `config.databases`. The result is in the work folder as well. */
export async function nothingToMove(config: Config, of: string, now = new Date()): Promise<NothingToMove> {
  const file = nothingToMoveFile(config.workFolder, of);
  // A count that breaks off must not leave an older proof behind.
  rmSync(file, { force: true });
  const result: NothingToMove = { product: config.registry.productKey, countedAt: now.toISOString(), ok: false, organisations: [], unnamed: [] };
  if (of === "all") {
    for (const { organisations, transaction } of await namedDatabases(config)) {
      const unnamed = new Map<string, number>();
      await transaction(async (at) => {
        for (const [index, organisationId] of organisations.entries()) {
          const tx = await at(organisationId);
          if (index === 0) await onlyRead(tx);
          const counted = await count(config, tx, organisationId, organisations);
          result.organisations.push({ organisationId, tables: counted.map(({ unnamed: _unnamed, ...one }) => one) });
          // The same tables for all, or one of its own for each: the highest number is one that was seen.
          for (const one of counted) if (one.unnamed > 0) unnamed.set(one.table, Math.max(one.unnamed, unnamed.get(one.table) ?? 0));
        }
      });
      for (const [table, rows] of unnamed) result.unnamed.push({ table, rows });
    }
  } else {
    const tables = await config.transaction(of)(async (tx) => {
      await onlyRead(tx);
      return count(config, tx, of, [of]);
    });
    result.organisations.push({ organisationId: of, tables: tables.map(({ unnamed: _unnamed, ...one }) => one) });
    if (config.databases === undefined) {
      result.unnamed.push(...tables.filter((one) => one.unnamed > 0).map(({ table, unnamed }) => ({ table, rows: unnamed })));
    }
  }
  result.ok = result.unnamed.length === 0 && result.organisations.every(({ tables }) => tables.every(({ rows }) => rows === 0));
  mkdirSync(config.workFolder, { recursive: true });
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

const onlyRead = (tx: SqlExecutor) => tx.query("SET TRANSACTION READ ONLY", []);

async function count(
  { registry, oldTables = [] }: Config,
  tx: SqlExecutor,
  organisationId: string,
  named: readonly string[],
): Promise<Array<TableCount & { unnamed: number }>> {
  const tables = new Map<string, string | null>();
  for (const { table, columns } of Object.values(registry.types)) tables.set(table, columns.organisationId);
  for (const { table, organisationColumn } of oldTables) tables.set(table, organisationColumn);
  const counted: Array<TableCount & { unnamed: number }> = [];
  for (const [table, column] of tables) {
    // Old columns hold an id in any spelling. One the count overlooked would be a false zero.
    const its = column === null ? "" : `lower(${quoted(column)}::text)`;
    const [row] = await tx.query<{ rows: unknown; nobodys: unknown; unnamed: unknown }>(
      column === null
        ? `SELECT count(*)::text AS rows, '0' AS nobodys, '0' AS unnamed FROM ${quoted(table)}`
        : `SELECT count(*) FILTER (WHERE ${its} = $1)::text AS rows, count(*) FILTER (WHERE ${its} IS NULL)::text AS nobodys,
                  count(*) FILTER (WHERE ${its} <> ALL ($2::text[]))::text AS unnamed FROM ${quoted(table)}`,
      column === null ? [] : [organisationId, named],
    );
    const [rows, withoutOrganisation, unnamed] = [row?.rows, row?.nobodys, row?.unnamed].map(Number) as [number, number, number];
    if (![rows, withoutOrganisation, unnamed].every(Number.isInteger)) throw new Error(`access-kit: ${table} was not counted.`);
    counted.push({ table, rows, withoutOrganisation, unnamed });
  }
  return counted;
}

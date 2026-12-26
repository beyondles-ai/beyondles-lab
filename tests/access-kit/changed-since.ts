/**
 * `changed-since` (SPEC-access-core 24x.4): what people outside did since the backup. The doors for a "no"
 * (unsubscribe, objection, erasure request) stay open while a product moves, so a restore of the backup
 * would lose it. This command writes it into a file before the restore, and the product replays it after.
 *
 * It only reads. A file that lacks something would look like "nobody said no", so there is one only when
 * every door has answered.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MigrationError, namedDatabases, type MigrationConfig } from "./migrate";
import type { SqlExecutor } from "./rule";

/** One door that stays open in the pause. */
export interface OutsiderDoor {
  /** A fixed word, printed with the number of rows. */
  door: string;
  /**
   * Everything that came in at `since` or later, of this organisation only, with all that is needed to do it
   * again. The transaction can only read.
   */
  read(tx: SqlExecutor, since: Date, organisationId: string): Promise<readonly object[]>;
}
export interface ChangedSinceOptions {
  /** Needed by `changed-since`: every door that stays open while the writes are closed. */
  outsiders?: readonly OutsiderDoor[];
}
type Config = Pick<MigrationConfig, "transaction" | "registry" | "databases" | "workFolder" | "now"> & ChangedSinceOptions;

/** Personal data of people outside. It never leaves the work folder and goes when it was replayed. */
export interface OutsidersFile {
  schemaVersion: 1;
  product: string;
  organisationId: string;
  since: string;
  /** From before the first door was read. What came later may be missing. */
  readAt: string;
  doors: Array<{ door: string; rows: object[] }>;
}

export const outsidersFile = (folder: string, organisationId: string) => join(folder, `access-outsiders.${organisationId}.json`);

/** A sentence when the product has not named its doors properly, else `null`. */
export function changedSinceProblem({ outsiders }: ChangedSinceOptions): string | null {
  if (outsiders === undefined || outsiders.length === 0) {
    return "This product has not said which doors stay open while the writes are closed (config.outsiders).";
  }
  const names = outsiders.map(({ door }) => door);
  return names.every((name) => typeof name === "string" && name.trim() !== "") && new Set(names).size === names.length
    ? null
    : "Every door in config.outsiders needs a name of its own.";
}

/** Answers numbers only. What was found is in the file. */
export async function changedSince(
  config: Config,
  organisationId: string,
  since: Date,
): Promise<{ file: string; doors: Array<{ door: string; rows: number }> }> {
  const problem = changedSinceProblem(config);
  if (problem !== null) throw new Error(`access-kit: ${problem}`);
  const readAt = (config.now ?? (() => new Date()))();
  if (!(since.getTime() <= readAt.getTime())) {
    throw new MigrationError("SINCE_IN_FUTURE", "This moment lies in the future. Name the moment the backup was started.");
  }
  const file = outsidersFile(config.workFolder, organisationId);
  if (existsSync(file)) {
    throw new MigrationError(
      "OUTSIDERS_FILE_THERE",
      `There is a file already, and after a restore it may be the only copy: ${file}. Replay it, or put it aside. Nothing was read.`,
    );
  }
  if (config.databases !== undefined && !(await namedDatabases(config)).some(({ organisations }) => organisations.includes(organisationId))) {
    throw new MigrationError("ORGANISATION_UNKNOWN", "config.databases does not name this organisation. Nothing was read.");
  }

  const doors = await config.transaction(organisationId)(async (tx) => {
    await tx.query("SET TRANSACTION READ ONLY", []);
    const read: OutsidersFile["doors"] = [];
    for (const one of config.outsiders ?? []) read.push({ door: one.door, rows: await rowsOf(one, tx, since, organisationId) });
    if (config.databases === undefined && read.every(({ rows }) => rows.length === 0)) {
      const known = await tx.query("SELECT 1 FROM access_migration WHERE organisation_id = $1", [organisationId]);
      if (known.length === 0) {
        throw new MigrationError(
          "ORGANISATION_UNKNOWN",
          "Nothing was found, and this kit never ran for this organisation. A mistyped id looks the same. Name the organisations in config.databases and run it again.",
        );
      }
    }
    return read;
  });

  const content: OutsidersFile = {
    schemaVersion: 1,
    product: config.registry.productKey,
    organisationId,
    since: since.toISOString(),
    readAt: readAt.toISOString(),
    doors,
  };
  mkdirSync(config.workFolder, { recursive: true });
  writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return { file, doors: doors.map(({ door, rows }) => ({ door, rows: rows.length })) };
}

/** The rows of one door as the file will hold them. Whatever goes wrong, its own words may name a person. */
async function rowsOf({ door, read }: OutsiderDoor, tx: SqlExecutor, since: Date, organisationId: string): Promise<object[]> {
  try {
    const rows: unknown = await read(tx, since, organisationId);
    // Fails when a question of the door failed and the door kept quiet about it.
    await tx.query("SELECT 1", []);
    if (!Array.isArray(rows)) throw new TypeError("no list");
    const kept = JSON.parse(JSON.stringify(rows)) as unknown[];
    // An empty record is what a promise nobody waited for becomes.
    if (!kept.every((row) => typeof row === "object" && row !== null && !Array.isArray(row) && Object.keys(row).length > 0)) {
      throw new TypeError("no records");
    }
    return kept as object[];
  } catch (error) {
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    const what = [name, code].filter((one) => typeof one === "string" && /^\w{1,40}$/.test(one)).join(" ");
    throw new MigrationError(
      "OUTSIDERS_UNREADABLE",
      `The door "${door}" gave no list of records${what === "" ? "" : ` (${what})`}. No file was written: it would look as if nobody had said no.`,
    );
  }
}

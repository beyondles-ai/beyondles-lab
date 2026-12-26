/**
 * The migration runner (SPEC-access-core 19.2): rehearsal, final run, restore of the owners.
 *
 * It writes through `writeAccess` with `op: "migrate"` only. The two exceptions are written out
 * here because the rule has no word for them: a row nobody may see yet is emptied, and an owner
 * column gets its old value back. Nothing of today's columns is changed beside the owner, and the
 * owner only in the final run, only in two cases, and with the old value kept.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  compareRules,
  forProduct,
  loadAccepted,
  type AcceptedDifference,
  type CompareResult,
  type ComparedThing,
  type CompareRulesInput,
} from "./compare";
import { indexOf, mapThing, personOf, type MapFacts, type Mapped, type MigrationMap, type PlatformExport, type TodayThing } from "./map";
import {
  columnsOf,
  quoted,
  typeOf,
  type AccessEntry,
  type AccessRegistry,
  type AccessRule,
  type AccessThing,
  type BrainOfList,
  type LabPrincipals,
  type MigratedState,
  type RunInTransaction,
  type SqlExecutor,
} from "./rule";

export interface MigrationConfig {
  rule: AccessRule;
  registry: AccessRegistry;
  /** One transaction in the database (or the schema) of this organisation. */
  transaction(organisationId: string): RunInTransaction;
  /** The product's `migration-map.ts`. */
  map: MigrationMap;
  /** Asks the platform. Called once per run, and never when an export file is given. */
  fetchExport(organisationId: string): Promise<PlatformExport>;
  /** Every writing route and job of the organisation answers `503 MAINTENANCE` while it is closed. */
  maintenance: { close(organisationId: string): Promise<void>; open(organisationId: string): Promise<void> };
  /**
   * Final run only: after `close`, wait until no transaction holds a registered table or `access_entries`,
   * at most this long, else `NOT_QUIET`. Missing = go on at once. The kit sees a transaction only once it
   * has touched one of these tables, so a slow writer locks its row in its first statement.
   */
  quiet?: { waitMs: number };
  /** Where the export, the records and the report are written. Never inside the repository. */
  workFolder: string;
  /** The folder this kit lies in, for the accepted list. */
  kitFolder: string;
  labPrincipals?: LabPrincipals;
  adminLikeGroups?: readonly string[];
  /** Further machines for the comparison, once the export is known. */
  machines?(exported: PlatformExport): Promise<NonNullable<CompareRulesInput["machines"]>>;
  companyKeyIds?(tx: SqlExecutor, organisationId: string): Promise<string[]>;
  /** Default 500. */
  batch?: number;
  now?: () => Date;
  /** Needed by `complete`: every database of this product, and who has to be ready before the switch. */
  databases?(): Promise<readonly MigrationDatabase[]>;
}

/** One database with the organisations in it, for `complete`. */
export interface MigrationDatabase {
  /** EVERY organisation the new code will serve from this database. One that is not held stops all. */
  organisations: readonly string[];
  /**
   * One real transaction over all of them. `at` gives the executor for one organisation. Where all lie in the
   * same tables that is always the same one. Where each has a schema, it enters that schema first
   * (`SET LOCAL search_path`), in the same transaction; the kit asks for it before every statement.
   */
  transaction<T>(work: (at: (organisationId: string) => Promise<SqlExecutor>) => Promise<T>): Promise<T>;
}

export type MigrationMode = "dry-run" | "rehearsal" | "final";
export type MigrationCode =
  | "ALREADY_COMPLETE"
  | "EXPORT_CHECKSUM"
  | "EXPORT_WRONG"
  | "NO_EXPORT"
  | "NOT_QUIET"
  | "HOLD_WITHOUT_FINAL"
  | "BRAIN_FILE_WRONG"
  | "DATABASES_WRONG"
  | "NOT_COMPLETE"
  | "NO_SLOTS_FILE"
  | "SLOTS_CHECKSUM"
  | "SLOTS_WRONG"
  | "SLOTS_TOO_LATE"
  | "SLOTS_THING_UNKNOWN"
  | "SINCE_IN_FUTURE"
  | "ORGANISATION_UNKNOWN"
  | "OUTSIDERS_UNREADABLE"
  | "OUTSIDERS_FILE_THERE"
  | "NO_LINES_FILE"
  | "LINES_WRONG";

export class MigrationError extends Error {
  constructor(
    readonly code: MigrationCode,
    message: string,
  ) {
    super(message);
    this.name = "MigrationError";
  }
}

interface Id {
  type: string;
  id: string;
}
export interface OwnerBefore extends Id {
  before: string | null;
  /** What the migration wrote, so that the way back overwrites nothing else. */
  after: string | null;
}

/** Ids and numbers only. No title, no name. */
export interface MigrationReport {
  organisationId: string;
  product: string;
  mode: MigrationMode;
  exportChecksum: string;
  startedAt: string;
  finishedAt: string;
  written: number;
  /** How often each row of the mapping table applied, by type. */
  cases: Record<string, Record<string, number>>;
  /** Everything skipped or unusual, by fixed word. */
  unusual: Record<string, Id[]>;
  ownersBefore: number;
  comparison: null | {
    compared: number;
    differences: number;
    byAccepted: Record<string, number>;
    unexplained: CompareResult["unexplained"];
    consents: ConsentProblem[];
  };
  /** How many things get another place in The Brain, by type. Only types with `brainToday`. */
  brain?: Record<string, number>;
  completed: boolean;
  /** Only with `hold`: the final run passed, and waits for `complete`. */
  held?: boolean;
}

export interface ConsentProblem extends Id {
  usedBy: string;
  problem: "entry_without_consent" | "starter_not_covered";
}

export interface MigrationRun {
  report: MigrationReport;
  /** The accepted entries nobody has decided yet. Printed on every run. */
  ownChoice: AcceptedDifference[];
  ok: boolean;
  /** Where the files of this run lie: the work folder, or beside it for a dry run while a final run is held. */
  folder: string;
}

/* ------------------------------------------------------------------------------ export */

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const exportFile = (folder: string, organisationId: string) => join(folder, `access-export.${organisationId}.json`);
export const reportFile = (folder: string, organisationId: string) => join(folder, `access-report.${organisationId}.json`);
export const brainFile = (folder: string, organisationId: string) => join(folder, `access-brain.${organisationId}.json`);

function checkExport(exported: PlatformExport, organisationId: string, product: string): PlatformExport {
  const whole =
    exported?.schemaVersion === 1 &&
    [exported.grants, exported.teams, exported.members, exported.shares].every(Array.isArray) &&
    typeof exported.settings?.personalAllowed === "boolean";
  if (!whole) throw new MigrationError("EXPORT_WRONG", "This is no whole export of the platform.");
  if (exported.organisationId !== organisationId || exported.product !== product) {
    throw new MigrationError("EXPORT_WRONG", "This export belongs to another organisation or product.");
  }
  return exported;
}

/** Fetches the export once and writes it down with its checksum. */
export async function takeExport(config: MigrationConfig, organisationId: string): Promise<{ exported: PlatformExport; checksum: string }> {
  const exported = checkExport(await config.fetchExport(organisationId), organisationId, config.registry.productKey);
  mkdirSync(config.workFolder, { recursive: true });
  const text = `${JSON.stringify(exported, null, 2)}\n`;
  const file = exportFile(config.workFolder, organisationId);
  writeFileSync(file, text);
  const checksum = sha256(text);
  writeFileSync(`${file}.sha256`, `${checksum}\n`);
  return { exported, checksum };
}

/** Reads an export that was taken before. A changed file is refused. */
export function readExport(config: MigrationConfig, organisationId: string): { exported: PlatformExport; checksum: string } {
  const file = exportFile(config.workFolder, organisationId);
  if (!existsSync(file) || !existsSync(`${file}.sha256`)) {
    throw new MigrationError("NO_EXPORT", "There is no export with a checksum for this organisation.");
  }
  const text = readFileSync(file, "utf8");
  const checksum = sha256(text);
  if (readFileSync(`${file}.sha256`, "utf8").trim() !== checksum) {
    throw new MigrationError("EXPORT_CHECKSUM", "The export was changed after it was taken. Take a new one.");
  }
  return { exported: checkExport(JSON.parse(text) as PlatformExport, organisationId, config.registry.productKey), checksum };
}

/* -------------------------------------------------------------------------------- plan */

interface Planned extends Id {
  today: TodayThing;
  mapped: Mapped;
  /** The owner column would get another value. */
  ownerChanges: boolean;
}

/** Everything of the organisation, parents before their children. */
async function plan(
  config: MigrationConfig,
  tx: SqlExecutor,
  exported: PlatformExport,
  now: Date,
  /** Owners as they were before the final run, for the comparison after it. */
  before: readonly OwnerBefore[] = [],
): Promise<Planned[]> {
  const { registry, rule, map } = config;
  const organisationId = exported.organisationId;
  for (const type of Object.keys(registry.types)) {
    if (map[type] === undefined) throw new Error(`access-kit: the migration map says nothing about "${type}".`);
  }
  const types = Object.keys(map).sort(
    (a, b) => Number(typeOf(registry, a).parent !== undefined) - Number(typeOf(registry, b).parent !== undefined),
  );
  const facts: MapFacts = { organisationId, registry, rule, exported, now };
  const index = indexOf(exported);
  const today = new Map<string, Map<string, TodayThing>>();
  const planned: Planned[] = [];
  const states = new Map<string, Planned>();
  const owners = new Map(before.map((one) => [`${one.type}/${one.id}`, one.before]));
  for (const type of types) {
    const declared = map[type] as MigrationMap[string];
    const rows = new Map((await declared.read(tx, organisationId)).map((row) => {
      const owner = owners.get(`${type}/${row.id}`);
      return [row.id, owner === undefined ? row : { ...row, ownerUserId: owner }];
    }));
    today.set(type, rows);
    const above = typeOf(registry, type).parent;
    for (const thing of rows.values()) {
      const parentId = thing.parentId ?? null;
      const parent = above === undefined || parentId === null ? undefined : (today.get(above.type)?.get(parentId) ?? null);
      const mapped = mapThing(type, thing, parent, declared, facts, index);
      const ownerChanges = mapped.state !== null && mapped.state.ownerUserId !== thing.ownerUserId;
      const one = { type, id: thing.id, today: thing, mapped, ownerChanges };
      planned.push(one);
      states.set(`${type}/${thing.id}`, one);
    }
  }
  // The circle of a using thing of the same product is known only now.
  for (const { mapped, today: thing } of planned) {
    for (const slot of thing.slots ?? []) {
      if (slot.circle !== undefined) continue;
      const user = states.get(slot.usedBy.replace(`thing:${registry.productKey}/`, ""));
      if (user === undefined) throw new Error(`access-kit: ${slot.usedBy} uses a thing, but its circle is not known.`);
      const consent = mapped.state?.consents.find((one) => one.usedBy === slot.usedBy && one.slotOrKind === slot.slot);
      if (consent !== undefined) consent.circle = circleToday(user, states, config);
    }
  }
  return planned;
}

function circleToday(user: Planned, states: ReadonlyMap<string, Planned>, config: MigrationConfig): string[] {
  const { rule, registry } = config;
  const { state } = user.mapped;
  if (state === null) return [];
  const own = rule.circleOf(state);
  const above = typeOf(registry, user.type).parent;
  const parent = state.inherits && above ? states.get(`${above.type}/${user.today.parentId}`)?.mapped.state : null;
  return [...new Set([...own, ...(parent ? rule.circleOf(parent) : [])])].sort();
}

/* --------------------------------------------------------------------------------- run */

/**
 * Export, report and the file for The Brain of a held run are read again after the switch. A dry run in
 * between computes with a newer export and would put its own in their place, and nobody could take the
 * final run again once `complete` has passed. So it writes into this folder in the work folder.
 */
const WHILE_HELD = "dry-run-while-held";

export async function migrate(
  given: MigrationConfig,
  organisationId: string,
  mode: MigrationMode,
  options: {
    /** Use the export file of an earlier run. Never for the final run. */
    keepExport?: boolean;
    /** Final run only: passes without completing, so that `restoreOwners` still works. `completeHeld` completes. */
    hold?: boolean;
  } = {},
): Promise<MigrationRun> {
  let config = given;
  const run = config.transaction(organisationId);
  const clock = config.now ?? (() => new Date());
  const startedAt = clock();
  const accepted = loadAccepted(config.kitFolder);
  const final = mode === "final";
  const unusable = brainProblem(config);
  if (unusable !== null) throw new Error(`access-kit: ${unusable}`);
  if (config.quiet !== undefined && !(Number.isFinite(config.quiet.waitMs) && config.quiet.waitMs > 0)) {
    throw new Error("access-kit: quiet.waitMs is a number of milliseconds above zero.");
  }
  if (final && options.keepExport === true) {
    throw new MigrationError("EXPORT_WRONG", "The final run takes a fresh export, always.");
  }
  if (!final && options.hold === true) {
    throw new MigrationError("HOLD_WITHOUT_FINAL", "Only a final run can be held.");
  }
  await run((tx) => refuseCompleted(tx, organisationId));
  if (final) {
    await config.maintenance.close(organisationId);
    if (config.quiet !== undefined) await waitUntilQuiet(config, run, config.quiet.waitMs);
  }

  const kept = options.keepExport === true ? readExport(config, organisationId) : null;
  if (mode === "dry-run" && (await run((tx) => isHeld(tx, organisationId)))) config = { ...given, workFolder: join(given.workFolder, WHILE_HELD) };
  const { exported, checksum } = kept ?? (await takeExport(config, organisationId));
  const report: MigrationReport = {
    organisationId,
    product: config.registry.productKey,
    mode,
    exportChecksum: checksum,
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    written: 0,
    cases: {},
    unusual: {},
    ownersBefore: 0,
    comparison: null,
    completed: false,
  };

  let compared: CompareResult | null = null;
  let consents: ConsentProblem[] = [];
  let brain: BrainAfterMove["things"] | null = null;
  if (mode === "dry-run") {
    // The same work in one transaction that never commits.
    try {
      await run(async (tx) => {
        const nested: RunInTransaction = (work) => work(tx);
        await fill(config, nested, exported, checksum, mode, report, startedAt);
        ({ compared, consents } = await compareNow(config, tx, exported, accepted));
        brain = await brainMoves(config, tx, exported);
        throw new RolledBack();
      });
    } catch (error) {
      if (!(error instanceof RolledBack)) throw error;
    }
  } else {
    await fill(config, run, exported, checksum, mode, report, startedAt);
    ({ compared, consents } = await run((tx) => compareNow(config, tx, exported, accepted)));
    brain = await run((tx) => brainMoves(config, tx, exported));
  }
  const result = compared as CompareResult | null;
  report.comparison = {
    compared: result?.compared ?? 0,
    differences: result?.differences.length ?? 0,
    byAccepted: countBy((result?.differences ?? []).map((one) => one.accepted ?? "unexplained")),
    unexplained: result?.unexplained ?? [],
    consents,
  };
  if (brain !== null) {
    const things: BrainAfterMove["things"] = brain;
    report.brain = Object.fromEntries(Object.entries(things).map(([type, ids]) => [type, ids.length]));
    // Before anything is completed: a completed organisation always has its file.
    const after: BrainAfterMove = { organisationId, product: report.product, mode, exportChecksum: checksum, things };
    mkdirSync(config.workFolder, { recursive: true });
    writeFileSync(brainFile(config.workFolder, organisationId), `${JSON.stringify(after, null, 2)}\n`);
  }
  const foreign = report.unusual.already_managed ?? [];
  const ok = (result?.unexplained.length ?? 0) === 0 && consents.length === 0 && (!final || foreign.length === 0);

  report.finishedAt = clock().toISOString();
  if (mode !== "dry-run") {
    report.completed = final && ok && options.hold !== true;
    if (options.hold === true) report.held = ok;
    await run(async (tx) => {
      // The file holds every single difference; the row holds how many there were.
      const last = { ...report, comparison: { ...report.comparison, unexplained: result?.unexplained.length ?? 0 } };
      await tx.query(
        `UPDATE access_migration SET report = report || $2::jsonb${report.completed ? ", completed_at = now()" : ""}
          WHERE organisation_id = $1 AND completed_at IS NULL`,
        [organisationId, JSON.stringify({ last, ...(report.held === true ? { held: { at: report.finishedAt } } : {}) })],
      );
    });
  }
  mkdirSync(config.workFolder, { recursive: true });
  writeFileSync(reportFile(config.workFolder, organisationId), `${JSON.stringify(report, null, 2)}\n`);
  return { report, ok, ownChoice: forProduct(accepted, config.registry.productKey).filter((one) => one.status === "own_choice"), folder: config.workFolder };
}

async function isHeld(tx: SqlExecutor, organisationId: string): Promise<boolean> {
  const rows = await tx.query("SELECT 1 FROM access_migration WHERE organisation_id = $1 AND report -> 'held' IS NOT NULL", [organisationId]);
  return rows.length > 0;
}

class RolledBack extends Error {}

/* ------------------------------------------------------------------------------- quiet */

/** Between two tries, so that the readers of all organisations do not queue behind the lock all the time. */
const QUIET_PAUSE_MS = 2_000;

/**
 * A write that began before the closing would come after the run has read, and be lost. A lock on the
 * whole table is given only when nobody holds the table any more, so one after the other is asked for and
 * let go at once. The list of sessions would not do: a plain role cannot see what others do there.
 */
async function waitUntilQuiet({ registry }: MigrationConfig, run: RunInTransaction, waitMs: number): Promise<void> {
  const until = performance.now() + waitMs;
  for (const table of [...new Set(["access_entries", ...Object.values(registry.types).map((type) => type.table)])].sort()) {
    while (!(await freeNow(run, table))) {
      const left = until - performance.now();
      if (left <= 0) {
        throw new MigrationError(
          "NOT_QUIET",
          `A transaction still holds "${table}" after ${waitMs / 1000} seconds. Nothing was written, and the writes stay closed. Find out what is still writing, then run it again.`,
        );
      }
      await new Promise<void>((done) => setTimeout(done, Math.min(QUIET_PAUSE_MS, left)));
    }
  }
}

async function freeNow(run: RunInTransaction, table: string): Promise<boolean> {
  try {
    await run(async (tx) => {
      await tx.query("SET LOCAL lock_timeout = '1s'", []);
      await tx.query(`LOCK TABLE ${quoted(table)} IN ACCESS EXCLUSIVE MODE`, []);
    });
    return true;
  } catch (error) {
    if (lockNotGiven(error)) return false;
    throw error;
  }
}

/** Postgres says 55P03. `pg` hands it on as `code`; Prisma puts it into `meta`, at a place that depends on its version. */
function lockNotGiven(error: unknown): boolean {
  const { code, meta } = (error ?? {}) as {
    code?: unknown;
    meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  return [code, meta?.code, meta?.driverAdapterError?.cause?.originalCode].includes("55P03");
}

async function refuseCompleted(tx: SqlExecutor, organisationId: string): Promise<void> {
  const rows = await tx.query<{ completed_at: unknown }>(
    "SELECT completed_at FROM access_migration WHERE organisation_id = $1 FOR UPDATE",
    [organisationId],
  );
  if (rows[0] !== undefined && rows[0].completed_at !== null) {
    throw new MigrationError("ALREADY_COMPLETE", "This organisation is migrated. The script does nothing more.");
  }
}

/**
 * Writes the result for today's data, batch by batch. Everything is computed again on every run,
 * also after an abort: what an earlier run wrote is replaced, and what is no longer shared goes.
 */
async function fill(
  config: MigrationConfig,
  run: RunInTransaction,
  exported: PlatformExport,
  checksum: string,
  mode: MigrationMode,
  report: MigrationReport,
  now: Date,
): Promise<void> {
  const { organisationId } = exported;
  const planned = await run(async (tx) => {
    await refuseCompleted(tx, organisationId);
    await tx.query(
      // Whatever an earlier run held is written again from here on, so it has to pass again.
      `INSERT INTO access_migration (organisation_id, export_checksum) VALUES ($1, $2)
       ON CONFLICT (organisation_id) DO UPDATE SET export_checksum = EXCLUDED.export_checksum, report = access_migration.report - 'held'
         WHERE access_migration.completed_at IS NULL`,
      [organisationId, checksum],
    );
    return plan(config, tx, exported, now);
  });
  const unusual = (word: string, { type, id }: Id) => (report.unusual[word] ??= []).push({ type, id });
  for (const one of planned) {
    const counts = (report.cases[one.type] ??= {});
    for (const name of new Set(one.mapped.cases)) counts[name] = (counts[name] ?? 0) + 1;
    for (const word of new Set(one.mapped.reports)) unusual(word, one);
  }

  const size = config.batch ?? 500;
  for (let from = 0; from < planned.length; from += size) {
    const batch = planned.slice(from, from + size);
    const { written, left, managed } = await run((tx) => writeBatch(config, tx, organisationId, batch, mode === "final", now));
    report.written += written;
    for (const one of left) unusual("left_until_the_final_run", one);
    for (const one of managed) unusual("already_managed", one);
  }
  report.ownersBefore = (await run((tx) => ownersBefore(tx, organisationId))).length;
}

async function writeBatch(
  config: MigrationConfig,
  tx: SqlExecutor,
  organisationId: string,
  batch: readonly Planned[],
  final: boolean,
  now: Date,
): Promise<{ written: number; left: Id[]; managed: Id[] }> {
  // Locks the row of this organisation: two runs at once work one after the other.
  await refuseCompleted(tx, organisationId);
  const left: Id[] = [];
  const managed: Id[] = [];
  const owners: OwnerBefore[] = [];
  let written = 0;
  for (const { type, id, today, mapped, ownerChanges } of batch) {
    const ref = { type, id, organisationId };
    if (mapped.state === null || (ownerChanges && !final)) {
      if (!(await emptyThing(config, tx, organisationId, { type, id }))) managed.push({ type, id });
      else if (mapped.state !== null) left.push({ type, id });
      continue;
    }
    const answer = await config.rule.writeAccess(tx, config.registry, {
      ref,
      caller: { system: true, organisationId, service: "migration" },
      now,
      op: "migrate",
      state: mapped.state,
    });
    if (!answer.ok) {
      if (answer.code !== "ALREADY_MANAGED") throw new Error(`access-kit: ${type} ${id} was refused with ${answer.code}.`);
      managed.push({ type, id });
      continue;
    }
    written += 1;
    if (ownerChanges) owners.push({ type, id, before: today.ownerUserId, after: mapped.state.ownerUserId });
  }
  if (owners.length > 0) {
    // The first value that was ever kept wins: after an abort the column holds the new one already.
    const kept = await ownersBefore(tx, organisationId);
    const known = new Set(kept.map((one) => `${one.type}/${one.id}`));
    await keepOwners(tx, organisationId, [...kept, ...owners.filter((one) => !known.has(`${one.type}/${one.id}`))]);
  }
  return { written, left, managed };
}

async function ownersBefore(tx: SqlExecutor, organisationId: string): Promise<OwnerBefore[]> {
  const rows = await tx.query<{ owners: OwnerBefore[] | null }>(
    `SELECT report -> 'ownersBefore' AS owners FROM access_migration WHERE organisation_id = $1`,
    [organisationId],
  );
  return rows[0]?.owners ?? [];
}

async function keepOwners(tx: SqlExecutor, organisationId: string, owners: readonly OwnerBefore[]): Promise<void> {
  await tx.query(
    `UPDATE access_migration SET report = jsonb_set(report, '{ownersBefore}', $2::jsonb) WHERE organisation_id = $1`,
    [organisationId, JSON.stringify(owners)],
  );
}

/**
 * Nobody sees this thing until the final run, or at all (the clearing list). What an earlier
 * rehearsal wrote goes. `false` = a person has changed the list already, so nothing was touched.
 */
async function emptyThing(config: MigrationConfig, tx: SqlExecutor, organisationId: string, { type, id }: Id): Promise<boolean> {
  const { table, columns } = typeOf(config.registry, type);
  const at = [organisationId, type, id];
  const touched = await tx.query(
    `SELECT 1 FROM ${quoted(table)} WHERE ${quoted(columns.id)}::text = $1 AND ${quoted(columns.accessVersion)} <> 1`,
    [id],
  );
  const persons = await tx.query(
    `SELECT 1 FROM access_entries WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND origin = 'person'`,
    at,
  );
  if (touched.length > 0 || persons.length > 0) return false;
  await tx.query(
    `UPDATE ${quoted(table)} SET ${quoted(columns.accessKeys)} = '{}', ${quoted(columns.managedBy)} = NULL,
            ${quoted(columns.inherits)} = false, ${quoted(columns.firstSharedAt)} = NULL
      WHERE ${quoted(columns.id)}::text = $1`,
    [id],
  );
  for (const name of ["access_entries", "access_consents", "access_blocked"]) {
    await tx.query(`DELETE FROM ${name} WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3`, at);
  }
  return true;
}

/* --------------------------------------------------------------------------- The Brain */

/** What gets another place in The Brain through the move. Whoever opens the writes hands these on (24y.6). */
export interface BrainAfterMove {
  organisationId: string;
  product: string;
  mode: MigrationMode;
  /** Of the export of this run. An older file does not carry the checksum in `access_migration`. */
  exportChecksum: string;
  /** Ids by type, every type with `brainToday`, also one where nothing changes. */
  things: Record<string, string[]>;
}

/** A sentence when the map asks for something the handed in rule cannot answer, else `null`. */
export function brainProblem({ map, rule }: Pick<MigrationConfig, "map" | "rule">): string | null {
  const asked = Object.keys(map).find((type) => map[type]?.brainToday !== undefined);
  return asked === undefined || rule.brainOfThing !== undefined
    ? null
    : `the type ${asked} has a brainToday, but the rule this product hands in has no brainOfThing.`;
}

/**
 * Every thing whose brain after the move is not the place the old code wrote it to. The place after it
 * comes from the rule, asked about the state this move writes, with the marks (trash, lock, rest) the row
 * has. The old owners come from before the final run, or a run that broke off would hide them.
 */
async function brainMoves(config: MigrationConfig, tx: SqlExecutor, exported: PlatformExport): Promise<BrainAfterMove["things"] | null> {
  const { map, registry, rule } = config;
  const asked = Object.keys(map).filter((type) => map[type]?.brainToday !== undefined);
  if (asked.length === 0) return null;
  const { organisationId } = exported;
  const planned = new Map(
    (await plan(config, tx, exported, new Date(0), await ownersBefore(tx, organisationId))).map((one) => [`${one.type}/${one.id}`, one]),
  );
  const rows = new Map<string, AccessThing>();
  for (const type of new Set(asked.flatMap((name) => [name, typeOf(registry, name).parent?.type ?? name]))) {
    for (const row of await rowsOf(config, tx, type, organisationId)) rows.set(`${type}/${row.id}`, row);
  }
  /** The row with the list this move gives it. On the clearing list it has none, and belongs to nobody. */
  const moved = (key: string): AccessThing | null => {
    const row = rows.get(key);
    const one = planned.get(key);
    if (row === undefined || one === undefined) return null;
    const { ownerUserId, managedBy, inherits, entries } = one.mapped.state ?? { ownerUserId: null, managedBy: null, inherits: false, entries: [] };
    const given = entries.map(({ principal, level }) => ({ principal, level, grantedBy: null, grantedAt: new Date(0), origin: "migration" as const }));
    const accessKeys = rule.accessKeysOf({ ownerUserId, managedBy, entries: given });
    return { ...row, ownerUserId, managedBy, inherits, accessKeys, sources: undefined };
  };

  const things: BrainAfterMove["things"] = Object.fromEntries(asked.map((type) => [type, []]));
  for (const { type, id, today } of planned.values()) {
    const declared = map[type];
    const thing = declared?.brainToday === undefined ? null : moved(`${type}/${id}`);
    // Erased since the plan was read.
    if (declared?.brainToday === undefined || thing === null) continue;
    const above = typeOf(registry, type).parent;
    const parentId = today.parentId ?? null;
    const parentToday = above === undefined || parentId === null ? undefined : (planned.get(`${above.type}/${parentId}`)?.today ?? null);
    const parent = above === undefined || thing.parentId === null ? null : moved(`${above.type}/${thing.parentId}`);
    // Nobody has a level on a thing whose container is gone, and the rule refuses the question.
    const after: BrainOfList = thing.parentId !== null && parent === null ? { kind: "none" } : (rule.brainOfThing as NonNullable<AccessRule["brainOfThing"]>)(thing, parent);
    if (placeInBrain(type, declared.brainToday(today, parentToday)) !== placeInBrain(type, after)) things[type]?.push(id);
  }
  for (const ids of Object.values(things)) ids.sort();
  return things;
}

/** One text per place. An answer nobody can read must not look like "nothing was written". */
function placeInBrain(type: string, brain: BrainOfList | null | undefined): string {
  const id = brain?.kind === "team" ? brain.teamId : brain?.kind === "owner" ? brain.userId : "";
  const known = brain?.kind === "company" || brain?.kind === "none" || (typeof id === "string" && id !== "");
  if (!known) throw new Error(`access-kit: brainToday of the type ${type} gave no answer the kit knows.`);
  return `${brain?.kind}:${id}`;
}

/* ----------------------------------------------------------------------------- compare */

/** The comparison of 19.3 on what stands in the database now. */
export async function compareNow(
  config: MigrationConfig,
  tx: SqlExecutor,
  exported: PlatformExport,
  accepted: readonly AcceptedDifference[],
): Promise<{ compared: CompareResult; consents: ConsentProblem[] }> {
  const { registry, rule, map } = config;
  const { groupsWithoutPerson } = registry;
  const { organisationId } = exported;
  const totals: CompareResult = { compared: 0, differences: [], unexplained: [] };
  const machines = await config.machines?.(exported);
  const companyKeyIds = await config.companyKeyIds?.(tx, organisationId);
  const consents: ConsentProblem[] = [];
  const planned = await plan(config, tx, exported, new Date(0), await ownersBefore(tx, organisationId));
  const today = new Map(planned.map((one) => [`${one.type}/${one.id}`, one]));
  const now = new Map<string, AccessThing>();
  for (const type of Object.keys(map)) {
    for (const thing of await thingsOf(config, tx, type, organisationId)) now.set(`${type}/${thing.id}`, thing);
  }
  await lookPastRest(config, tx, organisationId, now);

  for (const type of Object.keys(map)) {
    const above = typeOf(registry, type).parent;
    const things: ComparedThing[] = [];
    for (const one of planned.filter((candidate) => candidate.type === type)) {
      const thing = now.get(`${type}/${one.id}`);
      if (thing === undefined) continue;
      // Left alone by the rehearsal, and standing in the report: nothing to compare yet.
      if (one.ownerChanges && thing.accessKeys.length === 0) continue;
      const parentKey = thing.parentId === null || above === undefined ? null : `${above.type}/${thing.parentId}`;
      const parentToday = parentKey === null ? undefined : today.get(parentKey);
      const parent = parentKey === null ? null : (now.get(parentKey) ?? null);
      if (parentToday?.ownerChanges === true && parent?.accessKeys.length === 0) continue;
      const container = one.today.visibility === undefined && one.today.collectionId === undefined ? parentToday?.today : one.today;
      const fields = {
        ownerUserId: container?.ownerUserId ?? null,
        visibility: container?.visibility ?? null,
        collectionId: container?.collectionId ?? null,
      };
      things.push({
        today: { type, id: one.id, ...fields },
        // A contained thing without a container of its own is judged by the one it lies in.
        ...(container === one.today || container === undefined || above === undefined
          ? {}
          : { judged: { type: above.type, id: container.id, ...fields } }),
        thing,
        parent,
        parentOwnerUserId: personOf(parentToday?.today.ownerUserId),
      });
    }
    const part = await compareRules({
      rule,
      productKey: registry.productKey,
      exported,
      things,
      accepted,
      judge: map[type]?.legacy,
      labPrincipals: config.labPrincipals,
      adminLikeGroups: config.adminLikeGroups,
      groupsWithoutPerson,
      companyKeyIds,
      machines,
    });
    totals.compared += part.compared;
    // One by one: a call takes about 120,000 arguments, and a wrong mapping can make more differences.
    for (const one of part.differences) totals.differences.push(one);
    for (const one of part.unexplained) totals.unexplained.push(one);
  }

  /* ---- no cap or thing entry without a live consent, and every starter of today is covered */
  const loose = await tx.query<{ object_type: string; object_id: string; principal: string }>(
    `SELECT e.object_type, e.object_id, e.principal FROM access_entries e
      WHERE e.organisation_id = $1 AND (e.principal LIKE 'cap:%' OR e.principal LIKE 'thing:%') AND NOT EXISTS (
        SELECT 1 FROM access_consents c
         WHERE c.organisation_id = e.organisation_id AND c.object_type = e.object_type AND c.object_id = e.object_id
           AND c.used_by = e.principal AND c.slot_or_kind = 'entry' AND c.given_at IS NOT NULL AND c.ended_at IS NULL)`,
    [organisationId],
  );
  for (const row of loose) {
    consents.push({ type: row.object_type, id: row.object_id, usedBy: row.principal, problem: "entry_without_consent" });
  }
  const live = await tx.query<{ object_type: string; object_id: string; used_by: string; slot_or_kind: string; circle: string[] }>(
    `SELECT object_type, object_id, used_by, slot_or_kind, circle FROM access_consents
      WHERE organisation_id = $1 AND given_at IS NOT NULL AND ended_at IS NULL`,
    [organisationId],
  );
  const circles = new Map(live.map((row) => [JSON.stringify([row.object_type, row.object_id, row.used_by, row.slot_or_kind]), new Set(row.circle)]));
  for (const one of planned) {
    const state: MigratedState | null = one.mapped.state;
    if (state === null || (now.get(`${one.type}/${one.id}`)?.accessKeys.length ?? 0) === 0) continue;
    for (const { usedBy, slotOrKind, circle } of state.consents) {
      const given = circles.get(JSON.stringify([one.type, one.id, usedBy, slotOrKind]));
      if (!circle.every((starter) => given?.has(starter))) {
        consents.push({ type: one.type, id: one.id, usedBy, problem: "starter_not_covered" });
      }
    }
  }
  return { compared: totals, consents };
}

async function rowsOf(config: MigrationConfig, tx: SqlExecutor, type: string, organisationId: string): Promise<AccessThing[]> {
  const { registry, rule } = config;
  const declared = typeOf(registry, type);
  const { table, columns } = declared;
  const rows = await tx.query(
    `SELECT ${columnsOf(declared).map(quoted).join(", ")} FROM ${quoted(table)}${columns.organisationId === null ? "" : ` WHERE ${quoted(columns.organisationId)} = $1`}`,
    columns.organisationId === null ? [] : [organisationId],
  );
  return rows.map((row) => rule.thingFromRow(registry, type, row, organisationId));
}

async function thingsOf(config: MigrationConfig, tx: SqlExecutor, type: string, organisationId: string): Promise<AccessThing[]> {
  // Today's rule knows no trash, no lock and no cap by the sources of a thing (5.4). All three are
  // new, so the comparison looks past them: it is about the lists. Each of them only takes away.
  return (await rowsOf(config, tx, type, organisationId)).map((thing) => ({
    ...thing,
    deletedAt: null,
    lockedAt: null,
    sources: undefined,
  }));
}

/**
 * A thing at rest (24m.6) is one more mark that only takes away, so the comparison looks past it as well:
 * its list is judged as it counts after the release. The keys of such a thing and of what it contains
 * leave the list out, so they are made here again from the stored entries.
 */
async function lookPastRest(
  { rule, registry }: MigrationConfig,
  tx: SqlExecutor,
  organisationId: string,
  things: Map<string, AccessThing>,
): Promise<void> {
  const resting = [...things].filter(([, thing]) => {
    const above = typeOf(registry, thing.type).parent;
    return thing.held === true || (above !== undefined && things.get(`${above.type}/${thing.parentId}`)?.held === true);
  });
  if (resting.length === 0) return;
  const rows = await tx.query<AccessEntry & { type: string; id: string }>(
    `SELECT object_type AS type, object_id AS id, principal, level, granted_by::text AS "grantedBy", granted_at AS "grantedAt", origin
       FROM access_entries WHERE organisation_id = $1 AND (object_type, object_id) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
    [organisationId, resting.map(([, { type }]) => type), resting.map(([, { id }]) => id)],
  );
  const entries = new Map<string, AccessEntry[]>();
  for (const { type, id, ...entry } of rows) entries.set(`${type}/${id}`, [...(entries.get(`${type}/${id}`) ?? []), entry]);
  for (const [key, thing] of resting) {
    // No key at all: the rehearsal has left it alone, or it takes over the list of its container.
    const keys = thing.accessKeys.length === 0 ? thing.accessKeys : rule.accessKeysOf({ ...thing, held: undefined, entries: entries.get(key) ?? [] });
    things.set(key, { ...thing, held: undefined, accessKeys: keys });
  }
}

function countBy(words: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const word of words) counts[word] = (counts[word] ?? 0) + 1;
  return counts;
}

/* ------------------------------------------------------------------------ the way back */

export interface RestoreResult {
  restored: number;
  /** The column holds neither what the migration wrote nor the old value. Left as it is. */
  changedSince: Id[];
}

/** Writes the old owners back, exactly, and opens the writes. Only while nothing is completed. */
export async function restoreOwners(config: MigrationConfig, organisationId: string): Promise<RestoreResult> {
  const run = config.transaction(organisationId);
  const result = await run(async (tx) => {
    // Without a row nothing was written yet, but the writes may be closed already.
    await refuseCompleted(tx, organisationId);
    const owners = await ownersBefore(tx, organisationId);
    const changedSince: Id[] = [];
    let restored = 0;
    for (const { type, id, before, after } of owners) {
      const { table, columns } = typeOf(config.registry, type);
      const rows = await tx.query<{ owner: string | null }>(
        `SELECT ${quoted(columns.ownerUserId)}::text AS owner FROM ${quoted(table)} WHERE ${quoted(columns.id)}::text = $1 FOR UPDATE`,
        [id],
      );
      const current = rows[0];
      if (current === undefined) continue;
      if (current.owner !== after && current.owner !== before) {
        changedSince.push({ type, id });
        continue;
      }
      // Without its keys the row is what it was before the final run: today's code reads only the owner.
      if (!(await emptyThing(config, tx, organisationId, { type, id }))) {
        changedSince.push({ type, id });
        continue;
      }
      await tx.query(
        `UPDATE ${quoted(table)} SET ${quoted(columns.ownerUserId)} = $2 WHERE ${quoted(columns.id)}::text = $1`,
        [id, before],
      );
      restored += 1;
    }
    const left = new Set(changedSince.map((one) => `${one.type}/${one.id}`));
    await keepOwners(tx, organisationId, owners.filter((one) => left.has(`${one.type}/${one.id}`)));
    await tx.query("UPDATE access_migration SET report = report - 'held' WHERE organisation_id = $1", [organisationId]);
    return { restored, changedSince };
  });
  await config.maintenance.open(organisationId);
  return result;
}

/* ---------------------------------------------------------------------------- complete */

export interface CompleteResult {
  ok: boolean;
  /** Completed by this call. */
  completed: string[];
  /** Not held and not complete: nothing was written because of them. */
  waiting: string[];
}

/** Every database of the product. Stops when the list does not name every organisation exactly once. */
export async function namedDatabases(config: Pick<MigrationConfig, "databases">): Promise<readonly MigrationDatabase[]> {
  const databases = (await config.databases?.()) ?? [];
  const named = databases.flatMap(({ organisations }) => organisations);
  const whole =
    databases.every(({ organisations }) => organisations.length > 0) &&
    named.length > 0 &&
    named.every((one) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(one)) &&
    new Set(named).size === named.length;
  if (!whole) {
    throw new MigrationError("DATABASES_WRONG", "config.databases has to name every organisation once, by its id in lower case.");
  }
  return databases;
}

/**
 * The second step after `final` with `hold`: completes every held organisation, all of one database in one
 * transaction. All or none: the new code serves all of them at once, and an organisation without lists would
 * see nothing. Every database is looked at before the first is written. When it breaks between two databases,
 * the same call again completes the rest.
 *
 * A map with `brainToday` also needs the file of each held run: it is handed on after the switch, and by then
 * no final run could write it any more. So it is looked at here, while there is still a way.
 *
 * The writes have to be closed since the runs were held. The kit cannot see that.
 */
export async function completeHeld(
  config: Pick<MigrationConfig, "databases"> & Partial<Pick<MigrationConfig, "map" | "workFolder">>,
): Promise<CompleteResult> {
  const databases = await namedDatabases(config);
  const result: CompleteResult = { ok: false, completed: [], waiting: [] };
  const sums = new Map<string, string>();
  for (const database of databases) {
    const state = await database.transaction((at) => stateOf(at, database, false));
    result.waiting.push(...state.waiting);
    for (const organisationId of state.held) sums.set(organisationId, state.checksums.get(organisationId) ?? "");
  }
  if (result.waiting.length > 0) return result;
  const lost = [...sums].filter(([organisationId, checksum]) => !brainFileFits(config, organisationId, checksum)).map(([organisationId]) => organisationId);
  if (lost.length > 0) {
    throw new MigrationError(
      "BRAIN_FILE_WRONG",
      `The file for The Brain of the held run is missing, or not of that run: ${lost.join(", ")}. Nothing was completed. Use the work folder of the held run, or run migrate --final --hold again for them.`,
    );
  }
  for (const database of databases) {
    const { held, waiting } = await database.transaction(async (at) => {
      const state = await stateOf(at, database, true);
      if (state.waiting.length > 0) return state;
      for (const organisationId of state.held) {
        const rows = await (await at(organisationId)).query(
          `UPDATE access_migration SET completed_at = now(), report = jsonb_set(report - 'held', '{last,completed}', 'true'::jsonb)
            WHERE organisation_id = $1 AND completed_at IS NULL RETURNING 1`,
          [organisationId],
        );
        if (rows.length !== 1) throw new Error(`access-kit: the row of ${organisationId} lies in another place than config.databases says.`);
      }
      return state;
    });
    // Somebody took one back in this very moment. What other databases completed stays completed.
    result.waiting.push(...waiting);
    if (waiting.length > 0) return result;
    result.completed.push(...held);
  }
  return { ...result, ok: true };
}

/** Is the file of this held run there, as whoever opens the writes will need it? Without `brainToday` there is none. */
function brainFileFits({ map, workFolder }: Partial<Pick<MigrationConfig, "map" | "workFolder">>, organisationId: string, checksum: string): boolean {
  if (workFolder === undefined || !Object.values(map ?? {}).some((declared) => declared?.brainToday !== undefined)) return true;
  try {
    const file = JSON.parse(readFileSync(brainFile(workFolder, organisationId), "utf8")) as Partial<BrainAfterMove> | null;
    return file?.mode === "final" && file.organisationId === organisationId && file.exportChecksum === checksum;
  } catch {
    return false;
  }
}

/** Who of a database is held, and who is neither held nor complete. An organisation nobody named counts as well. */
async function stateOf(
  at: (organisationId: string) => Promise<SqlExecutor>,
  { organisations }: MigrationDatabase,
  lock: boolean,
): Promise<{ held: string[]; waiting: string[]; checksums: Map<string, string> }> {
  const checksums = new Map<string, string>();
  const known = new Map<string, "held" | "complete" | "waiting">(organisations.map((one) => [one, "waiting"]));
  // In one order, so that two calls at once wait for each other.
  for (const organisationId of [...organisations].sort()) {
    const rows = await (await at(organisationId)).query<{ org: string; completed: boolean; held: boolean; sum: string }>(
      `SELECT organisation_id::text AS org, completed_at IS NOT NULL AS completed, report -> 'held' IS NOT NULL AS held, export_checksum AS sum
         FROM access_migration ORDER BY organisation_id${lock ? " FOR UPDATE" : ""}`,
      [],
    );
    for (const row of rows) checksums.set(row.org, row.sum);
    for (const row of rows) known.set(row.org, row.completed ? "complete" : row.held && organisations.includes(row.org) ? "held" : "waiting");
  }
  const all = (state: string) => [...known].filter(([, one]) => one === state).map(([org]) => org).sort();
  return { held: all("held"), waiting: all("waiting"), checksums };
}

/**
 * The commands of the kit. A product has a script of three lines beside its tests:
 *
 *   import { runAccessKit } from "../access-kit";
 *   process.exitCode = await runAccessKit(process.argv.slice(2), config);
 *
 * 0 = done, 1 = something stands in the way (the old code goes on), 2 = wrong usage.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { compareRoutes, forProduct, loadAccepted, type AcceptedDifference, type CompareResult, type Difference } from "./compare";
import { importSlots, momentOf } from "./import-slots";
import {
  MigrationError,
  brainProblem,
  compareNow,
  completeHeld,
  exportFile,
  migrate,
  namedDatabases,
  readExport,
  reportFile,
  restoreOwners,
  type MigrationConfig,
  type MigrationRun,
} from "./migrate";
import { nothingToMove, nothingToMoveFile, nothingToMoveProblem, type NothingToMoveOptions } from "./nothing-to-move";
import { recordAnswers, type Recorded, type RecordWorld } from "./record";
import type { Manifest } from "./rule";
import { measure, seed, seedProblem, type SeedOptions } from "./seed";

export interface AccessKitConfig extends MigrationConfig, NothingToMoveOptions {
  manifest: Manifest;
  /** Needed by `record`. */
  record?: RecordWorld;
  /** Needed by `seed`. */
  seed?: SeedOptions;
}

export const USAGE = `access-kit <command> --org <organisation id>

  record --as before|after      what every reading route says to everybody, as a file
  migrate [--dry-run]           rehearsal; the old code goes on working
          [--keep-export]       with the export file of the last run
          --final               minutes before the switch; closes the writes
          --final --hold        the same, but nothing is completed yet
  complete                      without --org: completes every held organisation, all or none
  import-slots <file> --switched <moment with its zone>
                                slots of a product that moved later; says what it would do
          [--apply]             writes it
  nothing-to-move               is there no row of the old way at all? Then one release is enough
          --all                 instead of --org: every organisation of config.databases
  compare                       today's rule against the new one, and before against after
  restore-owners                takes the final run back and opens the writes
  seed [--measure]              the data of the load test, only in a database with _h1 in its name`;

const FLAGS: Record<string, readonly string[]> = {
  record: ["--as"],
  migrate: ["--dry-run", "--final", "--hold", "--keep-export"],
  complete: [],
  "import-slots": ["--switched", "--apply"],
  "nothing-to-move": ["--all"],
  compare: [],
  "restore-owners": [],
  seed: ["--measure"],
};
const WITH_VALUE = ["--org", "--as", "--switched"];

export type Say = (line: string) => void;

export async function runAccessKit(
  argv: readonly string[],
  config: AccessKitConfig,
  say: Say = (line) => console.log(line),
): Promise<number> {
  const [command, ...rest] = argv;
  // The one command that takes a file, and takes it first.
  const file = command === "import-slots" && rest[0]?.startsWith("--") === false ? rest.shift() : undefined;
  const allowed = command === undefined ? undefined : FLAGS[command];
  const values = new Map<string, string>();
  for (let at = 0; at < rest.length; at += 1) {
    const name = rest[at] as string;
    if (allowed === undefined || (name === "--org" ? command === "complete" : !allowed.includes(name)) || values.has(name)) return usage(say);
    if (WITH_VALUE.includes(name)) at += 1;
    values.set(name, WITH_VALUE.includes(name) ? (rest[at] ?? "") : "yes");
  }
  const org = (values.get("--org") ?? "").toLowerCase();
  const all = values.has("--all");
  if (allowed === undefined || (all && values.has("--org"))) return usage(say);
  if (command !== "complete" && !all && !/^[0-9a-f-]{36}$/.test(org)) return usage(say);
  if (values.has("--final") && (values.has("--dry-run") || values.has("--keep-export"))) return usage(say);
  const switched = momentOf(values.get("--switched"));
  if (command === "import-slots" && (file === undefined || switched === null)) return usage(say);
  if (values.has("--hold") && !values.has("--final")) return usage(say);

  try {
    switch (command) {
      case "record":
        return await record(config, org, values.get("--as"), say);
      case "migrate": {
        const problem = brainProblem(config);
        if (problem !== null) {
          say(problem);
          return 2;
        }
        const mode = values.has("--final") ? "final" : values.has("--dry-run") ? "dry-run" : "rehearsal";
        const run = await migrate(config, org, mode, { keepExport: values.has("--keep-export"), hold: values.has("--hold") });
        return tell(run, config, org, say);
      }
      case "complete":
        return await complete(config, say);
      case "import-slots":
        return await takeSlots(config, org, file as string, switched as Date, values.has("--apply"), say);
      case "nothing-to-move":
        return await proveNothing(config, all ? "all" : org, say);
      case "compare":
        return await compare(config, org, say);
      case "restore-owners": {
        const { restored, changedSince } = await restoreOwners(config, org);
        say(`${restored} owners have their old value again. Writes are open, the old code goes on.`);
        for (const { type, id } of changedSince) say(`  changed since, left alone: ${type} ${id}`);
        return changedSince.length === 0 ? 0 : 1;
      }
      default:
        return await fillForLoad(config, org, values.has("--measure"), say);
    }
  } catch (error) {
    // An ALREADY_COMPLETE is refused before anything is closed. Everything else may have closed them.
    if (values.has("--final") && !(error instanceof MigrationError && error.code === "ALREADY_COMPLETE")) {
      say("The final run broke off. The writes are closed. Run it again, or run restore-owners to go back.");
    }
    if (command === "complete" && !(error instanceof MigrationError)) {
      say("It broke off. Run complete again before anything else: some databases may be complete already.");
    }
    if (!(error instanceof MigrationError)) throw error;
    say(`${error.code}: ${error.message}`);
    return 1;
  }
}

function usage(say: Say): number {
  say(USAGE);
  return 2;
}

async function complete(config: AccessKitConfig, say: Say): Promise<number> {
  if (config.databases === undefined) {
    say("This product has not said which organisations its databases hold (config.databases).");
    return 2;
  }
  const { ok, completed, waiting } = await completeHeld(config);
  for (const org of completed) say(`  complete: ${org}`);
  for (const org of waiting) say(`  not held: ${org}`);
  say(
    ok
      ? `Completed ${completed.length} organisations. Switch the code now and keep the writes closed. Run record --as after and compare, then open the writes.`
      : `STOPPED. ${waiting.length} organisations have no final run that passed. Hold them as well, or run restore-owners for all.`,
  );
  return ok ? 0 : 1;
}

async function proveNothing(config: AccessKitConfig, of: string, say: Say): Promise<number> {
  const problem = nothingToMoveProblem(config);
  if (problem !== null || (of === "all" && config.databases === undefined)) {
    say(problem ?? "This product has not said which organisations its databases hold (config.databases).");
    return 2;
  }
  // An organisation that is not there has no rows either.
  if (of !== "all" && config.databases !== undefined && !(await namedDatabases(config)).some(({ organisations }) => organisations.includes(of))) {
    say("config.databases does not name this organisation. Nothing was counted.");
    return 2;
  }
  const { ok, organisations, unnamed } = await nothingToMove(config, of);
  const others = unnamed.map(({ table, rows }) => `${table} ${rows}`).join(", ");
  const full: string[] = [];
  for (const { organisationId, tables } of organisations) {
    const rows = tables.filter((one) => one.rows > 0);
    if (rows.length > 0) full.push(of === "all" ? organisationId : rows.map(({ table }) => table).join(", "));
    if (of === "all") {
      say(`  ${organisationId}: ${rows.length === 0 ? `0 in ${tables.length} tables` : rows.map((one) => `${one.table} ${one.rows}`).join(", ")}`);
      continue;
    }
    for (const one of tables) {
      say(`  ${one.table}: ${one.rows}${one.withoutOrganisation === 0 ? "" : ` (and ${one.withoutOrganisation} without an organisation, which nobody moves)`}`);
    }
  }
  if (config.noTables !== undefined) say(`  no type: ${config.noTables}`);
  if (of !== "all" && full.length === 0 && unnamed.length > 0) {
    say(
      `This proves nothing: the organisation has no row, but others have (${others}). A mistyped id looks the same. Name the organisations in config.databases and run it again.`,
    );
    return 2;
  }
  if (of === "all" && unnamed.length > 0) full.push(`organisations nobody named (${others})`);
  say(
    ok
      ? `Nothing to move, see ${nothingToMoveFile(config.workFolder, of)}. When the writes are closed run it again: only that count is the proof.`
      : `STOP. There are rows of the old way: ${full.join("; ")}. Two releases are needed.`,
  );
  return ok ? 0 : 1;
}

async function takeSlots(config: AccessKitConfig, org: string, file: string, switched: Date, apply: boolean, say: Say): Promise<number> {
  const { product, slots, present, taken, clearing } = await importSlots(config, org, { file, switched, apply });
  say(`from ${product}: ${slots.length} slots ${apply ? "written" : "would be written"}.`);
  const left = (many: typeof slots, why: string): void => {
    if (many.length === 0) return;
    say(`  ${many.length} ${why}, left alone.`);
    for (const { type, id, usedBy, slot } of many.slice(0, 50)) say(`    ${type} ${id}: ${slot} (${usedBy})`);
  };
  left(present, "have a row already");
  left(taken, "are filled with another thing already");
  left(clearing, "are on the clearing list, nobody owns or manages them");
  if (!apply) say("Nothing is written yet. Run it again with --apply.");
  return 0;
}

const recordFile = (folder: string, org: string, as: string) => join(folder, `access-record.${as}.${org}.json`);

async function record(config: AccessKitConfig, org: string, as: string | undefined, say: Say): Promise<number> {
  if (as !== "before" && as !== "after") return usage(say);
  if (config.record === undefined) {
    say("This product has not said how its routes are called (config.record).");
    return 2;
  }
  const taken = await recordAnswers({
    product: config.registry.productKey,
    organisationId: org,
    manifest: config.manifest,
    world: config.record,
  });
  mkdirSync(config.workFolder, { recursive: true });
  const file = recordFile(config.workFolder, org, as);
  writeFileSync(file, `${JSON.stringify(taken, null, 2)}\n`);
  say(`${taken.calls.length} answers written to ${file}.`);
  for (const role of taken.missing) say(`  nobody for the role "${role}"`);
  return 0;
}

function tell({ report, ok, ownChoice }: MigrationRun, config: AccessKitConfig, org: string, say: Say): number {
  say(`${report.mode}: ${report.written} things written, ${report.ownersBefore} old owners kept.`);
  for (const [type, cases] of Object.entries(report.cases)) {
    for (const [name, count] of Object.entries(cases)) say(`  ${type}: ${name}: ${count}`);
  }
  for (const [word, ids] of Object.entries(report.unusual)) say(`  unusual, ${word}: ${ids.length}`);
  for (const [type, count] of Object.entries(report.brain ?? {})) say(`  The Brain, ${type}: ${count} get another place`);
  const { comparison } = report;
  if (comparison !== null) {
    say(`compared ${comparison.compared} answers, ${comparison.differences} differ.`);
    for (const [entry, count] of Object.entries(comparison.byAccepted)) say(`  ${entry === "unexplained" ? "NOT ACCEPTED" : `accepted by Nr. ${entry}`}: ${count}`);
    for (const one of comparison.unexplained.slice(0, 50)) say(`  ${one.type} ${one.id}: ${one.who} ${one.before} -> ${one.after}${why(one)}`);
    for (const one of comparison.consents.slice(0, 50)) say(`  ${one.type} ${one.id}: ${one.problem} (${one.usedBy})`);
  }
  openBlock(ownChoice, say);
  say(`report: ${reportFile(config.workFolder, org)}`);
  if (report.mode === "final") {
    say(
      ok && report.held === true
        ? "Held. Nothing is completed, the writes stay closed. When every organisation is held run complete; restore-owners still goes back."
        : ok
          ? "Completed. Switch the code now and keep the writes closed. Run record --as after and compare, then open the writes."
          : "STOPPED. Nothing is completed. Run restore-owners: it brings the old owners back and opens the writes.",
    );
  } else if (!ok) {
    say("There are differences nobody has accepted. Sort them out before the final run.");
  }
  return ok ? 0 : 1;
}

/** The cause the tool found, so that the lead can decide about a group instead of single things. */
const why = ({ cause }: Pick<Difference, "cause">): string => (cause === undefined ? "" : ` (${cause})`);

/** Every entry that is the builders' own choice, for the open block of the lead. */
function openBlock(entries: readonly AcceptedDifference[], say: Say): void {
  if (entries.length === 0) return;
  say("Own choice of the build, not decided by anybody:");
  for (const one of entries) say(`  Nr. ${one.id}: ${one.who}: ${one.before} -> ${one.after}`);
}

async function compare(config: AccessKitConfig, org: string, say: Say): Promise<number> {
  const accepted = loadAccepted(config.kitFolder);
  const { exported } = readExport(config, org);
  const { compared, consents } = await config.transaction(org)((tx) => compareNow(config, tx, exported, accepted));
  let ok = told("rule against rule", compared, say) && consents.length === 0;
  for (const one of consents) say(`  ${one.type} ${one.id}: ${one.problem} (${one.usedBy})`);

  const [before, after] = ["before", "after"].map((as) => recordFile(config.workFolder, org, as)) as [string, string];
  if (existsSync(before) && existsSync(after)) {
    const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Recorded;
    ok = told("route against route", compareRoutes(read(before), read(after), accepted), say) && ok;
  } else {
    say("route against route: not compared, record both sides first.");
  }
  openBlock(forProduct(accepted, config.registry.productKey).filter((one) => one.status === "own_choice"), say);
  say(ok ? "Every difference is accepted." : `STOP. The accepted list does not cover this. Export: ${exportFile(config.workFolder, org)}`);
  return ok ? 0 : 1;
}

function told(name: string, result: CompareResult, say: Say): boolean {
  say(`${name}: ${result.compared} compared, ${result.differences.length} differ, ${result.unexplained.length} not accepted.`);
  for (const one of result.unexplained.slice(0, 50)) {
    say(`  ${[one.fn, one.type, one.id].filter(Boolean).join(" ")}: ${one.who} ${one.before} -> ${one.after}${why(one)}`);
  }
  return result.unexplained.length === 0;
}

async function fillForLoad(config: AccessKitConfig, org: string, measured: boolean, say: Say): Promise<number> {
  if (config.seed === undefined) {
    say("This product has not said what to fill for the load test (config.seed).");
    return 2;
  }
  const problem = seedProblem(config.registry, config.seed);
  if (problem !== null) {
    say(problem);
    return 2;
  }
  const run = config.transaction(org);
  const filled = await seed(run, config.rule, config.registry, org, config.seed);
  say(`${filled.things} things and ${filled.contained} contained things in ${filled.database}.`);
  if (!measured) return 0;
  for (const line of await measure(run, config.rule, config.registry, org, config.seed)) {
    say(`${line.name}: mean ${line.mean.toFixed(1)} ms, p95 ${line.p95.toFixed(1)} ms, errors ${line.errors}${line.plan === undefined ? "" : `, ${line.plan}`}`);
  }
  return 0;
}

/**
 * The measurements of contract 22.3, on a migrated Postgres whose name contains
 * `_h1` and which nothing else uses:
 *
 *   DATABASE_URL=... npx tsx --tsconfig scripts/tsconfig.json tests/perf/run.ts [lists|crowd|dialog|outbox|migration ...]
 *
 * It fills the database on the first run (100,000 notes, 100,000 sections) and
 * keeps it. Without a name every part runs. The numbers of the last full run and
 * what follows from them: docs/ACCESS-PERFORMANCE.md. Exit 1 = a budget missed,
 * or an error; a miss of the extreme person or the extreme thing is printed
 * and does not count.
 */
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import * as rule from "@/lib/platform-client/core/access-list";

import { seed } from "../access-kit";
import {
  assertPerfDatabase,
  database,
  transactionsOf,
  type Line,
} from "./bench";
import { measureDialog } from "./measure-dialog";
import { measureCrowd, measureLists } from "./measure-lists";
import { measureMigration } from "./measure-migration";
import { measureOutbox } from "./measure-outbox";
import { PERF_ORG } from "./people";

const PARTS = ["lists", "crowd", "dialog", "outbox", "migration"] as const;
const THINGS = 100_000;

async function main(): Promise<number> {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter(
    (name) => !(PARTS as readonly string[]).includes(name),
  );
  if (unknown.length > 0)
    throw new Error(
      `Unknown part: ${unknown.join(", ")}. Known: ${PARTS.join(", ")}`,
    );
  const parts = new Set(wanted.length === 0 ? PARTS : wanted);
  const pool = database();
  const run = transactionsOf(pool);
  try {
    const name = await assertPerfDatabase(pool);
    await pool.query(
      `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'perf', 'Perf', now()) ON CONFLICT (id) DO NOTHING`,
      [PERF_ORG],
    );
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM note_sections WHERE "organisationId" = $1`,
      [PERF_ORG],
    );
    if (rows[0]!.n < THINGS) {
      const start = performance.now();
      await seed(run, rule, accessRegistry, PERF_ORG, {
        type: "note",
        contained: "note_section",
        things: THINGS,
        row: (type, n) => ({
          title: `Item ${n}`,
          body: "Text of the load test. ".repeat(20),
          updatedAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
          ...(type === "note" ? { visibility: "PRIVATE" } : {}),
        }),
      });
      console.log(
        `filled ${name} in ${Math.round((performance.now() - start) / 1000)} s`,
      );
    }
    await pool.query("VACUUM ANALYZE notes");
    await pool.query("VACUUM ANALYZE note_sections");
    await pool.query("VACUUM ANALYZE access_entries");

    const lines: Line[] = [];
    if (parts.has("lists")) lines.push(...(await measureLists(run)));
    if (parts.has("crowd")) lines.push(...(await measureCrowd()));
    if (parts.has("dialog")) lines.push(...(await measureDialog(run, pool)));
    if (parts.has("outbox")) lines.push(...(await measureOutbox(run, pool)));
    if (parts.has("migration")) lines.push(...(await measureMigration(pool)));
    return print(lines);
  } finally {
    await pool.end();
    await db.$disconnect();
  }
}

/** Only what the Lab really does is held to its budget; the other ways are there to choose from. */
const COMPARED = /: (plain filter|listPlan, cap \d+|shortened keys)$/;

function print(lines: readonly Line[]): number {
  const ms = (value: number) =>
    value < 1 ? value.toFixed(4) : value.toFixed(1);
  let missed = 0;
  let extreme = 0;
  console.log(
    "| Measurement | mean ms | p95 ms | budget ms | errors | |\n|---|---|---|---|---|---|",
  );
  for (const { what, mean, p95, budget, errors, note } of lines) {
    const over = budget !== undefined && p95 > budget;
    const counts = over && !COMPARED.test(what);
    if (errors > 0 || (counts && !what.includes("extreme"))) missed += 1;
    else if (counts) extreme += 1;
    console.log(
      `| ${what}${over ? " **over**" : ""} | ${ms(mean)} | ${ms(p95)} | ${budget ?? ""} | ${errors} | ${note ?? ""} |`,
    );
  }
  console.log(
    `${missed} budgets missed, and ${extreme} more by the extreme person or thing.`,
  );
  return missed === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(
      `perf: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  },
);

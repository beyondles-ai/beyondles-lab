import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";

import { migrate, type PlatformExport } from "../access-kit";
import { accessKitConfig } from "../access-migration/config";
import type { Line } from "./bench";

/**
 * The move of 100,000 things: 50,000 notes in all containers and a section in
 * each, first the rehearsal, then the final run. Both compare the old rule with
 * the new one for every person of the company, and that is counted as well.
 */
const ORG = "5eed0000-0000-4000-8000-000000000454";
const id = (head: string, n: number) =>
  `5eed${head}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PEOPLE = 50;
const TEAMS = 10;

export async function measureMigration(
  pool: Pool,
  notes = 50_000,
): Promise<Line[]> {
  const drop = async () => {
    for (const table of [
      "access_entries",
      "access_events",
      "access_consents",
      "access_blocked",
      "access_migration",
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
        ORG,
      ]);
    }
    await pool.query("DELETE FROM organisations WHERE id = $1", [ORG]);
  };
  await drop();
  await pool.query(
    `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'perf-move', 'Move', now())`,
    [ORG],
  );
  // A third private, a third of a team, a third of the whole company; every hundredth belongs to nobody.
  await pool.query(
    `INSERT INTO notes (id, "organisationId", title, "ownerUserId", visibility, "collectionId", "updatedAt")
     SELECT '5eed0010-0000-4000-8000-' || lpad(n::text, 12, '0'), $1, 'Old ' || n,
            CASE WHEN n % 100 = 0 THEN NULL ELSE '5eed0011-0000-4000-8000-' || lpad((n % $3)::text, 12, '0') END,
            (CASE n % 3 WHEN 0 THEN 'PRIVATE' WHEN 1 THEN 'COLLECTION' ELSE 'ORGANISATION' END)::"Visibility",
            CASE WHEN n % 3 = 1 THEN '5eed0012-0000-4000-8000-' || lpad((n % $4)::text, 12, '0') END, now()
       FROM generate_series(1, $2::int) AS n`,
    [ORG, notes, PEOPLE, TEAMS],
  );
  await pool.query(
    `INSERT INTO note_sections (id, "organisationId", "noteId", title, "updatedAt")
     SELECT '5eed0013-0000-4000-8000-' || lpad(n::text, 12, '0'), $1, '5eed0010-0000-4000-8000-' || lpad(n::text, 12, '0'), 'Part', now()
       FROM generate_series(1, $2::int) AS n`,
    [ORG, notes],
  );
  await pool.query("ANALYZE notes");
  await pool.query("ANALYZE note_sections");

  const exported: PlatformExport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    organisationId: ORG,
    product: "examplelab",
    settings: {
      membersMayShareOrg: true,
      membersMayCreateCollections: true,
      governed: true,
      accessMode: "assigned",
      personalAllowed: true,
    },
    grants: [],
    shares: [],
    teams: Array.from({ length: TEAMS }, (_, t) => ({
      id: id("0012", t),
      archived: false,
      members: Array.from({ length: PEOPLE }, (_, n) => n)
        .filter((n) => n % TEAMS === t)
        .map((n) => ({
          userId: id("0011", n),
          role: n === t ? ("manager" as const) : ("member" as const),
        })),
    })),
    members: Array.from({ length: PEOPLE }, (_, n) => ({
      userId: id("0011", n),
      active: true,
      orgRole: "member",
      productRole: "user" as const,
    })),
  };
  const folder = mkdtempSync(path.join(tmpdir(), "access-perf-"));
  const lines: Line[] = [];
  try {
    const config = {
      ...accessKitConfig({ ACCESS_KIT_FOLDER: folder }, pool),
      fetchExport: async () => exported,
      // The ten seconds every process gets to see the closed writes are waiting, not work.
      maintenance: {
        close: async () => undefined,
        open: async () => undefined,
      },
    };
    for (const mode of ["rehearsal", "final"] as const) {
      const start = performance.now();
      const { ok, report } = await migrate(config, ORG, mode);
      const took = performance.now() - start;
      lines.push({
        what: `migration of ${(notes * 2).toLocaleString("en")} things, ${mode}`,
        mean: took,
        p95: took,
        errors: ok ? 0 : 1,
        budget: 900_000,
        note: `${report.written} written, ${report.comparison?.compared} answers compared for ${PEOPLE} people, ${report.comparison?.unexplained.length} not accepted`,
      });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
    await drop();
  }
  return lines;
}

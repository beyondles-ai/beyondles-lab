import path from "node:path";

import { Pool } from "pg";

import { accessRegistry } from "@/lib/access/registry";
import { ADMIN_LIKE_GROUPS, labPrincipals } from "@/lib/access/lab-principals";
import { closeWrites, openWrites } from "@/lib/access/maintenance";
import { LAB_KEY } from "@/lib/lab";
import * as rule from "@/lib/platform-client/core/access-list";
import { readDoorConfig } from "@/lib/platform/door";
import { FUNCTIONS } from "@/server/functions.manifest";

import type { PlatformExport } from "../access-kit";
import type { MoveConfig } from "../support/brain-after-move";
import { MADE_TODAY, MIGRATION_MAP } from "./migration-map";
import { readAskers, recordWorld } from "./record-world";

/**
 * The access kit bound to this Lab: its database, its platform door, its map.
 * Read from the environment like the Lab itself (DATABASE_URL, PLATFORM_API_URL,
 * PLATFORM_API_KEY), and beside that:
 *
 *   ACCESS_KIT_FOLDER   where export, records and report go. Required, outside the repository.
 *   ACCESS_KIT_LAB_URL  `record` only: the address of the running Lab.
 *   ACCESS_KIT_ASKERS   `record` only: the file with the keys (record-world.ts).
 */
type Env = Record<string, string | undefined>;

const REPOSITORY = path.resolve(__dirname, "..", "..");

/** The folder holds the ids of people: never a place that git could pick up. */
export function workFolder(env: Env): string {
  const named = env.ACCESS_KIT_FOLDER?.trim();
  if (!named)
    throw new Error(
      "ACCESS_KIT_FOLDER is not set. Name a folder outside the repository.",
    );
  const folder = path.resolve(named);
  const from = path.relative(REPOSITORY, folder);
  if (from === "" || (!from.startsWith("..") && !path.isAbsolute(from))) {
    throw new Error(
      "ACCESS_KIT_FOLDER lies in the repository. It holds the ids of people: name a folder outside it.",
    );
  }
  return folder;
}

/** `GET /api/access/orgs/:org/export-for-migration`, with this Lab's own service key. */
export async function fetchExport(
  organisationId: string,
  ask: typeof fetch = fetch,
): Promise<PlatformExport> {
  const door = readDoorConfig();
  if (door === null)
    throw new Error(
      "PLATFORM_API_URL and PLATFORM_API_KEY are needed for the export of the platform.",
    );
  const answer = await ask(
    `${door.baseUrl.replace(/\/+$/, "")}/api/access/orgs/${organisationId}/export-for-migration`,
    {
      headers: { "X-API-Key": door.apiKey },
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    },
  );
  const body = (await answer.json().catch(() => null)) as {
    success?: boolean;
    data?: PlatformExport;
  } | null;
  if (!answer.ok || body?.success !== true || body.data === undefined) {
    throw new Error(
      `The platform gave no export (${answer.status}). Nothing was changed.`,
    );
  }
  return body.data;
}

/** Without the 15 seconds of the Lab's own transactions: a rehearsal is one transaction over everything. */
export function transactions(pool: Pool): rule.RunInTransaction {
  return async (work) => {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const result = await work(rule.fromPg(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch((failed: Error) => {
        broken = failed;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  };
}

/** Every one the new code will serve, also one without a single thing. */
async function organisations(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT DISTINCT lower(id) AS id FROM organisations ORDER BY 1`,
  );
  return rows.map(({ id }) => id);
}

export function accessKitConfig(env: Env, pool: Pool): MoveConfig {
  const transaction = () => transactions(pool);
  const [labUrl, askers] = [
    env.ACCESS_KIT_LAB_URL?.trim(),
    env.ACCESS_KIT_ASKERS?.trim(),
  ];
  return {
    rule,
    registry: accessRegistry,
    manifest: FUNCTIONS,
    map: MIGRATION_MAP,
    madeToday: MADE_TODAY,
    transaction,
    fetchExport: (organisationId) => fetchExport(organisationId),
    // For `complete`: all organisations of a Lab lie in the same tables and switch at once.
    databases: async () => [
      {
        organisations: await organisations(pool),
        transaction: (work) =>
          transactions(pool)((sql) => work(async () => sql)),
      },
    ],
    maintenance: {
      close: (organisationId) => closeWrites(organisationId),
      open: openWrites,
    },
    workFolder: workFolder(env),
    kitFolder: path.join(REPOSITORY, "tests", "access-kit"),
    labPrincipals,
    adminLikeGroups: ADMIN_LIKE_GROUPS,
    companyKeyIds: async (sql, organisationId) =>
      (
        await sql.query<{ id: string }>(
          `SELECT id FROM api_keys WHERE "organisationId" = $1 AND kind = 'WORKER' AND "revokedAt" IS NULL ORDER BY id`,
          [organisationId],
        )
      ).map(({ id }) => id),
    ...(labUrl && askers
      ? {
          record: recordWorld({
            labUrl,
            askers: readAskers(askers),
            transaction,
          }),
        }
      : {}),
    seed: {
      type: "note",
      contained: "note_section",
      row: (type, n) => ({
        title: `${LAB_KEY} ${type} ${n}`,
        body: "Text of the load test. ".repeat(20),
        updatedAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(),
        ...(type === "note" ? { visibility: "PRIVATE" } : {}),
      }),
      pool: transaction(),
    },
  };
}

import "server-only";

import { db } from "@/lib/db";
import { ServiceError } from "@/lib/service-errors";

/**
 * Closed writes while an organisation moves to the access lists (Dev #453).
 *
 * The final run of the migration computes every list from the data of that
 * moment. A write in between would be lost or would open something, so for
 * these minutes every write of the organisation answers 503 `maintenance`.
 * Reading goes on.
 *
 * The flag is `access_migration.report.finalRun`. A rehearsal never sets it.
 * It stays after a run that passed: the operator switches the code, compares
 * the answers of the new one with those of before and opens the writes then
 * (`npm run access:kit -- open-writes --org <id>`, docs/ACCESS-LISTS.md);
 * `restore-owners` opens them after a run that did not.
 *
 * EVERY service function that writes calls `assertWritesOpen` first, before
 * it looks at the thing: the answer then says nothing about the thing.
 * Two writes on the way in do not, see `PAUSE_EXCEPTIONS`.
 */

/**
 * What every request may write before anybody knows whether its writes are open,
 * and why that does no harm. Exactly these two, the same in every Lab:
 * `tests/unit/pause-exceptions.test.ts` holds the list and the code to it. A
 * third one is no line here: it asks.
 */
export const PAUSE_EXCEPTIONS: readonly {
  file: string;
  functions: readonly string[];
  /** The Prisma model and the only fields that are written. */
  model: string;
  fields: readonly string[];
  reason: string;
}[] = [
  {
    file: "src/lib/rbac.ts",
    functions: ["ensureOrganisation", "ensureOrganisationById"],
    model: "organisation",
    fields: ["id", "slug", "name"],
    reason:
      "The mirror row of the organisation. It belongs to the Suite and is written again from there at the next sign-in; the move reads its id alone.",
  },
  {
    file: "src/lib/api-auth.ts",
    functions: ["rememberUse"],
    model: "apiKey",
    fields: ["lastUsedAt"],
    reason:
      "When a key was used last. A key that only reads works on in the pause; the move neither compares nor changes the date, and a restore only makes it older.",
  },
];

/** How long a process may go on with what it read. */
const CACHE_MS = 5_000;
/** How long `closeWrites` waits: longer than any process trusts its cache, plus the write it is in. */
const SETTLE_MS = 10_000;
const CACHE_MAX = 5_000;

const cache = new Map<string, { closed: boolean; readAt: number }>();

function saysFinalRun(report: unknown): boolean {
  if (typeof report !== "object" || report === null) return false;
  const run = (report as { finalRun?: unknown }).finalRun;
  return typeof run === "object" && run !== null;
}

/** Are the writes of this organisation closed right now? Throws when the database does not answer. */
export async function writesClosed(
  organisationId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const id = organisationId.toLowerCase();
  const known = cache.get(id);
  if (known && now - known.readAt < CACHE_MS) return known.closed;
  const row = await db.accessMigration.findUnique({
    where: { organisationId: id },
    select: { report: true },
  });
  const closed = saysFinalRun(row?.report);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(id, { closed, readAt: now });
  return closed;
}

/** The guard in front of every write. */
export async function assertWritesOpen(
  organisationId: string,
  now: number = Date.now(),
): Promise<void> {
  if (await writesClosed(organisationId, now)) {
    throw new ServiceError(
      "maintenance",
      "Changes are paused for a few minutes while your organisation's sharing settings are being moved. Reading still works.",
      undefined,
      "Try again in a few minutes.",
    );
  }
}

/** For the migration script (`maintenance.close` of the access kit). Resolves once every process has seen it. */
export async function closeWrites(
  organisationId: string,
  options: { wait?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const id = organisationId.toLowerCase();
  const wait =
    options.wait ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // A final run without a rehearsal has no row yet; the run writes its own checksum over the empty one.
  await db.$executeRaw`
    INSERT INTO access_migration (organisation_id, export_checksum, report)
    VALUES (${id}, '', jsonb_build_object('finalRun', jsonb_build_object('startedAt', now())))
    ON CONFLICT (organisation_id) DO UPDATE
      SET report = access_migration.report || jsonb_build_object('finalRun', jsonb_build_object('startedAt', now()))`;
  cache.delete(id);
  await wait(SETTLE_MS);
}

/** For the migration script: `restore-owners`, and `open-writes` as the last step of a move. */
export async function openWrites(organisationId: string): Promise<void> {
  const id = organisationId.toLowerCase();
  await db.$executeRaw`UPDATE access_migration SET report = report - 'finalRun' WHERE organisation_id = ${id}`;
  cache.delete(id);
}

/** Tests only: forget what was read. */
export function forgetMaintenance(): void {
  cache.clear();
}

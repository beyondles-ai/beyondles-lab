import { checkDeletion, parseDryRun, parseMaxShare } from "@/server/jobs/deletion-guard";
import type { JobOutcome } from "@/server/jobs/run-job";
import {
  periodDays,
  RETENTION_BY_ROW_DATE,
  RETENTION_REGISTRY,
  type RetentionEntry,
  type RowDateRetentionEntry,
} from "@/server/retention/registry";

/**
 * The nightly retention job. For every registry entry:
 *   1. count the live rows (not yet redacted) and, of those, the rows past
 *      their period,
 *   2. ask the deletion guard (empty table is fine here; more than
 *      `RETENTION_MAX_SHARE` of the live rows in one night is NOT — then the
 *      job stops as `incomplete` and alerts, and a human decides). Rows
 *      redacted on earlier nights never count: they pile up, and against the
 *      whole table the share would shrink every night until a wrong period
 *      could redact every live row and still pass,
 *   3. in a dry run (the default!) only count, otherwise redact.
 * Rows with their own retention date (`RETENTION_BY_ROW_DATE`) go through the
 * same steps with the cutoff "now" on their `dateColumn`. Lifecycle-bound rows
 * (`LIFECYCLE_BOUND`) are not touched here: the person or tenant deletion
 * erases them.
 *
 * Settings: `RETENTION_DRY_RUN` (anything but an explicit false/0/no is a
 * dry run), `RETENTION_MAX_SHARE` (default 0.1), one `RETENTION_*_DAYS` per
 * entry. A first run over years of old data WILL hit the share guard: run it
 * once with a higher `RETENTION_MAX_SHARE` on purpose, written down in the
 * handover, then go back to the default.
 */

export interface RetentionStore {
  /** Rows not yet redacted. Already redacted rows are NOT counted. */
  countLive(table: string): Promise<number>;
  /** Rows not yet redacted and created before the cutoff. */
  /**
   * Rows not yet redacted and created before the cutoff; with `dateColumn`
   * (a row-date entry): rows whose own date in that column is before the cutoff.
   */
  countExpired(table: string, cutoff: Date, dateColumn?: string): Promise<number>;
  /** Redacts the expired rows in ONE statement and returns how many it changed. */
  redactExpired(entry: RetentionTarget, cutoff: Date, at: Date): Promise<number>;
}

/** What the store needs to redact: an age entry, or a row-date entry (`dateColumn`). */
export type RetentionTarget = RetentionEntry | RowDateRetentionEntry;

export async function runRetention(
  store: RetentionStore,
  env: Record<string, string | undefined>,
  now: Date,
  registry: readonly RetentionEntry[] = RETENTION_REGISTRY,
  byRowDate: readonly RowDateRetentionEntry[] = RETENTION_BY_ROW_DATE,
): Promise<JobOutcome> {
  const dryRun = parseDryRun(env.RETENTION_DRY_RUN);
  const maxShare = parseMaxShare(env.RETENTION_MAX_SHARE);
  const counts: Record<string, number> = { dry_run: dryRun ? 1 : 0 };

  const targets: { entry: RetentionTarget; cutoff: Date; dateColumn?: string }[] = [
    ...registry.map((entry) => ({ entry, cutoff: new Date(now.getTime() - periodDays(entry, env) * 86_400_000) })),
    ...byRowDate.map((entry) => ({ entry, cutoff: now, dateColumn: entry.dateColumn })),
  ];
  for (const { entry, cutoff, dateColumn } of targets) {
    const live = await store.countLive(entry.table);
    const expired = dateColumn
      ? await store.countExpired(entry.table, cutoff, dateColumn)
      : await store.countExpired(entry.table, cutoff);
    counts[`${entry.table}_live`] = live;
    counts[`${entry.table}_expired`] = expired;

    const verdict = checkDeletion({ toDelete: expired, total: live, maxShare, allowEmpty: true });
    if (!verdict.ok) return { counts, complete: false, reason: `${entry.table}_${verdict.reason}` };
    if (dryRun || expired === 0) continue;

    counts[`${entry.table}_redacted`] = await store.redactExpired(entry, cutoff, now);
  }
  return { counts };
}

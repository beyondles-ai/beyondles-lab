import "server-only";

import { accessLoop } from "@/lib/access/loop";
import { db } from "@/lib/db";

/**
 * What `GET /api/platform/access/health` says beside the outbox itself
 * (contract 13.7). It lives in `job_runs`, because the loop runs in the web
 * process, the nightly jobs in one of their own, and there can be several.
 */
export const OUTBOX_RUN = "access-outbox";
export const RECONCILE_RUN = "access-reconcile";
/** Its `lastStatus` is the number of things whose keys were wrong in the last run. */
const KEYS_DRIFT = "access-keys-drift";

/** After a run of the loop, at most once a minute (the package counts). */
export async function recordOutboxRun(state: {
  ok: boolean;
  at: Date;
}): Promise<void> {
  const run = {
    lastRunAt: state.at,
    lastStatus: state.ok ? "complete" : "incomplete",
    ...(state.ok ? { lastSuccessAt: state.at } : {}),
  };
  await db.jobRun.upsert({
    where: { name: OUTBOX_RUN },
    create: { name: OUTBOX_RUN, ...run },
    update: run,
  });
}

export async function recordKeysDrift(count: number, at: Date): Promise<void> {
  const run = { lastRunAt: at, lastStatus: String(count) };
  await db.jobRun.upsert({
    where: { name: KEYS_DRIFT },
    create: { name: KEYS_DRIFT, ...run },
    update: run,
  });
}

export async function accessHealth(): Promise<{
  lastOutboxRunAt: Date | null;
  keysDrift: number;
  lastReconcileAt: Date | null;
}> {
  const rows = await db.jobRun.findMany({
    where: { name: { in: [OUTBOX_RUN, RECONCILE_RUN, KEYS_DRIFT] } },
  });
  const row = (name: string) => rows.find((one) => one.name === name);
  const drift = Number(row(KEYS_DRIFT)?.lastStatus ?? "0");
  return {
    lastOutboxRunAt:
      accessLoop()?.lastRunAt() ?? row(OUTBOX_RUN)?.lastSuccessAt ?? null,
    keysDrift: Number.isSafeInteger(drift) ? drift : 0,
    lastReconcileAt: row(RECONCILE_RUN)?.lastSuccessAt ?? null,
  };
}

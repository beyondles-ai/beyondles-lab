import { withAccessTx } from "@/lib/access/executor";
import { closedOrganisationIds } from "@/lib/access/jobs-wait";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import {
  reconcileAccess,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { recordKeysDrift } from "@/server/access/health";
import { accessLog } from "@/server/access/sources";
import type { JobOutcome } from "@/server/jobs/run-job";

/**
 * How many organisations are on their way to the lists: `waiting` in the pause,
 * `moving` before it, with a rehearsal and no final run, while people work on.
 */
async function onTheWay(): Promise<{ moving: number; waiting: number }> {
  const begun = await db.accessMigration.findMany({
    where: { completedAt: null },
    select: { organisationId: true },
  });
  const closed = new Set(await closedOrganisationIds());
  const moving = begun.filter((row) => !closed.has(row.organisationId));
  return { moving: moving.length, waiting: closed.size };
}

/** A database without a row: what is left of the run reads nothing and so writes nothing. */
const NOTHING_THERE: SqlExecutor = { query: async () => [] };

/**
 * Nightly (Dev #453, contract 11.2): the keys that decide who sees a thing are
 * computed again from its owner and its list. A difference is a bug somewhere:
 * it is repaired, logged with the ids, and stands in the health answer until
 * the next clean night. That run is not complete, so somebody looks.
 *
 * While an organisation is on its way to the lists its rows are not ready for
 * this, so the whole run waits and says so. On its way means until its writes are
 * open again: between the final run and the opening the answers of both codes are
 * compared, and a repair in between would hide what the final run left wrong.
 * In the pause that is no failure: the run is complete, says `waiting` and is due
 * again the next night. A rehearsal whose final run is still to come can stand for
 * weeks without this check, so that stays `migration_open` and somebody looks.
 *
 * A run over many things takes long, so it is asked again before every batch, one
 * transaction each. Once one is on its way the rest waits for the next night. What
 * was repaired until then stands, and is logged and counted.
 */
export async function accessReconcileJob(now: Date): Promise<JobOutcome> {
  let { moving, waiting } = await onTheWay();
  const stopped = () => moving + waiting > 0;
  const onTheirWay = () => ({
    ...(moving > 0 ? { moving } : {}),
    ...(waiting > 0 ? { waiting } : {}),
  });
  if (moving > 0)
    return {
      counts: onTheirWay(),
      complete: false,
      reason: "migration_open",
    };
  if (waiting > 0) return { counts: onTheirWay() };

  const { checked, repaired, orphansDeleted, ownerProblems } =
    await reconcileAccess({
      transaction: async (work) => {
        if (!stopped()) ({ moving, waiting } = await onTheWay());
        return stopped()
          ? work(NOTHING_THERE)
          : withAccessTx((sql) => work(sql));
      },
      registry: accessRegistry,
      log: accessLog,
    });
  // A run that stopped half-way and found nothing does not clear what the last night found.
  if (!stopped() || repaired.length > 0)
    await recordKeysDrift(repaired.length, now);
  const counts = {
    checked,
    repaired: repaired.length,
    orphans_deleted: orphansDeleted,
    owner_problems: ownerProblems.length,
    ...onTheirWay(),
  };
  if (repaired.length > 0)
    return { counts, complete: false, reason: "keys_drift" };
  if (moving > 0) return { counts, complete: false, reason: "migration_open" };
  if (ownerProblems.length > 0)
    return { counts, complete: false, reason: "owner_problems" };
  return { counts };
}

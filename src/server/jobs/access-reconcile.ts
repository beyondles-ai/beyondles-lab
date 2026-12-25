import { withAccessTx } from "@/lib/access/executor";
import { closedOrganisationIds } from "@/lib/access/jobs-wait";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import { reconcileAccess } from "@/lib/platform-client/core/access-list";
import { recordKeysDrift } from "@/server/access/health";
import { accessLog } from "@/server/access/sources";
import type { JobOutcome } from "@/server/jobs/run-job";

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
 */
export async function accessReconcileJob(now: Date): Promise<JobOutcome> {
  const open = await db.accessMigration.findMany({
    where: { completedAt: null },
    select: { organisationId: true },
  });
  const moving = new Set([
    ...open.map((row) => row.organisationId),
    ...(await closedOrganisationIds()),
  ]).size;
  if (moving > 0)
    return { counts: { moving }, complete: false, reason: "migration_open" };

  const { checked, repaired, orphansDeleted, ownerProblems } =
    await reconcileAccess({
      transaction: (work) => withAccessTx((sql) => work(sql)),
      registry: accessRegistry,
      log: accessLog,
    });
  await recordKeysDrift(repaired.length, now);
  const counts = {
    checked,
    repaired: repaired.length,
    orphans_deleted: orphansDeleted,
    owner_problems: ownerProblems.length,
  };
  if (repaired.length > 0)
    return { counts, complete: false, reason: "keys_drift" };
  if (ownerProblems.length > 0)
    return { counts, complete: false, reason: "owner_problems" };
  return { counts };
}

import { withAccessTx } from "@/lib/access/executor";
import { writesClosed } from "@/lib/access/maintenance";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import { purgeDue } from "@/lib/platform-client/core/access-list";
import { accessLog } from "@/server/access/sources";
import type { JobOutcome } from "@/server/jobs/run-job";

/**
 * Nightly (Dev #453, contract 14): erases for good what has been in the trash,
 * or locked after somebody left, for 30 days. The date stands on the row
 * (`purgeAfter`), and people were told it when they deleted, so there is no
 * share guard here: nothing is due that nobody put there.
 *
 * What must be kept or holds a part of somebody else's stays and is counted.
 * An organisation whose writes are closed waits for the next night.
 */
export async function accessPurgeJob(now: Date): Promise<JobOutcome> {
  const due = { purgeAfter: { lt: now } };
  const rows = [
    ...(await db.note.findMany({
      where: due,
      distinct: ["organisationId"],
      select: { organisationId: true },
    })),
    ...(await db.noteSection.findMany({
      where: due,
      distinct: ["organisationId"],
      select: { organisationId: true },
    })),
  ];
  const counts = { purged: 0, skipped: 0, waiting: 0 };
  for (const organisationId of new Set(rows.map((row) => row.organisationId))) {
    if (await writesClosed(organisationId)) {
      counts.waiting += 1;
      continue;
    }
    const { purged, skipped } = await purgeDue({
      transaction: (work) => withAccessTx((sql) => work(sql)),
      registry: accessRegistry,
      organisationId,
      now,
      log: accessLog,
    });
    counts.purged += purged;
    counts.skipped += skipped.length;
  }
  return { counts };
}

import { withAccessTx } from "@/lib/access/executor";
import { asksBeforeOutside, endedByPause } from "@/lib/access/jobs-wait";
import { assertWritesOpen, writesClosed } from "@/lib/access/maintenance";
import { accessRegistry } from "@/lib/access/registry";
import {
  purgeDue,
  type AccessRegistry,
} from "@/lib/platform-client/core/access-list";
import { accessLog, otherProducts } from "@/server/access/sources";
import { errorCode, type JobOutcome } from "@/server/jobs/run-job";

/** Names come from the registry in the code of the Lab, never from a request. */
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The organisations that have something due, over every type of the registry. Ids only. */
async function organisationsWithDue(
  registry: AccessRegistry,
  now: Date,
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const { name, table, columns } of Object.values(registry.types)) {
    // The purge works per organisation. Leaving the type out would keep its trash for ever, unseen.
    if (columns.organisationId === null)
      throw new Error(`The type ${name} has no organisation column.`);
    const organisation = quoted(columns.organisationId);
    const rows = await withAccessTx((sql) =>
      sql.query<{ id: string }>(
        `SELECT DISTINCT ${organisation}::text AS id FROM ${quoted(table)}
          WHERE ${quoted(columns.purgeAfter)} < $1 AND ${organisation} IS NOT NULL`,
        [now],
      ),
    );
    for (const { id } of rows) found.add(id);
  }
  return found;
}

/**
 * Nightly (Dev #453, contract 14): erases for good what has been in the trash,
 * or locked after somebody left, for 30 days. The date stands on the row
 * (`purgeAfter`), and people were told it when they deleted, so there is no
 * share guard here: nothing is due that nobody put there.
 *
 * What a departure dated, its lock or the deletion of the person, is never erased
 * by the date alone: the shared package first asks who else uses it, here and in
 * the other products (docs/ACCESS-LISTS.md, "When a person is erased").
 *
 * What others use, what the law keeps and what holds a part of somebody else's is
 * not erased then. The same night hands it to the successor the departure named,
 * else to the admins of this Lab, open and without a date (`handedOn`), because
 * after a departure nobody may ever ask again.
 * The same in a trash of somebody who is still here stays there and is counted
 * (`skipped`).
 *
 * `handedOn` and `later` stand in the counts only when there is one. `later`:
 * something is due and what lies outside of the Lab is not gone yet
 * (`outsideErase`), or another product did not answer: it is asked again the next
 * night. The log names both, the second with the silent products.
 *
 * A log line reaches nobody by itself. So the run ends `incomplete`, and the desk
 * writes to a person, in two cases: `overdue` (something is due for three days or
 * more and still there, whatever the reason) and `failed` (the night of an
 * organisation broke off; the others had theirs). Never in the first nights.
 * An organisation whose writes are closed waits for the next night, also when
 * they close while this job is at work: every transaction and every step outside
 * asks again.
 *
 * It takes tables and columns from the registry, so it is the same in every Lab.
 */
export async function accessPurgeJob(
  now: Date,
  registry: AccessRegistry = accessRegistry,
): Promise<JobOutcome> {
  const counts: Record<"purged" | "skipped" | "waiting", number> & {
    handedOn?: number;
    later?: number;
    overdue?: number;
    failed?: number;
  } = { purged: 0, skipped: 0, waiting: 0 };
  for (const organisationId of await organisationsWithDue(registry, now)) {
    let paused = false;
    let late = 0;
    /** Was the transaction asked for last refused because the writes are closed? */
    let refused = false;
    const mayWrite = async () => {
      refused = false;
      try {
        await assertWritesOpen(organisationId);
      } catch (error) {
        refused = endedByPause(error);
        paused ||= refused;
        throw error;
      }
    };
    try {
      await mayWrite();
      const {
        purged,
        skipped,
        handedOn = [],
        later = 0,
        overdue = 0,
      } = await purgeDue({
        transaction: async (work) => {
          await mayWrite();
          return withAccessTx((sql) => work(sql));
        },
        registry: asksBeforeOutside(registry),
        organisationId,
        now,
        // The ones the deletion of a person asks. `null`, and the job erases nothing that another product works with.
        products: otherProducts(),
        log: (entry) => {
          // The package tries each thing of a batch alone and reports every refusal as an error, up to
          // 200 lines. What waits is no failure: it is counted, and the next run erases it.
          if (entry.code === "ACCESS_PURGE_FAILED" && refused) return;
          accessLog(entry);
        },
      });
      counts.purged += purged;
      counts.skipped += skipped.length;
      if (handedOn.length > 0)
        counts.handedOn = (counts.handedOn ?? 0) + handedOn.length;
      if (later > 0) counts.later = (counts.later ?? 0) + later;
      late = overdue;
    } catch (error) {
      if (!endedByPause(error)) {
        // One organisation, not the night of all that come after it.
        counts.failed = (counts.failed ?? 0) + 1;
        accessLog({
          level: "error",
          code: "ACCESS_PURGE_FAILED",
          message:
            "The night of an organisation broke off. The others go on, and it is tried again tomorrow.",
          detail: { organisationId, error: errorCode(error) },
        });
      }
    }
    // The switch is asked as well: a step outside that was put off throws nothing. What was erased
    // before the writes closed may be missing in `purged` then.
    if (paused || (await writesClosed(organisationId))) counts.waiting += 1;
    else if (late > 0) counts.overdue = (counts.overdue ?? 0) + late;
  }
  const reason = counts.failed ? "failed" : counts.overdue ? "overdue" : null;
  return reason === null ? { counts } : { counts, complete: false, reason };
}

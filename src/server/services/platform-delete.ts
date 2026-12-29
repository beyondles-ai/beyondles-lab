import "server-only";

import type { Prisma } from "@prisma/client";

import { eraseBrainMarks, forgetErasure, mayHaveWritten, requestMayArrive } from "@/lib/access/brain-marks";
import { brainFollowers } from "@/lib/access/hooks";
import { endedByPause } from "@/lib/access/jobs-wait";
import { assertWritesOpen, writesClosed } from "@/lib/access/maintenance";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import { fromPrisma } from "@/lib/platform-client/core/access-list";
import { forgetMemory, type ForgetOutcome, MEMORY_REF_PREFIXES, sourceRefOf } from "@/lib/platform/memory";

/**
 * The tenant deletion: erase EVERYTHING this Lab stores for one organisation
 * and report, line by line, what happened to it. The counterpart of the
 * tenant export; the platform calls both for every registered product.
 *
 * DELETION_PLAN is the single place that says what happens to each table.
 * The coverage test checks it against the Prisma schema: EVERY model must be
 * either in the plan or in GLOBAL_TABLES. A new migration that adds a table
 * fails that test until somebody DECIDES here what deleting an organisation
 * means for it. That includes child tables without an `organisationId`
 * column of their own: they are in the plan and deleted through their parent.
 *
 *   delete     the rows are removed
 *   anonymise  the rows stay, every personal value in them is overwritten
 *   retain     the rows stay as they are; `reason` is mandatory and names the
 *              duty that forces it (for example a statutory retention period)
 *
 * Order matters: children before parents, `organisations` last. Every table
 * is deleted explicitly and counted, even where the database would cascade,
 * because the count is the evidence in the platform's deletion log.
 *
 * Data OUTSIDE the database (files on disk, objects in a store, tokens at a
 * provider) is not covered by the transaction. A Lab that has such data
 * removes it in `eraseExternalStores` AFTER the commit and reports one item
 * per store. The template has one: what it wrote into The Brain (the memory
 * door, `src/lib/platform/memory.ts`), forgotten per object prefix. That
 * step also runs when the organisation is already gone here, so a repeated
 * run after a failed forget tries again. A write that was on its way to The
 * Brain while the rows went can still arrive after that: then the first answer
 * is "not done", and only a run after that time says "done". A Lab that may
 * have written and has lost its setting says "not done" as well.
 */
export type Treatment = "delete" | "anonymise" | "retain";

export interface PlanEntry {
  table: string;
  treatment: Treatment;
  /** Mandatory for `retain` and `anonymise`: why the rows are not removed. */
  reason?: string;
}

export const DELETION_PLAN = [
  // First: from here on a run of the followers waits for this transaction, and then finds nothing.
  { table: "brain_marks", treatment: "delete" },
  { table: "access_entries", treatment: "delete" },
  { table: "access_events", treatment: "delete" },
  { table: "access_consents", treatment: "delete" },
  { table: "access_blocked", treatment: "delete" },
  { table: "access_pending_entries", treatment: "delete" },
  { table: "access_offboarding_items", treatment: "delete" },
  { table: "access_migration", treatment: "delete" },
  { table: "note_sections", treatment: "delete" },
  { table: "notes", treatment: "delete" },
  { table: "api_keys", treatment: "delete" },
  { table: "organisations", treatment: "delete" },
] as const satisfies readonly PlanEntry[];

/**
 * Tables that hold nothing of any organisation (rate buckets, heartbeats,
 * catalogues). Each needs a reason, so "it is global" is a decision somebody
 * wrote down and not a table somebody forgot.
 */
export const GLOBAL_TABLES: readonly { table: string; reason: string }[] = [
  {
    table: "job_runs",
    reason: "Heartbeat state of the scheduled jobs: job name and timestamps, no organisation, no person.",
  },
];

type PlanTable = (typeof DELETION_PLAN)[number]["table"];

/**
 * One executor per plan entry, returning the number of rows it touched. The
 * `Record` type makes a plan entry without an executor a compile error.
 */
const EXECUTORS: Record<
  PlanTable,
  (tx: Prisma.TransactionClient, organisationId: string) => Promise<number>
> = {
  brain_marks: (tx, organisationId) => eraseBrainMarks(fromPrisma(tx), organisationId),
  // The access tables hold the id in lower case (a check of migration 0004).
  access_entries: async (tx, organisationId) =>
    (await tx.accessEntry.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_events: async (tx, organisationId) =>
    (await tx.accessEvent.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_consents: async (tx, organisationId) =>
    (await tx.accessConsent.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_blocked: async (tx, organisationId) =>
    (await tx.accessBlocked.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_pending_entries: async (tx, organisationId) =>
    (await tx.accessPendingEntry.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_offboarding_items: async (tx, organisationId) =>
    (await tx.accessOffboardingItem.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  access_migration: async (tx, organisationId) =>
    (await tx.accessMigration.deleteMany({ where: { organisationId: organisationId.toLowerCase() } })).count,
  note_sections: async (tx, organisationId) =>
    (await tx.noteSection.deleteMany({ where: { organisationId } })).count,
  notes: async (tx, organisationId) =>
    (await tx.note.deleteMany({ where: { organisationId } })).count,
  api_keys: async (tx, organisationId) =>
    (await tx.apiKey.deleteMany({ where: { organisationId } })).count,
  organisations: async (tx, organisationId) =>
    (await tx.organisation.deleteMany({ where: { id: organisationId } })).count,
};

const ACTION: Record<Treatment, string> = {
  delete: "delete_rows",
  anonymise: "anonymise_rows",
  retain: "retain_rows",
};

export type DeletionOutcome = "success" | "skipped" | "failed";

/** One line of evidence. Same shape as the platform's deletion log. */
export interface DeletionItem {
  store: string;
  target: string;
  action: string;
  itemCount: number | null;
  outcome: DeletionOutcome;
  detail: string | null;
  /** Only with a failed item: the keys of the products whose answer is missing. Never an id. */
  waitsFor?: readonly string[];
  /**
   * Only with a failed item that is no failure but a wait: the last date, as ISO. The platform raises no
   * alarm before it. Left out as soon as one date has passed or anything else is wrong.
   */
  waitsUntil?: string;
}

export interface TenantDeletion {
  source: string;
  organisationId: string;
  runId: string;
  /** `true` only when no item failed. */
  ok: boolean;
  items: DeletionItem[];
  failures: string[];
}

/**
 * One evidence line for a forget in The Brain. `refused` is a skip, not a
 * failure: the platform no longer issues tokens for an organisation that is
 * being deleted, and The Brain then erases the organisation's tenant itself
 * as a source of the same deletion run.
 */
export function brainDeletionItem(
  target: string,
  outcome: ForgetOutcome | { status: "nothing" },
  itemCount?: number,
): DeletionItem {
  const base = { store: "brain", target, action: "forget" };
  switch (outcome.status) {
    case "forgotten":
      return { ...base, itemCount: itemCount ?? outcome.deleted, outcome: "success", detail: null };
    case "nothing":
      return { ...base, itemCount: 0, outcome: "skipped", detail: "nothing to forget" };
    case "not_configured":
      return { ...base, itemCount: 0, outcome: "skipped", detail: outcome.detail };
    case "refused":
      return {
        ...base,
        itemCount: null,
        outcome: "skipped",
        // Shared by the tenant and the person deletion: the platform's own
        // runs reach The Brain directly (tenant deletion, leaver hand-over).
        detail: `refused (${outcome.code}); The Brain erases this data through the platform's own deletion run`,
      };
    case "failed":
      return { ...base, itemCount: null, outcome: "failed", detail: `The Brain did not forget (${outcome.code})` };
  }
}

const MAY_ARRIVE = "a write from before the erasure may still arrive at The Brain, ask again in a few minutes";

/**
 * Every start of addresses to forget, each with "may something lie under it":
 * the prefixes this Lab names, and those of its followers, so a type somebody
 * left out of the list is asked about all the same. A prefix without a follower
 * may hold something, because nobody said the opposite.
 */
function prefixesToForget(): [prefix: string, mayLieThere: boolean][] {
  const followed = new Map(Object.entries(brainFollowers).map(([type, follower]) => [sourceRefOf(type, ""), follower]));
  const left = [...followed].filter(([, follower]) => mayHaveWritten(follower)).map(([prefix]) => prefix);
  return [...new Set([...MEMORY_REF_PREFIXES, ...left])].map((prefix) => [prefix, mayHaveWritten(followed.get(prefix))]);
}

/**
 * Data outside the database. Runs after the commit; never throws. The Brain:
 * one forget per object prefix this Lab writes under, as the last thing. It is
 * no evidence while a request from before the erasure may still arrive after it:
 * then every line is "failed", and the platform asks again.
 *
 * Without a usable setting nobody can forget. That is "skipped" only for a type
 * that never wrote (`neverWrote`, src/lib/access/hooks.ts). For every other one
 * it is "failed", also when the organisation is long gone here, and the trace of
 * the erasure stays until The Brain has answered (contract 24z.22 s, 24z.36 a).
 */
async function eraseExternalStores(
  storedOrganisationId: string,
): Promise<DeletionItem[]> {
  const sql = fromPrisma(db);
  // Asked BEFORE the forgetting: what may arrive during it is not covered by it.
  const mayArrive = await requestMayArrive(sql, storedOrganisationId).catch((error: unknown) => {
    console.error(`[platform/delete] marks=unread reason=${error instanceof Error ? error.name : "unknown"}`);
    return true;
  });
  const items: DeletionItem[] = [];
  for (const [prefix, mayLieThere] of prefixesToForget()) {
    const outcome = await forgetMemory(storedOrganisationId, { sourceRefPrefix: prefix }, { reason: "customer_leaves" });
    const item = brainDeletionItem(`memory ${prefix}*`, outcome);
    // The missing setting is named first: waiting alone would never end it.
    const open =
      outcome.status === "not_configured" && mayLieThere
        ? `${outcome.detail} This Lab may have written there, so nothing counts as forgotten.`
        : mayArrive
          ? MAY_ARRIVE
          : null;
    items.push(open === null ? item : { ...item, itemCount: null, outcome: "failed", detail: open });
  }
  if (items.every(({ outcome }) => outcome !== "failed"))
    await forgetErasure(sql, storedOrganisationId).catch((error: unknown) => {
      // One row with the id of the organisation stays. The next run of this door takes it.
      console.error(`[platform/delete] marks=kept reason=${error instanceof Error ? error.name : "unknown"}`);
    });
  return items;
}

export async function deleteOrganisation(
  organisationId: string,
  runId: string,
): Promise<TenantDeletion> {
  const result = (items: DeletionItem[]): TenantDeletion => {
    const failures = items
      .filter((item) => item.outcome === "failed")
      .map(
        (item) =>
          `${item.store} ${item.target} ${item.action} failed${item.detail ? `: ${item.detail}` : ""}`,
      );
    return {
      source: LAB_KEY,
      organisationId,
      runId,
      ok: failures.length === 0,
      items,
      failures,
    };
  };

  // The platform compares ids case-insensitively; the stored id is the
  // token's spelling. Look up without case, echo the REQUESTED value.
  const organisation = await db.organisation.findFirst({
    where: { id: { equals: organisationId, mode: "insensitive" } },
    select: { id: true },
  });
  if (!organisation) {
    // Not an error, and the answer a repeated run gets: nothing left to erase
    // here. The stores outside the database are asked again, so a forget
    // that failed in the first run is retried.
    return result([
      ...DELETION_PLAN.map((entry) => ({
        store: "postgres",
        target: entry.table,
        action: ACTION[entry.treatment],
        itemCount: 0,
        outcome: "skipped" as const,
        detail: "organisation unknown to this Lab",
      })),
      ...(await eraseExternalStores(organisationId.toLowerCase())),
    ]);
  }
  const storedId = organisation.id;

  // Only a refusal of outsiders and what nobody can send again comes in during the pause
  // (contract 24x.4). The platform can ask again, and the failed item makes it do so.
  const paused = () =>
    result([
      {
        store: "postgres",
        target: "all tenant tables",
        action: "delete_rows",
        itemCount: null,
        outcome: "failed",
        detail: "changes are paused while the organisation moves to the access lists, nothing was erased",
      },
    ]);
  if (await writesClosed(storedId)) return paused();

  let items: DeletionItem[];
  try {
    items = await db.$transaction(
      async (tx) => {
        const lines: DeletionItem[] = [];
        for (const entry of DELETION_PLAN) {
          const count = await EXECUTORS[entry.table](tx, storedId);
          lines.push({
            store: "postgres",
            target: entry.table,
            action: ACTION[entry.treatment],
            itemCount: count,
            outcome: "success",
            detail: (entry as PlanEntry).reason ?? null,
          });
        }
        // This can take more than a minute. Closed meanwhile, all of it rolls back.
        await assertWritesOpen(storedId);
        return lines;
      },
      // Prisma's default is 5 s; a large organisation needs longer (the platform allows 120 s).
      { maxWait: 10_000, timeout: 100_000 },
    );
  } catch (error) {
    if (endedByPause(error)) return paused();
    // The transaction rolled back: nothing was erased. Say so in one line
    // instead of pretending per table.
    console.error("[platform/delete] transaction failed:", error);
    return result([
      {
        store: "postgres",
        target: "all tenant tables",
        action: "delete_rows",
        itemCount: null,
        outcome: "failed",
        detail: "transaction rolled back, nothing was erased",
      },
    ]);
  }

  items.push(...(await eraseExternalStores(storedId)));

  const summary = items
    .map((item) => `${item.target}=${item.itemCount ?? "?"}`)
    .join(" ");
  console.info(
    `[platform/delete] organisation ${storedId} run ${runId}: ${summary}`,
  );
  return result(items);
}

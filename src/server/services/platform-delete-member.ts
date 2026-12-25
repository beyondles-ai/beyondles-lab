import "server-only";

import type { Prisma } from "@prisma/client";

import { brainFollowers } from "@/lib/access/hooks";
import { forgetErased } from "@/lib/access/brain-follow";
import { markThing, withAddresses } from "@/lib/access/brain-marks";
import { eraseNeverShared, handOver, neverShared } from "@/lib/access/hand-over";
import { writesClosed } from "@/lib/access/maintenance";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import { fromPrisma, isUuid, personDeletion, type SqlExecutor, type ThingRef } from "@/lib/platform-client/core/access-list";
import { forgetMemoryMany } from "@/lib/platform/memory";
import { brainDeletionItem, type DeletionItem } from "@/server/services/platform-delete";

/**
 * The person deletion: erase ONE Suite user from this Lab, inside one
 * organisation, and report line by line what happened. The counterpart of the
 * organisation door (`platform-delete.ts`); same key, same item shape.
 *
 * The rule (decided by the company owner, 2 Oct 2026):
 *  - what is PERSONAL to the person is erased;
 *  - what the person shared with the organisation stays and goes to the
 *    successor (`toUserId`, the organisation's owner);
 *  - afterwards no row with the person's user id remains, except anonymised
 *    evidence rows.
 *
 * PERSON_PLAN lists every (table, column) that can hold a Suite user id and
 * what happens to it. `tests/unit/platform-delete-member-coverage.test.ts`
 * parses the Prisma schema and fails when a column that looks like a user
 * reference is missing here, so a new column forces a decision.
 *
 *   delete_rows   the rows are removed
 *   reassign      the column is set to `toUserId` (the row means
 *                 responsibility and the organisation keeps it)
 *   anonymise     the column is set to NULL (or text blanked), the row stays
 *   not_personal  the column does not hold a Suite user; `reason` says why
 *
 * Every statement is scoped to the organisation AND the person; neither
 * filter can be undefined (the route validates both as uuids, and this
 * service refuses an empty value). What nobody but the person ever saw is
 * deleted (`eraseNeverShared`); what was ever shared is reassigned (`handOver`).
 * Both ask the same question, `seenByOthers` in src/lib/access/hand-over.ts. It
 * looks inside a thing too: a note only its owner sees may hold a section the
 * whole organisation reads, and deleting the note would delete that section.
 * And it looks around it: whoever reads a note reads the sections that follow it.
 *
 * The access lists (contract 18.5): entries, waiting entries and blocked marks
 * of the person go, the person leaves every circle, and whoever granted, asked
 * or decided becomes nobody. The entries go through the shared
 * `personDeletion`, which also rebuilds the derived keys of every thing. The
 * rows of an offboarding stay while something of the person waits for its
 * purge: they say what may still be given back.
 *
 * People who are not Suite users (guests, signers, visitors) are data
 * subjects of the customer and out of scope of this door.
 */
export type PersonTreatment =
  "delete_rows" | "reassign" | "anonymise" | "not_personal";

export interface PersonPlanEntry {
  /** Unique id of the statement; the executor map is keyed by it. */
  id: string;
  table: string;
  column: string;
  treatment: PersonTreatment;
  /** Which rows the statement touches, shown in the answer's `detail`. */
  scope: string;
  /** Mandatory for `not_personal`: why the column holds no Suite user. */
  reason?: string;
}

export const PERSON_PLAN: readonly PersonPlanEntry[] = [
  // The sections before the notes: whether anybody saw a section that follows its note
  // is asked of the note, and the note has to be still the person's for that.
  {
    id: "note_sections_private",
    table: "note_sections",
    column: "ownerUserId",
    treatment: "delete_rows",
    scope: "never shared, nor the note it follows (visible to nobody else)",
  },
  {
    id: "note_sections_shared",
    table: "note_sections",
    column: "ownerUserId",
    treatment: "reassign",
    scope: "ever shared, itself or through the note it follows, owner set to the successor",
  },
  {
    id: "note_sections_created_by",
    table: "note_sections",
    column: "createdBy",
    treatment: "anonymise",
    scope: "creator set to NULL",
  },
  {
    id: "note_sections_deleted_by",
    table: "note_sections",
    column: "deletedBy",
    treatment: "anonymise",
    scope: "who trashed it set to NULL",
  },
  {
    id: "note_sections_managed_by",
    table: "note_sections",
    column: "managedBy",
    treatment: "not_personal",
    scope: "none",
    reason: "Names a group or a place that manages the section, never one person (a check of migration 0004).",
  },
  {
    id: "notes_private",
    table: "notes",
    column: "ownerUserId",
    treatment: "delete_rows",
    scope: "never shared, nor anything inside (visible to nobody else), with its rows on the lists",
  },
  {
    id: "notes_shared",
    table: "notes",
    column: "ownerUserId",
    treatment: "reassign",
    scope: "ever shared, or with a section inside that was shared or is somebody else's, owner set to the successor",
  },
  {
    id: "notes_created_by",
    table: "notes",
    column: "createdBy",
    treatment: "anonymise",
    scope: "creator set to NULL",
  },
  {
    id: "notes_deleted_by",
    table: "notes",
    column: "deletedBy",
    treatment: "anonymise",
    scope: "who trashed it set to NULL",
  },
  {
    id: "notes_managed_by",
    table: "notes",
    column: "managedBy",
    treatment: "not_personal",
    scope: "none",
    reason: "Names a group or a place that manages the note, never one person (a check of migration 0004).",
  },
  {
    id: "access_blocked_principal",
    table: "access_blocked",
    column: "principal",
    treatment: "delete_rows",
    scope: "marks about the person",
  },
  {
    id: "access_blocked_by",
    table: "access_blocked",
    column: "blockedBy",
    treatment: "anonymise",
    scope: "who set the mark set to NULL",
  },
  {
    id: "access_pending_principal",
    table: "access_pending_entries",
    column: "principal",
    treatment: "delete_rows",
    scope: "waiting entries for the person",
  },
  {
    id: "access_pending_asked_by",
    table: "access_pending_entries",
    column: "askedBy",
    treatment: "anonymise",
    scope: "who asked set to nobody (the column may not be empty)",
  },
  {
    id: "access_entries_granted_by",
    table: "access_entries",
    column: "grantedBy",
    treatment: "anonymise",
    scope: "who granted set to NULL",
  },
  {
    id: "access_events_actor",
    table: "access_events",
    column: "actorUserId",
    treatment: "anonymise",
    scope: "who did it set to NULL",
  },
  {
    id: "access_consents_circle",
    table: "access_consents",
    column: "circle",
    treatment: "anonymise",
    scope: "the person leaves the circle",
  },
  {
    id: "access_consents_requested_by",
    table: "access_consents",
    column: "requestedBy",
    treatment: "anonymise",
    scope: "who asked set to nobody",
  },
  {
    id: "access_consents_given_by",
    table: "access_consents",
    column: "givenBy",
    treatment: "anonymise",
    scope: "who agreed set to NULL",
  },
  {
    id: "access_consents_ended_by",
    table: "access_consents",
    column: "endedBy",
    treatment: "anonymise",
    scope: "who ended it set to NULL",
  },
  {
    id: "access_consents_used_by",
    table: "access_consents",
    column: "usedBy",
    treatment: "not_personal",
    scope: "none",
    reason: "Names the thing or capability that uses the note, never a person.",
  },
  // These two after the entries above: the shared deletion clears their columns too, and would leave them nothing to count.
  {
    id: "access_entries_principal",
    table: "access_entries",
    column: "principal",
    treatment: "delete_rows",
    scope: "entries of the person",
  },
  {
    id: "access_offboarding_user",
    table: "access_offboarding_items",
    column: "userId",
    treatment: "delete_rows",
    scope: "what an offboarding case listed for the person, unless a thing still waits for its purge",
  },
  {
    id: "api_keys_user",
    table: "api_keys",
    column: "createdByUserId",
    treatment: "delete_rows",
    scope: "kind USER (acts as that person)",
  },
  {
    id: "api_keys_worker",
    table: "api_keys",
    column: "createdByUserId",
    treatment: "anonymise",
    scope: "kind WORKER (belongs to the organisation), creator set to NULL",
  },
];

/**
 * Data that hangs only on the person's e-mail address (docs/FRAME.md 7c,
 * item 2). The platform may send the address in the body of the person
 * deletion; the Lab then also erases rows that carry the address but no user
 * id (guests, sign-up forms, invitations the person received before joining).
 *
 * Rules (tests/unit/platform-delete-member-coverage.test.ts):
 *  - every entry has an executor in ADDRESS_EXECUTORS;
 *  - an entry names an address column, never a user-id column;
 *  - every executor filters by `organisationId` AND the address (case
 *    insensitive), so an address used in two organisations is erased only in
 *    the one being processed; rows that also carry another person's user id
 *    are not touched.
 *
 * The template stores no address, so the list is empty. Example:
 *
 *   { id: "invites_email", table: "invites", column: "email",
 *     treatment: "delete_rows", scope: "invitations sent to the address" }
 *   invites_email: async (tx, { organisationId, email }) =>
 *     (await tx.invite.deleteMany({ where: { organisationId,
 *       email: { equals: email, mode: "insensitive" } } })).count,
 */
export interface AddressPlanEntry {
  id: string;
  table: string;
  column: string;
  treatment: "delete_rows" | "anonymise";
  scope: string;
}

export const ADDRESS_PLAN: readonly AddressPlanEntry[] = [];

export interface AddressScope {
  organisationId: string;
  /** Trimmed and lower-cased by the route. */
  email: string;
}

type AddressExecutor = (tx: Prisma.TransactionClient, scope: AddressScope) => Promise<number>;

export const ADDRESS_EXECUTORS: Record<string, AddressExecutor> = {};

export interface PersonDeletionOptions {
  /** The person's address from the platform, if it sent one. Never logged or echoed. */
  email?: string | null;
}

export interface PersonScope {
  organisationId: string;
  userId: string;
  toUserId: string;
}

type PersonExecutor = (
  tx: Prisma.TransactionClient,
  scope: PersonScope,
) => Promise<number>;

/** Match a user id without regard to case, like the platform does. */
const ci = (userId: string) => ({
  equals: userId,
  mode: "insensitive" as const,
});

/** Where the database wants a person and there is none any more. The shared package writes the same value. */
const NOBODY = "00000000-0000-0000-0000-000000000000";

/** The access tables hold both ids in lower case (checks of migration 0004), so they compare exactly. */
const listScope = ({ organisationId, userId }: PersonScope) => {
  const person = userId.toLowerCase();
  return { org: { organisationId: organisationId.toLowerCase() }, person, principal: `user:${person}` };
};

/** What the shared deletion took away, by transaction: two lines of the plan report on one run of it. */
const listDeletions = new WeakMap<object, Promise<{ entries: number; items: number }>>();

/**
 * The shared person deletion, once per transaction. It takes the entries, rebuilds
 * the keys of every thing, and drops the rows of offboarding cases unless a thing
 * of the person still waits for its purge.
 */
function listDeletion(tx: Prisma.TransactionClient, scope: PersonScope): Promise<{ entries: number; items: number }> {
  const running = listDeletions.get(tx) ?? eraseFromLists(tx, scope);
  listDeletions.set(tx, running);
  return running;
}

async function eraseFromLists(tx: Prisma.TransactionClient, scope: PersonScope): Promise<{ entries: number; items: number }> {
  const { org, person } = listScope(scope);
  // The lists know people and organisations of the Suite only; both are uuids.
  if (!isUuid(person) || !isUuid(org.organisationId)) return { entries: 0, items: 0 };
  const items = () => tx.accessOffboardingItem.count({ where: { ...org, userId: person } });
  const before = await items();
  const sql = fromPrisma(tx);
  const { entriesRemoved } = await personDeletion({
    // One transaction for the whole deletion: all of it happens, or nothing.
    transaction: (work) => work(sql),
    registry: accessRegistry,
    userId: person,
    ...org,
  });
  return { entries: entriesRemoved, items: before - (await items()) };
}

/**
 * One executor per plan entry that changes rows. Every `where` carries the
 * organisation AND the person.
 */
export const PERSON_EXECUTORS: Record<string, PersonExecutor> = {
  notes_private: (tx, { organisationId, userId }) =>
    eraseNeverShared(fromPrisma(tx), { organisationId, type: "note", userId }),
  notes_shared: (tx, { organisationId, userId, toUserId }) =>
    handOver(fromPrisma(tx), { organisationId, type: "note", fromUserId: userId, toUserId, everSharedOnly: true }),
  notes_created_by: async (tx, { organisationId, userId }) =>
    (await tx.note.updateMany({ where: { organisationId, createdBy: ci(userId) }, data: { createdBy: null } })).count,
  notes_deleted_by: async (tx, { organisationId, userId }) =>
    (await tx.note.updateMany({ where: { organisationId, deletedBy: ci(userId) }, data: { deletedBy: null } })).count,
  note_sections_private: (tx, { organisationId, userId }) =>
    eraseNeverShared(fromPrisma(tx), { organisationId, type: "note_section", userId }),
  note_sections_shared: (tx, { organisationId, userId, toUserId }) =>
    handOver(fromPrisma(tx), { organisationId, type: "note_section", fromUserId: userId, toUserId, everSharedOnly: true }),
  note_sections_created_by: async (tx, { organisationId, userId }) =>
    (await tx.noteSection.updateMany({ where: { organisationId, createdBy: ci(userId) }, data: { createdBy: null } })).count,
  note_sections_deleted_by: async (tx, { organisationId, userId }) =>
    (await tx.noteSection.updateMany({ where: { organisationId, deletedBy: ci(userId) }, data: { deletedBy: null } })).count,
  access_blocked_principal: async (tx, scope) => {
    const { org, principal } = listScope(scope);
    return (await tx.accessBlocked.deleteMany({ where: { ...org, principal } })).count;
  },
  access_blocked_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessBlocked.updateMany({ where: { ...org, blockedBy: person }, data: { blockedBy: null } })).count;
  },
  access_pending_principal: async (tx, scope) => {
    const { org, principal } = listScope(scope);
    return (await tx.accessPendingEntry.deleteMany({ where: { ...org, principal } })).count;
  },
  access_pending_asked_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessPendingEntry.updateMany({ where: { ...org, askedBy: person }, data: { askedBy: NOBODY } })).count;
  },
  access_entries_principal: async (tx, scope) => (await listDeletion(tx, scope)).entries,
  access_entries_granted_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessEntry.updateMany({ where: { ...org, grantedBy: person }, data: { grantedBy: null } })).count;
  },
  access_events_actor: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessEvent.updateMany({ where: { ...org, actorUserId: person }, data: { actorUserId: null } })).count;
  },
  access_consents_circle: async (tx, scope) => {
    const { org, principal } = listScope(scope);
    return tx.$executeRaw`
      UPDATE access_consents SET circle = array_remove(circle, ${principal})
       WHERE organisation_id = ${org.organisationId} AND ${principal} = ANY(circle)`;
  },
  access_consents_requested_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessConsent.updateMany({ where: { ...org, requestedBy: person }, data: { requestedBy: NOBODY } })).count;
  },
  access_consents_given_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessConsent.updateMany({ where: { ...org, givenBy: person }, data: { givenBy: null } })).count;
  },
  access_consents_ended_by: async (tx, scope) => {
    const { org, person } = listScope(scope);
    return (await tx.accessConsent.updateMany({ where: { ...org, endedBy: person }, data: { endedBy: null } })).count;
  },
  access_offboarding_user: async (tx, scope) => (await listDeletion(tx, scope)).items,
  api_keys_user: async (tx, { organisationId, userId }) =>
    (
      await tx.apiKey.deleteMany({
        where: { organisationId, createdByUserId: ci(userId), kind: "USER" },
      })
    ).count,
  api_keys_worker: async (tx, { organisationId, userId }) =>
    (
      await tx.apiKey.updateMany({
        where: { organisationId, createdByUserId: ci(userId), kind: "WORKER" },
        data: { createdByUserId: null },
      })
    ).count,
};

const ACTION: Record<PersonTreatment, string> = {
  delete_rows: "delete_rows",
  reassign: "reassign_rows",
  anonymise: "anonymise_rows",
  not_personal: "retain_rows",
};

export interface PersonDeletion {
  source: string;
  organisationId: string;
  userId: string;
  runId: string;
  /** `true` only when no item failed. */
  ok: boolean;
  items: DeletionItem[];
  failures: string[];
}

const UNKNOWN = "organisation or user unknown to this Lab";

const notForgotten = (target: string, detail: string): DeletionItem => ({
  store: "brain",
  target,
  action: "forget",
  itemCount: null,
  outcome: "failed",
  detail,
});

/** The things of one type that go with the person, for every type The Brain follows. */
async function goingWithThePerson(
  sql: SqlExecutor,
  { organisationId, userId }: PersonScope,
): Promise<{ type: AccessType; refs: ThingRef[] }[]> {
  const types = (Object.keys(accessRegistry.types) as AccessType[]).filter((type) => Object.hasOwn(brainFollowers, type));
  const going = [];
  for (const type of types) {
    const ids = await neverShared(sql, { organisationId, type, userId });
    if (ids.length > 0) going.push({ type, refs: ids.map((id) => ({ type, id, organisationId })) });
  }
  return going;
}

/**
 * Data outside the database that belongs only to this person (avatar,
 * uploads). Runs BEFORE the transaction: a failure here returns one failed
 * item and leaves the database untouched, so the platform's next run still
 * finds every id. The template has one such store: what the Lab wrote into The
 * Brain for the things nobody but the person ever saw, of every type with a
 * follower (src/lib/access/hooks.ts), with the parts that go with them. A mark
 * alone would let this door answer "erased" while the text still lies there.
 * What was shared stays, and so do its entries.
 *
 * Not configured is "nothing there" only in a Lab that never writes. In one that
 * does, a setting got lost and nobody can forget: then the item is failed.
 */
async function erasePersonalFiles(scope: PersonScope): Promise<DeletionItem[]> {
  const items: DeletionItem[] = [];
  const sql = fromPrisma(db);
  for (const { type, refs } of await goingWithThePerson(sql, scope)) {
    const addresses = new Set<string>();
    let writes = false;
    for (const ref of refs)
      for (const one of await withAddresses(sql, brainFollowers, ref)) {
        for (const address of one.addresses) addresses.add(address);
        writes ||= brainFollowers[one.ref.type]?.entriesOf !== undefined;
      }
    const outcome = await forgetMemoryMany(scope.organisationId, [...addresses]);
    const target = `memory ${type}:* (private ${accessRegistry.types[type].table})`;
    if (outcome.failed.length > 0)
      items.push(brainDeletionItem(target, { status: "failed", code: outcome.failed[0].code, detail: "" }));
    else if (outcome.notConfigured !== null && writes)
      items.push(notForgotten(target, `${outcome.notConfigured} This Lab writes there, so nothing was erased.`));
    else if (outcome.notConfigured !== null)
      items.push(brainDeletionItem(target, { status: "not_configured", detail: outcome.notConfigured }));
    else if (outcome.refused.length > 0)
      items.push(brainDeletionItem(target, { status: "refused", code: outcome.refused[0].code, detail: "" }));
    else items.push(brainDeletionItem(target, { status: "forgotten", deleted: outcome.deleted }));
  }
  return items;
}

/**
 * The same things once more, inside the transaction that erases them: something
 * may have been written there since, and what is made from them has to follow.
 */
async function markWhatGoes(tx: Prisma.TransactionClient, scope: PersonScope): Promise<ThingRef[]> {
  const sql = fromPrisma(tx);
  const marked: ThingRef[] = [];
  for (const { refs } of await goingWithThePerson(sql, scope))
    for (const ref of refs) marked.push(...(await markThing(sql, brainFollowers, ref)));
  return marked;
}

/**
 * After the commit, and in every repeated run: is something of what was erased
 * still in The Brain? The rows are gone, so only the marks know. `null` = no.
 */
async function stillInTheBrain({ organisationId }: PersonScope, marked: readonly ThingRef[]): Promise<DeletionItem | null> {
  const item = (detail: string) => notForgotten("memory of what was erased", `the rows are erased, but ${detail}, ask again in a few minutes`);
  try {
    const open = await forgetErased(organisationId, marked);
    if (open === 0) return null;
    return item(`The Brain has not forgotten ${open} of them yet`);
  } catch (error) {
    console.error(`[platform/delete-member] marks=unread reason=${error instanceof Error ? error.name : "unknown"}`);
    return item("nobody could tell whether The Brain has forgotten them");
  }
}

function planItems(outcome: "skipped", detail: string): DeletionItem[] {
  return PERSON_PLAN.filter((e) => e.treatment !== "not_personal").map(
    (entry) => ({
      store: "postgres",
      target: `${entry.table}.${entry.column}`,
      action: ACTION[entry.treatment],
      itemCount: 0,
      outcome,
      detail,
    }),
  );
}

export async function deletePerson(
  organisationId: string,
  userId: string,
  toUserId: string,
  runId: string,
  options: PersonDeletionOptions = {},
): Promise<PersonDeletion> {
  const result = (items: DeletionItem[]): PersonDeletion => {
    const failures = items
      .filter((item) => item.outcome === "failed")
      .map(
        (item) =>
          `${item.store} ${item.target} ${item.action} failed${item.detail ? `: ${item.detail}` : ""}`,
      );
    return {
      source: LAB_KEY,
      organisationId,
      userId,
      runId,
      ok: failures.length === 0,
      items,
      failures,
    };
  };

  if (
    !organisationId ||
    !userId ||
    !toUserId ||
    userId.toLowerCase() === toUserId.toLowerCase()
  ) {
    throw new Error(
      "organisationId, userId and toUserId are required and userId must differ from toUserId",
    );
  }

  // The platform compares ids case-insensitively; the stored id is the
  // token's spelling. Look up without case, echo the REQUESTED values.
  const organisation = await db.organisation.findFirst({
    where: { id: { equals: organisationId, mode: "insensitive" } },
    select: { id: true },
  });
  if (!organisation) return result(planItems("skipped", UNKNOWN));
  const scope: PersonScope = {
    organisationId: organisation.id,
    userId,
    toUserId,
  };

  // While the organisation moves to the lists nothing may change under the run
  // (src/lib/access/maintenance.ts). A failed item: the platform asks again.
  const paused: DeletionItem = {
    store: "postgres",
    target: "all person columns",
    action: "delete_rows",
    itemCount: null,
    outcome: "failed",
    detail: "changes are paused while the organisation moves to the access lists, nothing was erased",
  };
  if (await writesClosed(scope.organisationId)) return result([paused]);

  const files = await erasePersonalFiles(scope);
  if (files.some((item) => item.outcome === "failed")) return result(files);
  // That step can take long, so the question is asked again.
  if (await writesClosed(scope.organisationId)) return result([paused]);

  let items: DeletionItem[];
  let marked: ThingRef[] = [];
  try {
    items = await db.$transaction(
      async (tx) => {
        const lines: DeletionItem[] = [];
        marked = await markWhatGoes(tx, scope);
        for (const entry of PERSON_PLAN) {
          if (entry.treatment === "not_personal") continue;
          const count = await PERSON_EXECUTORS[entry.id](tx, scope);
          lines.push({
            store: "postgres",
            target: `${entry.table}.${entry.column}`,
            action: ACTION[entry.treatment],
            itemCount: count,
            outcome: "success",
            detail: entry.scope,
          });
        }
        const email = options.email?.trim().toLowerCase();
        if (email) {
          for (const entry of ADDRESS_PLAN) {
            const count = await ADDRESS_EXECUTORS[entry.id](tx, { organisationId: scope.organisationId, email });
            lines.push({
              store: "postgres",
              target: `${entry.table}.${entry.column}`,
              action: entry.treatment === "delete_rows" ? "delete_rows" : "anonymise_rows",
              itemCount: count,
              outcome: "success",
              detail: `${entry.scope} (by address)`,
            });
          }
        }
        return lines;
      },
      // Prisma's default is 5 s; the platform allows 120 s.
      { maxWait: 10_000, timeout: 100_000 },
    );
  } catch (error) {
    console.error("[platform/delete-member] transaction failed:", error);
    return result([
      {
        store: "postgres",
        target: "all person columns",
        action: "delete_rows",
        itemCount: null,
        outcome: "failed",
        detail: "transaction rolled back, nothing was erased",
      },
    ]);
  }

  // No `withAccessTx`, so nothing follows by itself. The erasure stands either way and the night
  // takes the rest, but until The Brain has forgotten this door does not say "done".
  const left = await stillInTheBrain(scope, marked);

  // Nothing touched anywhere: this Lab never saw the person (or an earlier
  // run already erased them). Idempotent answer: everything skipped.
  if (items.every((item) => item.itemCount === 0)) {
    return result([...planItems("skipped", UNKNOWN), ...(left === null ? [] : [left])]);
  }

  items.push(...files, ...(left === null ? [] : [left]));
  const summary = items
    .map((item) => `${item.target}=${item.itemCount ?? "?"}`)
    .join(" ");
  console.info(
    `[platform/delete-member] organisation ${scope.organisationId} run ${runId}: ${summary}`,
  );
  return result(items);
}

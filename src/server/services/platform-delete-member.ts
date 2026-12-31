import "server-only";

import type { Prisma } from "@prisma/client";

import { brainFollowers } from "@/lib/access/hooks";
import { forgetErased } from "@/lib/access/brain-follow";
import { keyOf, markForBrain, markThing, mayHaveWritten, withAddresses } from "@/lib/access/brain-marks";
import {
  containersOf,
  dateWhatWaits,
  eraseNeverShared,
  eraseOutsideFirst,
  forQuestions,
  handOver,
  neverShared,
  privateAccountsOf,
  settleInBatches,
  type ForgetFirst,
  type Judged,
  type Settled,
  type Waiting,
} from "@/lib/access/hand-over";
import { endedByPause, jobMayRun } from "@/lib/access/jobs-wait";
import { assertWritesOpen, writesClosed } from "@/lib/access/maintenance";
import { ownedBy } from "@/lib/access/owned-by";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import {
  AccessUnavailableError,
  askSoleUses,
  eraseByNight,
  eraseThing,
  fromPrisma,
  hasOutsideErase,
  isUuid,
  personDeletion,
  type SqlExecutor,
  type SystemCaller,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { EDGE_FAILURES, forgetMemory, forgetMemoryMany, type ForgetManyOutcome, type ForgetWhy } from "@/lib/platform/memory";
import { revokeCompanyKeysMadeBy } from "@/server/access/keys-without-maker";
import { accessLog, askableProducts, otherProducts } from "@/server/access/sources";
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
 * The erasing goes through the shared package, which has the last word (contract
 * 24z.39, decided by the company owner, 29 Dec 2026): private, never shared things
 * are erased, and only shared things are handed on. Two kinds count as shared
 * although nobody else is on their list: what something others can use works with,
 * and what the law keeps. A schedule or data of outsiders hands nothing over.
 *
 * WHAT NOBODY CAN PROVE PRIVATE WAITS: its history is not known, or nobody can say
 * who else can use what works with it. It goes into the trash with a date in 30
 * days, and until then the deletion is not done. The answer says how many wait and
 * until when, and the platform asks again. The date needs a transaction that
 * commits, so `dateWhatWaits` runs before the one of the deletion, which is only
 * opened when nothing waits. It also comes before the memory in The Brain is
 * forgotten: a failure there must not keep the 30 days from starting, and only
 * what `dateWhatWaits` says goes for certain is forgotten. With more things than
 * AT_ONCE the same happens batch by batch, inside the time a run has.
 *
 * The person's own outside account that nobody else can use today is never handed
 * over either (18.1, 24z.16): when the package does not erase it, the deletion is
 * not done, and the account gets the date from which the nightly job erases it
 * (24z.18 e). A type without `retention` or `offboardingFacts` stops the whole
 * deletion, because nobody may guess.
 *
 * ONE transaction, all of it or nothing, with three exceptions that go before it:
 *  - the dates of what waits, see above;
 *  - a type with a step outside (`outsideErase`): its private things one by one
 *    (24y.5);
 *  - a person with more private things than AT_ONCE: all of his things in small
 *    transactions (`settleInBatches`). In one they would hit its time limit, roll
 *    back, and every repeat would end the same way.
 * The last two together have one minute. What is left then is "failed", with the number of
 * what is gone, and the platform asks again.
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
    scope: "never shared, nor the note it follows (visible to nobody else), unless it has to stay",
  },
  {
    id: "note_sections_shared",
    table: "note_sections",
    column: "ownerUserId",
    treatment: "reassign",
    scope: "ever shared, itself or through the note it follows, or has to stay, owner set to the successor",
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
    scope: "never shared, nor anything inside (visible to nobody else), unless it has to stay, with its rows on the lists",
  },
  {
    id: "notes_shared",
    table: "notes",
    column: "ownerUserId",
    treatment: "reassign",
    scope: "ever shared, or with a section inside that was shared or is somebody else's, or has to stay, owner set to the successor",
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
    scope: "kind WORKER (belongs to the organisation), revoked while active, creator set to NULL",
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
  /**
   * What works with his things in other products and only he can use, asked before the transaction. The
   * answer of `askSoleUses` unchanged: an entry `unknown:cap:…` says that the product does not know it, and
   * a name that is missing has no answer yet, so its thing waits, also after its 30 days.
   * `undefined` = nobody was asked.
   */
  soleUses?: readonly string[];
}

/** The rows a statement changed, and what else its line has to say. */
interface Counted {
  count: number;
  also: string;
}

type PersonExecutor = (
  tx: Prisma.TransactionClient,
  scope: PersonScope,
) => Promise<number | Counted>;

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
  notes_private: (tx, { organisationId, userId, soleUses }) =>
    eraseNeverShared(fromPrisma(tx), { organisationId, type: "note", userId }, soleUses),
  notes_shared: (tx, { organisationId, userId, toUserId, soleUses }) =>
    handOver(fromPrisma(tx), { organisationId, type: "note", fromUserId: userId, toUserId, everSharedOnly: true, soleUses }),
  notes_created_by: async (tx, { organisationId, userId }) =>
    (await tx.note.updateMany({ where: { organisationId, createdBy: ci(userId) }, data: { createdBy: null } })).count,
  notes_deleted_by: async (tx, { organisationId, userId }) =>
    (await tx.note.updateMany({ where: { organisationId, deletedBy: ci(userId) }, data: { deletedBy: null } })).count,
  note_sections_private: (tx, { organisationId, userId, soleUses }) =>
    eraseNeverShared(fromPrisma(tx), { organisationId, type: "note_section", userId }, soleUses),
  note_sections_shared: (tx, { organisationId, userId, toUserId, soleUses }) =>
    handOver(fromPrisma(tx), { organisationId, type: "note_section", fromUserId: userId, toUserId, everSharedOnly: true, soleUses }),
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
  api_keys_worker: async (tx, { organisationId, userId }) => {
    // First: once the maker is cleared, nobody can tell any more which keys were his.
    const revoked = await revokeCompanyKeysMadeBy(tx, { organisationId, userId });
    const { count } = await tx.apiKey.updateMany({
      where: { organisationId, createdByUserId: ci(userId), kind: "WORKER" },
      data: { createdByUserId: null },
    });
    return { count, also: `revoked now: ${revoked}` };
  },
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

/** What is contained before what contains it: whether anybody saw a part is asked of its container. */
const typesInsideFirst = () =>
  (Object.keys(accessRegistry.types) as AccessType[]).sort(
    (a, b) => Number(accessRegistry.types[a].parent === undefined) - Number(accessRegistry.types[b].parent === undefined),
  );

const followed = (type: AccessType) => Object.hasOwn(brainFollowers, type);

/** The things of these types that nobody but the person ever saw. */
async function onlyHis(
  sql: SqlExecutor,
  { organisationId, userId }: PersonScope,
  types: readonly AccessType[],
): Promise<{ type: AccessType; refs: ThingRef[] }[]> {
  const his = [];
  for (const type of types) {
    const ids = await neverShared(sql, { organisationId, type, userId });
    if (ids.length > 0) his.push({ type, refs: ids.map((id) => ({ type, id, organisationId })) });
  }
  return his;
}

/** Those The Brain follows. */
const goingWithThePerson = (sql: SqlExecutor, scope: PersonScope) =>
  onlyHis(sql, scope, (Object.keys(accessRegistry.types) as AccessType[]).filter(followed));

/**
 * Works a thing of another product with one of these, and can nobody but the
 * person use it? Asks the network, so before every transaction. In a Lab without
 * `products` (src/server/access/sources.ts) nobody can be asked, and what another
 * product works with waits for its night.
 *
 * Also about what a part takes its list from, with everything in it: whether the
 * part stays is judged by that (`stayInside` in hand-over.ts). A use nobody asked
 * about, or a product that cannot say (`null`), makes the thing wait until there is an answer.
 *
 * Throws `AccessUnavailableError` when a product does not answer. That decides
 * nothing: the deletion is not done, and the next one asks again.
 */
async function askWhoUsesThem(scope: PersonScope): Promise<readonly string[] | undefined> {
  const products = otherProducts();
  if (products === null) return undefined;
  const sql = fromPrisma(db);
  const his = await onlyHis(sql, scope, typesInsideFirst());
  if (his.length === 0) return undefined;
  const asked = new Map<string, { type: string; id: string }>();
  const ask = (type: string, id: string) => asked.set(`${type}/${id}`, { type, id });
  for (const { type, refs } of his) {
    for (const { id } of refs) ask(type, id);
    const { parent } = accessRegistry.types[type];
    if (parent === undefined) continue;
    for (const { container } of await containersOf(sql, type, refs.map(({ id }) => id))) ask(parent.type, container);
  }
  const things = [...asked.values()];
  return askSoleUses({
    transaction: (work) => work(sql),
    registry: accessRegistry,
    organisationId: scope.organisationId.toLowerCase(),
    userId: scope.userId.toLowerCase(),
    things,
    products,
    log: accessLog,
  });
}

/** Why nothing is decided. Keys of products only, no id. One this Lab cannot ask stays silent until somebody adds it. */
function whoIsSilent({ products = [] }: AccessUnavailableError): string {
  const [silent, unknown] = [true, false].map((known) => products.filter((key) => askableProducts.includes(key) === known));
  const named = (keys: readonly string[] = []) => (keys.length === 0 ? "" : ` (${keys.join(", ")})`);
  return [
    ...(silent?.length || !unknown?.length
      ? [`another product did not say who else can use what works with his things${named(silent)}, ask again in a few minutes`]
      : []),
    ...(unknown?.length
      ? [
          `another product did not say who else can use what works with his things${named(unknown)}, and this Lab cannot ask it: somebody has to add it to USING_PRODUCTS, asking again before that changes nothing`,
        ]
      : []),
  ].join("; ");
}

/** So many things of one person go in the one transaction. With more of them they go before it, in small steps. */
const AT_ONCE = 200;

/** How many things the person owns, of every type, in any spelling of the two ids. */
async function thingsOwned(sql: SqlExecutor, { organisationId, userId }: PersonScope): Promise<number> {
  let count = 0;
  for (const type of Object.keys(accessRegistry.types) as AccessType[]) {
    const rows = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "${accessRegistry.types[type].table}" t WHERE ${ownedBy(type, "t")}`,
      [organisationId.toLowerCase(), userId.toLowerCase()],
    );
    count += rows[0]?.n ?? 0;
  }
  return count;
}

/** Everything he owns counts, shared or not: each of them is erased or handed over. */
const hasVeryMany = async (scope: PersonScope): Promise<boolean> => (await thingsOwned(fromPrisma(db), scope)) > AT_ONCE;

/** Neither erased nor handed over, and nobody said why. "Done" would leave the person in the row for good. */
class StillOwnedError extends Error {
  override readonly name = "StillOwnedError";
  constructor(count: number) {
    super(`${count === 1 ? "1 thing still belongs" : `${count} things still belong`} to the person after the hand-over, somebody has to look`);
  }
}

/** As long as this everything that goes before the transaction, all types together. The platform waits two minutes. */
const BEFORE_THE_DELETION_MS = 60_000;

/** The owner column of a type as the plan names it: table and column in the database. */
const ownerColumn = (type: AccessType): string => {
  const { table, columns } = accessRegistry.types[type];
  return `${table}.${columns.ownerUserId}`;
};

/** Rows of one type that went, or did not go, before the transaction. */
const goneBefore = (type: AccessType, itemCount: number, open: string | null): DeletionItem => ({
  store: "postgres",
  target: ownerColumn(type),
  action: "delete_rows",
  itemCount,
  outcome: open === null ? "success" : "failed",
  detail:
    open === null
      ? "never shared, erased one by one together with what lies outside of this Lab"
      : `${itemCount} are erased, the rest is not (${open}), ask again in a few minutes`,
});

/** What went in small steps, one line for each type and what happened to it. */
const inSteps = (settled: readonly Settled[]): DeletionItem[] => {
  const line = (type: AccessType, action: "delete_rows" | "reassign_rows", itemCount: number, detail: string): DeletionItem => ({
    store: "postgres",
    target: ownerColumn(type),
    action,
    itemCount,
    outcome: "success",
    detail: `${detail}, in small steps because there were so many`,
  });
  return settled.flatMap(({ type, erased, handedOver }) => [
    ...(erased > 0 ? [line(type, "delete_rows", erased, "never shared, erased")] : []),
    ...(handedOver > 0 ? [line(type, "reassign_rows", handedOver, "ever shared, or has to stay, owner set to the successor")] : []),
  ]);
};

/**
 * Types with a step outside, before the transaction (contract 24y.5). A failed
 * item stops the run: nothing that others saw is handed over while something of
 * the person that nobody else ever saw is still there. The types that went
 * before stay erased. `forgetFirst` stands for very many things: The Brain forgets
 * batch by batch, and what has to stay goes to the successor on the way, or a run
 * would never get past it.
 *
 * What waits for its night is no failed item and stops nothing here: the other
 * types would get their dates only weeks later. It comes back as `waits`.
 */
async function eraseWhatLiesOutside(scope: PersonScope, until: number, forgetFirst: ForgetFirst | null): Promise<WentBefore> {
  const items: DeletionItem[] = [];
  const waiting = new Map<string, Date>();
  const { organisationId, userId, toUserId, soleUses } = scope;
  for (const type of typesInsideFirst()) {
    if (!hasOutsideErase(accessRegistry, type)) continue;
    const { erased, settled, open, waits } = await eraseOutsideFirst(
      { organisationId, type, userId },
      { soleUses, log: accessLog, until, ...(forgetFirst === null ? {} : { toUserId, forgetFirst }) },
    );
    for (const [key, night] of waits) waiting.set(key, night);
    const why = open.length === waits.size ? null : [...new Set(open)].join(", ");
    if (erased > 0 || why !== null) items.push(goneBefore(type, erased, why));
    items.push(...inSteps(settled));
    if (why !== null) break;
  }
  return { items, waits: waiting };
}

/** Somebody with very many things: they go before the transaction, and a run that ends early is not lost. */
async function settleManyFirst(scope: PersonScope, until: number, forgetFirst: ForgetFirst | null): Promise<WentBefore> {
  if (forgetFirst === null) return { items: [], waits: new Map() };
  const { settled, open, waits } = await settleInBatches({ ...scope, types: typesInsideFirst(), until, log: accessLog, forgetFirst });
  return {
    waits,
    items: [
      ...inSteps(settled),
      ...(open === null || (open === "ERASE_LATER" && waits.size > 0)
        ? []
        : [
            {
              store: "postgres",
              target: "all person columns",
              action: "delete_rows",
              itemCount: null,
              outcome: "failed" as const,
              detail: `not everything is done yet (${open}), ask again in a few minutes`,
            },
          ]),
    ],
  };
}

/** What a step before the transaction did, and what it found that has to wait for its night. */
interface WentBefore {
  items: DeletionItem[];
  waits: Waiting;
}

/** How many wait and until which day. No name and no id. */
function theyWait(waits: Waiting): string {
  const last = new Date(Math.max(...[...waits.values()].map((night) => night.getTime())));
  const many = waits.size === 1 ? "1 private thing of the person waits" : `${waits.size} private things of the person wait`;
  // Only what nobody has answered yet waits after its date, and asking again may not help by itself.
  const over = [...waits.values()].filter((night) => night.getTime() <= Date.now()).length;
  const stuck =
    over === 0
      ? ""
      : `; for ${over} of them that day is over, and another product still has to say who else can use what works with it: if this does not end by itself, somebody has to look (the product does not answer, or this Lab says NO_OTHER_PRODUCTS although a row names one)`;
  return `${many} for the nightly job until ${last.toISOString().slice(0, 10)}, because nobody can prove that nobody else worked with it; ask again every day until this is done, also after that day${stuck}`;
}

/** The same lines, and the first one that failed also says what waits: whoever reads it hears both. */
function andWhatWaits(items: DeletionItem[], waits: Waiting): DeletionItem[] {
  const at = items.findIndex(({ outcome }) => outcome === "failed");
  if (waits.size === 0 || at < 0) return items;
  return items.map((item, index) => (index === at ? { ...item, detail: `${item.detail ?? "not done"}; ${theyWait(waits)}` } : item));
}

/** So many addresses, or starts of addresses, are asked for at the same time. */
const FORGET_AT_ONCE = 8;

/**
 * Single addresses, then everything under the starts of addresses. When The Brain
 * itself is not to be reached, or an address failed before the starts, the rest
 * waits for the next run. Thousands of addresses take minutes, so every group asks
 * whether the writes are open. `paused`: they are closed, and the rest was not
 * sent. The next run asks for all of them once more, which changes nothing.
 */
async function forgetAll(
  organisationId: string,
  addresses: readonly string[],
  prefixes: readonly string[],
  why: ForgetWhy,
): Promise<ForgetManyOutcome & { paused: boolean }> {
  const outcome: ForgetManyOutcome & { paused: boolean } = {
    deleted: 0,
    failed: [],
    refused: [],
    notConfigured: null,
    paused: false,
  };
  for (let at = 0; at < addresses.length; at += FORGET_AT_ONCE) {
    if (outcome.notConfigured !== null || outcome.failed.some(({ code }) => EDGE_FAILURES.includes(code))) break;
    if (!(await jobMayRun(organisationId))) return { ...outcome, paused: true };
    const group = await forgetMemoryMany(organisationId, addresses.slice(at, at + FORGET_AT_ONCE), why);
    outcome.deleted += group.deleted;
    outcome.failed.push(...group.failed);
    outcome.refused.push(...group.refused);
    outcome.notConfigured = group.notConfigured;
  }
  for (let at = 0; at < prefixes.length; at += FORGET_AT_ONCE) {
    if (outcome.failed.length > 0 || outcome.notConfigured !== null) break;
    if (!(await jobMayRun(organisationId))) return { ...outcome, paused: true };
    await Promise.all(
      prefixes.slice(at, at + FORGET_AT_ONCE).map(async (sourceRefPrefix) => {
        const one = await forgetMemory(organisationId, { sourceRefPrefix }, why);
        if (one.status === "forgotten") outcome.deleted += one.deleted;
        else if (one.status === "not_configured") outcome.notConfigured = one.detail;
        else if (one.status === "refused") outcome.refused.push({ sourceRef: sourceRefPrefix, code: one.code });
        else outcome.failed.push({ sourceRef: sourceRefPrefix, code: one.code });
      }),
    );
  }
  return outcome;
}

/**
 * Data outside the database that belongs only to this person (avatar,
 * uploads). Runs BEFORE the transaction: a failure here returns one failed
 * item and leaves the database untouched, so the platform's next run still
 * finds every id. The template has one such store: what the Lab wrote into The
 * Brain for the things of the person that are erased now (`going`), of every type
 * with a follower (src/lib/access/hooks.ts), with the parts that go with them. A
 * mark alone would let this door answer "erased" while the text still lies there.
 * What goes to the successor stays, and so do its entries. What waits is forgotten
 * through the mark of its `onHidden`.
 *
 * Not configured is "nothing there" only for types that never wrote (`neverWrote`,
 * src/lib/access/hooks.ts). For every other one a setting got lost and nobody can
 * forget, also when the Lab writes no more: then the item is failed.
 *
 * `paused`: the writes closed on the way, so not every address was asked for and
 * the run must not go on, also if they open again a moment later.
 */
async function erasePersonalFiles(
  scope: PersonScope,
  going: readonly ThingRef[],
): Promise<{ items: DeletionItem[]; paused: boolean }> {
  const items: DeletionItem[] = [];
  const sql = fromPrisma(db);
  for (const type of (Object.keys(accessRegistry.types) as AccessType[]).filter(followed)) {
    const refs = going.filter((ref) => ref.type === type);
    if (refs.length === 0) continue;
    const target = `memory ${type}:* (private ${accessRegistry.types[type].table})`;
    const addresses = new Set<string>();
    const prefixes = new Set<string>();
    let mayLieThere = false;
    let refused = false;
    for (const ref of refs)
      for (const one of await withAddresses(sql, brainFollowers, ref)) {
        for (const address of one.addresses) addresses.add(address);
        for (const prefix of one.prefixes) prefixes.add(prefix);
        if (one.badPrefix !== null && !refused) {
          refused = true;
          console.error(`[platform/delete-member] prefix=refused ref=${one.ref.type}:${one.ref.id} prefix=${one.badPrefix}`);
        }
        mayLieThere ||= mayHaveWritten(brainFollowers[one.ref.type]);
      }
    // Before the first request: such a start would delete the entries of a neighbour, and without it something stays.
    if (refused) {
      items.push(notForgotten(target, "The Lab named a start of addresses that reaches further than the thing (BAD_PREFIX), so nothing was forgotten"));
      continue;
    }
    // Not `leaver_private`: that word is for what is gone for certain, and the rows are still there. Something
    // may be shared until the transaction, and then the thing goes to the successor (24z.39). For a Lab job
    // both words erase the same, and the mark writes a kept thing again.
    const outcome = await forgetAll(scope.organisationId, [...addresses], [...prefixes], { reason: "source_forbids" });
    if (outcome.paused) {
      if (outcome.deleted > 0)
        items.push(brainDeletionItem(`${target} in part`, { status: "forgotten", deleted: outcome.deleted }));
      return { items, paused: true };
    }
    if (outcome.failed.length > 0)
      items.push(brainDeletionItem(target, { status: "failed", code: outcome.failed[0].code, detail: "" }));
    else if (outcome.notConfigured !== null && mayLieThere)
      items.push(notForgotten(target, `${outcome.notConfigured} This Lab may have written there, so nothing was erased.`));
    else if (outcome.notConfigured !== null)
      items.push(brainDeletionItem(target, { status: "not_configured", detail: outcome.notConfigured }));
    else if (outcome.refused.length > 0)
      items.push(brainDeletionItem(target, { status: "refused", code: outcome.refused[0].code, detail: "" }));
    else items.push(brainDeletionItem(target, { status: "forgotten", deleted: outcome.deleted }));
  }
  return { items, paused: false };
}

/** One line for each store and what happened there, however many batches it took. */
function addedUp(items: readonly DeletionItem[]): DeletionItem[] {
  const lines: DeletionItem[] = [];
  for (const item of items) {
    const at = lines.findIndex(
      (line) => line.target === item.target && line.outcome === item.outcome && line.detail === item.detail,
    );
    const line = lines[at];
    if (line === undefined) lines.push(item);
    else if (line.itemCount !== null && item.itemCount !== null) lines[at] = { ...line, itemCount: line.itemCount + item.itemCount };
  }
  return lines;
}

/** Which of these things have a row, by `keyOf`. */
async function thereAmong(sql: SqlExecutor, refs: readonly ThingRef[]): Promise<ReadonlySet<string>> {
  const there = new Set<string>();
  for (const type of new Set(refs.map((ref) => ref.type))) {
    if (!Object.hasOwn(accessRegistry.types, type)) continue;
    const { table, columns, idType } = accessRegistry.types[type as AccessType];
    const rows = await sql.query<{ id: string }>(
      `SELECT "${columns.id}"::text AS id FROM "${table}" WHERE "${columns.id}" = ANY($1::text[]${idType === "uuid" ? "::uuid[]" : ""})`,
      [refs.filter((ref) => ref.type === type).map(({ id }) => id)],
    );
    for (const { id } of rows) there.add(keyOf({ type, id, organisationId: "" }));
  }
  return there;
}

/**
 * The same things once more, inside the transaction that erases them: something
 * may have been written there since, and what is made from them has to follow.
 * `before`: which of the marked ones had a row at that moment.
 */
async function markWhatGoes(
  sql: SqlExecutor,
  scope: PersonScope,
): Promise<{ marked: ThingRef[]; before: ReadonlySet<string> }> {
  const marked: ThingRef[] = [];
  for (const { refs } of await goingWithThePerson(sql, scope))
    for (const ref of refs) marked.push(...(await markThing(sql, brainFollowers, ref)));
  return { marked, before: await thereAmong(sql, marked) };
}

/**
 * At the end of that transaction: the marks of what it erased say `leaver_private`
 * (contract 24z.23 e). Only now is it certain. A private thing that has to stay
 * went to the successor, and what is made from one may be somebody else's: their
 * marks must not hold this word, or it would be sent when they are deleted later.
 * Nobody else can have erased one of them since `before`: the mark is locked.
 */
async function sayWhatWent(sql: SqlExecutor, marked: readonly ThingRef[], before: ReadonlySet<string>): Promise<void> {
  const after = await thereAmong(sql, marked);
  const went = new Map(marked.map((ref) => [keyOf(ref), ref]));
  for (const [key, ref] of went)
    if (before.has(key) && !after.has(key)) await markForBrain(sql, ref, [], { reason: "leaver_private" });
}

/** Refusals of the package that no later run of this door can end by itself. Codes of `hand-over.ts` and the package. */
const ACCOUNT_STAYS = /\b(PRIVATE_ACCOUNT_\w+|CONTAINS_OTHER_OWNERS|RETENTION_MISSING|FACTS_MISSING)\b/;

/** Carries the answer out of a transaction that is always taken back. */
class Asked extends Error {
  constructor(readonly answer: unknown) {
    super("asked");
  }
}

/**
 * Does something in this outside account have to stay, because the law keeps it or
 * something others can use works with it? The nightly job does not ask that about an
 * account: it erases one that has a date. So the shared package is asked to erase now, in a
 * transaction that is always taken back, and with a registry that calls no hook
 * (`forQuestions`).
 *
 * It names "was shared once" first and would hide the rest behind it. So for the
 * length of the question neither the account nor a part of it was ever shared.
 * An account that lies in something else holds no parts, and nothing stays in it.
 */
async function holdsWhatStays(ref: ThingRef, userId: string): Promise<boolean> {
  const inside = Object.values(accessRegistry.types).filter(({ parent }) => parent?.type === ref.type);
  const { table, columns } = accessRegistry.types[ref.type as AccessType];
  const caller: SystemCaller = { system: true, organisationId: ref.organisationId, service: "person-deletion" };
  try {
    await db.$transaction(
      async (tx) => {
        const sql = fromPrisma(tx);
        await sql.query(`UPDATE "${table}" SET "${columns.firstSharedAt}" = NULL WHERE "${columns.id}"::text = $1 RETURNING 1`, [
          ref.id,
        ]);
        for (const part of inside)
          await sql.query(
            `UPDATE "${part.table}" SET "${part.columns.firstSharedAt}" = NULL WHERE "${part.parent?.column}"::text = $1 RETURNING 1`,
            [ref.id],
          );
        await eraseThing({
          ref,
          caller,
          reason: "person-erased",
          userId: userId.toLowerCase(),
          registry: forQuestions(accessRegistry),
          // Nobody is asked. What only another product could say is doubt here, and `eraseByNight` holds back for it.
          products: null,
          log: () => undefined,
          transaction: async (work) => {
            throw new Asked(await work(sql));
          },
        });
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  } catch (error) {
    if (!(error instanceof Asked)) throw error;
    const { answer } = error;
    return typeof answer === "object" && answer !== null && "code" in answer && answer.code === "MUST_KEEP";
  }
  throw new Error("The package erased without asking first.");
}

/**
 * After a run that a private outside account of the person stopped: each of his
 * accounts gets the date from which the nightly job erases it (contract 24z.18 e).
 * Without one it would stay for ever. It is never handed over, and a date that is
 * there stays. One that holds what has to stay gets none: somebody has to look.
 * In transactions of their own, because that of the deletion is
 * rolled back, and one for each, so that one that fails holds up no other.
 *
 * Answers what to say about it, with a day at most: no name, no id, no number.
 * It never throws: the deletion is "failed, ask again" either way, and the next
 * run sets the date that is missing.
 */
async function leaveToTheNight({ organisationId, userId, soleUses }: PersonScope): Promise<string> {
  let last: Date | null = null;
  let without = false;
  let failed = false;
  let paused = false;
  const notSet = (error: unknown) => {
    // No failure: the writes closed meanwhile, and whoever asks again after the opening gets the date.
    if (endedByPause(error)) {
      paused = true;
      return;
    }
    failed = true;
    console.error(
      `[platform/delete-member] account-date=failed organisation=${organisationId} reason=${error instanceof Error ? error.name : "unknown"}`,
    );
  };
  try {
    for (const ref of await privateAccountsOf(fromPrisma(db), { organisationId, userId }))
      try {
        await assertWritesOpen(organisationId);
        if (await holdsWhatStays(ref, userId)) {
          without = true;
          continue;
        }
        // The other products were asked in between.
        await assertWritesOpen(organisationId);
        const dated = await db.$transaction((tx) => eraseByNight(fromPrisma(tx), accessRegistry, { ref, userId, soleUses }), {
          maxWait: 10_000,
          timeout: 30_000,
        });
        if (dated === null) without = true;
        else if (last === null || dated.purgeAfter > last) last = dated.purgeAfter;
      } catch (error) {
        notSet(error);
        if (paused) break;
      }
  } catch (error) {
    notSet(error);
  }
  return [
    ...(last === null ? [] : [`; the nightly job erases it after ${last.toISOString().slice(0, 10)}`]),
    ...(without ? ["; an account can be given no date while something in it has to stay, somebody has to look"] : []),
    ...(failed ? ["; an account could not be given a date for the nightly job, ask again"] : []),
    ...(paused ? ["; changes are paused, so an account could not be given a date for the nightly job yet, ask again"] : []),
  ].join("");
}

/** The lines of what went before the transaction. One that a private account stopped also says when that goes. */
async function withTheNight(items: DeletionItem[], scope: PersonScope): Promise<DeletionItem[]> {
  const at = items.findIndex(({ outcome, detail }) => outcome === "failed" && ACCOUNT_STAYS.test(detail ?? ""));
  if (at < 0) return items;
  const night = await leaveToTheNight(scope);
  return items.map((item, index) => (index === at ? { ...item, detail: `${item.detail}${night}` } : item));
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
  // What went before the transaction is gone for good, so "nothing was erased" is said only when it is true.
  const before: DeletionItem[] = [];
  let files: DeletionItem[] = [];
  const stopped = (why: string, night = "", waits: Pick<DeletionItem, "waitsFor" | "waitsUntil"> = {}): PersonDeletion => {
    const wentWell = (items: DeletionItem[]) => items.filter((item) => item.outcome === "success" && item.itemCount !== 0);
    const [forgotten, gone] = [wentWell(files), wentWell(before)];
    const erased = [
      ...(gone.length > 0 ? ["only what is listed here was erased"] : []),
      ...(forgotten.length > 0
        ? [`The Brain has already forgotten what it held of his private things (${forgotten.map(({ target }) => target).join(", ")})`]
        : []),
    ];
    return result([
      ...gone,
      {
        store: "postgres",
        target: "all person columns",
        action: "delete_rows",
        itemCount: null,
        outcome: "failed",
        detail: `${why}, ${erased.length === 0 ? "nothing was erased" : erased.join(", ")}${night}`,
        ...waits,
      },
    ]);
  };
  const PAUSED = "changes are paused while the organisation moves to the access lists";
  if (await writesClosed(scope.organisationId)) return stopped(PAUSED);

  try {
    scope.soleUses = await askWhoUsesThem(scope);
  } catch (error) {
    if (!(error instanceof AccessUnavailableError)) throw error;
    return stopped(whoIsSilent(error), "", error.products?.length ? { waitsFor: error.products } : {});
  }

  /** Not done, and why. His accounts get their dates as well, or they would start their 30 days only after these. */
  const waitingFor = async (waits: Waiting): Promise<PersonDeletion> => {
    const night = await leaveToTheNight(scope);
    if (night !== "") return stopped(theyWait(waits), `; an outside account of the person waits as well${night}`);
    const nights = [...waits.values()].map((date) => date.getTime());
    const until = nights.every((date) => date > Date.now()) ? { waitsUntil: new Date(Math.max(...nights)).toISOString() } : {};
    return stopped(theyWait(waits), "", until);
  };
  /** All was taken back. With the reason where it is made of codes and numbers: any other error is not safe to repeat. */
  const takenBack = (error: unknown): PersonDeletion => {
    const why =
      error instanceof StillOwnedError || (error instanceof Error && error.name === "RefusedError") ? `${error.message}, ` : "";
    return stopped(`${why}transaction rolled back`);
  };
  /** Gives what has to wait its date, and says what goes. `stop` = that failed, and this is the answer. */
  const datesFirst = async (until?: number): Promise<Judged | { stop: PersonDeletion }> => {
    try {
      return await dateWhatWaits(scope, typesInsideFirst(), scope.soleUses, until);
    } catch (error) {
      if (endedByPause(error)) return { stop: stopped(PAUSED) };
      console.error("[platform/delete-member] the dates of what waits failed:", error);
      return { stop: takenBack(error) };
    }
  };

  // It asks every type, so one that is declared wrong stops the run by its name before anything is touched.
  const veryMany = await hasVeryMany(scope);
  const waits = new Map<string, Date>();
  if (!veryMany) {
    // Before anything outside of this database: when The Brain is down the 30 days start all the same, and
    // only what goes for certain is forgotten there.
    const judged = await datesFirst();
    if ("stop" in judged) return judged.stop;
    if (judged.waits.size > 0) return waitingFor(judged.waits);

    const personal = await erasePersonalFiles(scope, judged.going);
    files = personal.items;
    if (personal.paused) return stopped(PAUSED);
    if (files.some((item) => item.outcome === "failed")) return result(files);
    // That step can take long, so the question is asked again.
    if (await writesClosed(scope.organisationId)) return stopped(PAUSED);
  }

  /**
   * With very many things all of this happens batch by batch: dates, The Brain, the rows. Judged all at
   * once they would take longer than the platform waits, in every run anew.
   */
  const forgetFirst: ForgetFirst = async (going) => {
    const { items, paused } = await erasePersonalFiles(scope, going);
    files = addedUp([...files, ...items]);
    if (paused) return "PAUSED";
    return items.some((item) => item.outcome === "failed") ? "NOT_FORGOTTEN" : null;
  };
  const until = Date.now() + BEFORE_THE_DELETION_MS;
  for (const step of [eraseWhatLiesOutside, settleManyFirst]) {
    const went = await step(scope, until, veryMany ? forgetFirst : null);
    before.push(...went.items);
    for (const [key, night] of went.waits) waits.set(key, night);
    if (before.some((item) => item.outcome === "failed")) {
      // Whatever stopped it, the 30 days of the others start all the same, as far as the time goes.
      const rest = veryMany ? await datesFirst(until) : null;
      if (rest !== null && !("stop" in rest)) for (const [key, night] of rest.waits) waits.set(key, night);
      return result([...files, ...(await withTheNight(andWhatWaits(before, waits), scope))]);
    }
  }
  if (waits.size > 0) return waitingFor(waits);
  if (await writesClosed(scope.organisationId)) return stopped(PAUSED);

  let items: DeletionItem[];
  let marked: ThingRef[] = [];
  try {
    items = await db.$transaction(
      async (tx) => {
        const lines: DeletionItem[] = [];
        const sql = fromPrisma(tx);
        const going = await markWhatGoes(sql, scope);
        marked = going.marked;
        for (const entry of PERSON_PLAN) {
          if (entry.treatment === "not_personal") continue;
          const done = await PERSON_EXECUTORS[entry.id](tx, scope);
          const { count, also } = typeof done === "number" ? { count: done, also: null } : done;
          lines.push({
            store: "postgres",
            target: `${entry.table}.${entry.column}`,
            action: ACTION[entry.treatment],
            itemCount: count,
            outcome: "success",
            detail: also === null ? entry.scope : `${entry.scope}; ${also}`,
          });
        }
        const left = await thingsOwned(sql, scope);
        if (left > 0) throw new StillOwnedError(left);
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
        await sayWhatWent(sql, marked, going.before);
        // This can take more than a minute. Closed meanwhile, all of it rolls back.
        await assertWritesOpen(scope.organisationId);
        return lines;
      },
      // Prisma's default is 5 s; the platform allows 120 s.
      { maxWait: 10_000, timeout: 100_000 },
    );
  } catch (error) {
    if (endedByPause(error)) return stopped(PAUSED);
    // Something came up since the dates were given. Its date rolled back with the rest, so it gets it now.
    if (error instanceof Error && error.name === "WaitsForTheNightError") {
      const again = await datesFirst(veryMany ? until : undefined);
      if ("stop" in again) return again.stop;
      return again.waits.size > 0 ? waitingFor(again.waits) : takenBack(error);
    }
    console.error("[platform/delete-member] transaction failed:", error);
    // By its name: only then the message is made of codes.
    const account = error instanceof Error && error.name === "PrivateAccountError";
    if (!account) return takenBack(error);
    const night = await leaveToTheNight(scope);
    return stopped(
      `an outside account of the person can neither be erased nor handed over (${error.message}), transaction rolled back`,
      night,
    );
  }
  items.unshift(...before);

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

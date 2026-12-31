/**
 * The one write function (SPEC-access-core 10.5, 11.2, 14). Nothing else writes the access
 * fields of a thing or the tables behind them.
 *
 * Every operation runs in the caller's transaction and in the same order: lock the parent, lock
 * the thing, check on the locked rows, write the difference of the entries, write the thing,
 * write the events, call the hooks. A refusal comes back as `{ ok: false }` before anything was
 * written. A mistake of the calling code throws, and then the transaction has to be rolled back.
 *
 * No function here asks another service. What must be asked (principals, other products'
 * consents) comes in.
 */
import {
  AS_SOURCE,
  ENTRY_CONSENT,
  NOBODY_ASKED,
  asLive,
  askConsent,
  circleOf,
  consentGaps,
  consentPlace,
  endConsents,
  endNobodyAsked,
  formerSources,
  giveConsent,
  isAsked,
  isNobodyAsked,
  listedPrincipals,
  loadConsents,
  loadConsentsOf,
  markLeft,
  needsEntryConsent,
  noteNobodyAsked,
  placeOfRow,
  placesStillFilled,
  sortedCircle,
  sourcePlaces,
  usingPrincipal,
  widensScope,
  wholeCircleMayUse,
  worksAlone,
  type ConsentChange,
  type Place,
} from "./consents";
import {
  idParam,
  isPersonId,
  isUuid,
  keptAmong,
  keptAtDepartureAmong,
  loadEntries,
  loadThing,
  loadThings,
  loadWaiting,
  lockThing,
  personalAmong,
  type LoadedThing,
} from "./executor";
import { quoteIdentifier } from "./filters";
import { accessKeysOf, asReleased, atRest, canPurge, canRestore, decodeEntry, levelOf, reaches } from "./levels";
import { requireEventThing } from "./notices";
import {
  checkRefusal,
  circleForCreate,
  compareLists,
  consentRequired,
  containerOf,
  entryEvents,
  gainedThroughParent,
  hasPeople,
  holdsBack,
  ownershipForCreate,
  packed,
  planAccessChange,
  releasedPair,
  unconfirmed,
  withList,
  type EntryChange,
  type EventMark,
  type ListState,
  type PlannedEvent,
} from "./patch";
import { P, countingPrincipals, parsePrincipal } from "./principals";
import { hasOutsideErase, isGroupWithoutPerson, placeOf, typeOf } from "./registry";
import { aroundThing, meansOthers, namesOf, notKnownThere, provenOthers, reachHere, usersOf } from "./using";
import {
  AccessUnavailableError,
  AccessUsageError,
  type AccessChange,
  type AccessConsent,
  type AccessEntry,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type ChangeContext,
  type ConsentEndReason,
  type EndConsentsOnReason,
  type EntryInput,
  type EntryOrigin,
  type EventVia,
  type JudgedThing,
  type Ownership,
  type PrincipalKind,
  type ProposedChange,
  type ReconcileAccessInput,
  type ReconcileAccessResult,
  type RegisteredType,
  type SqlExecutor,
  type StoredLevel,
  type SystemCaller,
  type ThingRef,
  type UsedByAnswer,
  type UsedThing,
  type WriteAccessInput,
  type WriteAccessResult,
} from "./types";

export { assertInTransaction, loadEntries, loadThing } from "./executor";
export { containerOf, mayChangeList } from "./patch";

/** 14: a thing its owner put into the trash, and a thing offboarding locked. */
const PURGE_AFTER_MS = 30 * 86_400_000;

const RANK: Readonly<Record<StoredLevel, number>> = { see: 1, use: 2, change: 3 };

type Op<K extends WriteAccessInput["op"]> = Extract<WriteAccessInput, { op: K }>;
type Refusal = Extract<WriteAccessResult, { ok: false }>;

function refuse(status: number, code: string, details?: Record<string, unknown>): Refusal {
  return { ok: false, status, code, ...(details === undefined ? {} : { details }) };
}

const NOT_FOUND = (): Refusal => refuse(404, "NOT_FOUND");
const CONFLICT = (): Refusal => refuse(409, "VERSION_CONFLICT");

function notAllowed(message: string): AccessUsageError {
  return new AccessUsageError("OPERATION_NOT_ALLOWED", message);
}

/* ------------------------------------------------------------------- what one save shares */

export interface Actor {
  personUserId: string | null;
  via: EventVia | null;
  keyId: string | null;
}

interface Save {
  tx: SqlExecutor;
  registry: AccessRegistry;
  declared: RegisteredType;
  ref: ThingRef;
  now: Date;
  actor: Actor;
  /** One per call: "all events of one save" (16.5). */
  batchId: string;
  eventIds: string[];
}

interface Locked extends Save {
  loaded: LoadedThing;
  thing: AccessThing;
  parent: AccessThing | null;
  entries: AccessEntry[];
}

function isSystem(caller: Caller | SystemCaller): caller is SystemCaller {
  return "system" in caller && caller.system === true;
}

/**
 * Who acted, for the protocol (6.2, columns `actor_user_id`, `via`, `key_id`). For the files of this
 * folder that write events: from the verified caller only. Not in the barrel.
 */
export function actorOf(registry: AccessRegistry, caller: Caller | SystemCaller): Actor {
  if (isSystem(caller)) {
    return { personUserId: caller.actorUserId ?? null, via: { svc: registry.productKey }, keyId: null };
  }
  let via: EventVia | null = null;
  if (caller.callerKind === "via" && caller.viaRef !== null) via = { ...caller.viaRef };
  if (caller.callerKind === "run" && caller.capabilityId !== null) via = { cap: caller.capabilityId };
  if (caller.callerKind === "service") {
    const job = caller.principals.map(parsePrincipal).find((principal) => principal?.kind === "svc");
    if (job?.productKey) via = { svc: job.productKey };
  }
  return { personUserId: caller.personUserId, via, keyId: caller.keyId };
}

/* -------------------------------------------------------------------------------- events */

async function insertEvents(save: Save, ref: ThingRef, events: readonly PlannedEvent[]): Promise<void> {
  if (events.length === 0) return;
  requireEventThing(ref);
  const ids = events.map(() => crypto.randomUUID() as string);
  await save.tx.query(
    `INSERT INTO access_events
       (id, organisation_id, object_type, object_id, action, actor_user_id, via, key_id,
        before, after, batch_id, created_at, next_attempt_at)
     SELECT e.id::uuid, $1, $2, $3, e.action, $4, NULLIF($5::text, 'null')::jsonb, $6,
            NULLIF(e.before, 'null')::jsonb, NULLIF(e.after, 'null')::jsonb,
            $7::text::uuid, $8::timestamptz, $8::timestamptz
       FROM unnest($9::text[], $10::text[], $11::text[], $12::text[]) AS e(id, action, before, after)
     RETURNING 1`,
    [
      ref.organisationId,
      ref.type,
      ref.id,
      save.actor.personUserId,
      JSON.stringify(save.actor.via),
      save.actor.keyId,
      save.batchId,
      save.now,
      ids,
      events.map((event) => event.action),
      events.map((event) => JSON.stringify(event.before ?? null)),
      events.map((event) => JSON.stringify(event.after ?? null)),
    ],
  );
  save.eventIds.push(...ids);
}

/** The events of one consent row (16.5). The circle is split over several when it is long. */
function consentEvents(change: ConsentChange): PlannedEvent[] {
  const { consent } = change;
  const facts = {
    consentId: consent.id,
    usedBy: consent.usedBy,
    slot: consent.slotOrKind,
    ...(change.reason === undefined ? {} : { reason: change.reason }),
    ...(change.kind === "asked" && consent.requestedLevel !== null ? { level: consent.requestedLevel } : {}),
  };
  const action =
    change.kind === "given"
      ? "access.consent_given"
      : change.kind === "ended"
        ? "access.consent_ended"
        : "access.requested";
  if (consent.circle.length === 0) return [{ action, before: null, after: { ...facts, circle: [] } }];
  return packed(consent.circle, (circle) => ({ action, before: null, after: { ...facts, circle } }));
}

/** Writes the events of consent changes to the used things they belong to, and tells their types. */
export async function recordConsentChanges(
  save: Pick<Save, "tx" | "registry" | "now" | "actor" | "batchId" | "eventIds">,
  changes: readonly ConsentChange[],
): Promise<void> {
  for (const change of changes) {
    // Nobody agreed, nobody asked: nothing to tell (24k.5).
    if (isNobodyAsked(change.consent)) continue;
    const { ref } = change.consent;
    const declared = Object.prototype.hasOwnProperty.call(save.registry.types, ref.type)
      ? typeOf(save.registry, ref.type)
      : undefined;
    await insertEvents(save as Save, ref, consentEvents(change));
    await declared?.hooks?.onConsentChanged?.(save.tx, change.consent);
  }
}

/** The shared part of a save for the consent functions, which lock nothing themselves. */
export function consentSave(
  tx: SqlExecutor,
  registry: AccessRegistry,
  caller: Caller | SystemCaller,
  now: Date,
): Pick<Save, "tx" | "registry" | "now" | "actor" | "batchId" | "eventIds"> {
  return { tx, registry, now, actor: actorOf(registry, caller), batchId: crypto.randomUUID(), eventIds: [] };
}

/**
 * Ends the open questions of a using thing about sources nothing in the slot is made from any more
 * (24k.7). Answers their ids. `named`: places the using thing names itself. `present`: its rows,
 * when they are loaded already. A thing whose owner said no counts as in the slot until somebody
 * takes it out, so a call about another slot ends nothing about its sources (24l.4).
 */
export async function endFormerSources(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { organisationId: string; usedBy: string; named?: readonly Place[]; present?: readonly AccessConsent[]; now?: Date | undefined },
): Promise<Set<string>> {
  const { organisationId, usedBy } = input;
  const present = input.present ?? (await loadConsentsOf(tx, organisationId, usedBy));
  if (!present.some((one) => one.asSource === true)) return new Set();
  const still = await placesStillFilled(tx, organisationId, usedBy);
  const former = await formerSources(tx, registry, organisationId, present, input.named, still);
  if (former.length === 0) return new Set();
  const save = consentSave(tx, registry, { system: true, service: "consent", organisationId }, input.now ?? new Date());
  const changes = await endConsents(tx, former, "unused", null, save.now);
  await recordConsentChanges(save, changes);
  return new Set(changes.map(({ consent }) => consent.id));
}

/**
 * The same for every using thing of the organisation that waits for the owner of a source. Found by
 * these questions themselves: the thing made from the source may have no open or live row left, for
 * example because its owner said no.
 */
async function endAllFormerSources(tx: SqlExecutor, registry: AccessRegistry, organisationId: string, now?: Date): Promise<void> {
  const waiting = await tx.query<{ name: string }>(
    `SELECT DISTINCT used_by AS name FROM access_consents
      WHERE organisation_id = $1 AND given_at IS NULL AND ended_at IS NULL AND origin <> '${NOBODY_ASKED}'
        AND scope ->> '${AS_SOURCE}' = 'true' ORDER BY 1`,
    [organisationId],
  );
  for (const { name } of waiting) await endFormerSources(tx, registry, { organisationId, usedBy: name, now });
}

/**
 * To be called by a product when a thing is made from other sources than before, in the transaction
 * that changes them: open questions about a source it does not name any more end at once (24k.7).
 * Without the call they end when the using thing is checked or registered the next time.
 */
export async function sourcesChanged(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef, now?: Date): Promise<void> {
  await endAllFormerSources(tx, registry, ref.organisationId, now);
}

/* --------------------------------------------------------------------------- writing rows */

interface Marks {
  deletedAt: Date | null;
  deletedBy: string | null;
  lockedAt: Date | null;
  purgeAfter: Date | null;
}
const NO_MARKS: Marks = { deletedAt: null, deletedBy: null, lockedAt: null, purgeAfter: null };

interface Change {
  /** The whole list afterwards, `public` included. Missing = it stays. */
  entries?: ReadonlyMap<string, EntryInput & { origin?: EntryOrigin }>;
  /** Of the entries this save writes. */
  origin?: EntryOrigin;
  grantedBy?: string | null;
  owner?: { ownerUserId: string | null; managedBy: string | null };
  inherits?: boolean;
  /** A move: the new parent and its row. */
  moved?: { parentId: string | null; parent: AccessThing | null };
  marks?: Marks;
  /** 24m.6: the new text of the `heldColumn`, `null` = released. Missing = it stays. */
  held?: string | null;
  /** The keys are written again because the container was held or released. */
  rested?: true;
  /** Is the parent shared with anybody? For `firstSharedAt` of a thing that inherits (6.3). */
  parentShared?: boolean;
  /** The migration writes these itself and leaves the version at 1. */
  migrated?: { firstSharedAt: Date | null; privateHistory: "known" | "unknown" };
}

function placeholders(params: unknown[]): (value: unknown) => string {
  return (value) => `$${params.push(value)}`;
}

/**
 * Could anybody but its owner see this thing through the parent it leaves (24u.2)? While it is
 * inside, the parent answers that. Afterwards only its own row can.
 *
 * A parent that was shared once counts, also when it is private today: nobody can tell any more
 * whether the thing was inside at that time, and "never shared" is what things are erased by.
 */
async function seenThroughParent(at: Locked): Promise<boolean> {
  const { thing, parent } = at;
  if (parent === null) return false;
  const owned = thing.ownerUserId !== null || thing.managedBy !== null;
  const others = parent.ownerUserId !== thing.ownerUserId || parent.managedBy !== thing.managedBy;
  if (owned && others && (parent.ownerUserId !== null || parent.managedBy !== null)) return true;
  const above = await loadThing(at.tx, at.registry, parent);
  if (above !== null && above.firstSharedAt !== null) return true;
  return parent.held !== true && (await sharedParent(at, parent));
}

/** Steps 4 and 5 of 10.5: the difference of the entries, then the thing. Returns the version. */
async function store(at: Locked, change: Change): Promise<number> {
  const { tx, declared, ref, now, thing } = at;
  // Checked where every way to a new manager ends: creation, transfer, offboarding and the move (N26).
  // One that stands there already is not touched, so that the thing can still be handed over.
  if (change.owner !== undefined && isGroupWithoutPerson(at.registry, change.owner.managedBy)) {
    throw notAllowed("Keys and runs carry this group (groupsWithoutPerson), so it cannot manage a thing.");
  }
  const key = [ref.organisationId, ref.type, ref.id];
  const current = new Map(at.entries.map((entry) => [entry.principal, entry]));
  const next = change.entries ?? current;

  const gone = [...current.keys()].filter((principal) => !next.has(principal));
  if (gone.length > 0) {
    await tx.query(
      `DELETE FROM access_entries
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND principal = ANY($4::text[])
        RETURNING 1`,
      [...key, gone],
    );
  }
  const written = [...next.values()].filter((entry) => {
    const has = current.get(entry.principal);
    return has?.level !== entry.level || (change.migrated !== undefined && has.origin !== entry.origin);
  });
  if (written.length > 0) {
    await tx.query(
      `INSERT INTO access_entries
         (organisation_id, object_type, object_id, principal, level, granted_by, granted_at, origin)
       SELECT $1, $2, $3, e.principal, e.level, $4, $5::timestamptz, e.origin
         FROM unnest($6::text[], $7::text[], $8::text[]) AS e(principal, level, origin)
       ON CONFLICT (organisation_id, object_type, object_id, principal)
       DO UPDATE SET level = EXCLUDED.level, granted_by = EXCLUDED.granted_by,
                     granted_at = EXCLUDED.granted_at, origin = EXCLUDED.origin
       RETURNING 1`,
      [
        ...key,
        change.grantedBy ?? null,
        now,
        written.map((entry) => entry.principal),
        written.map((entry) => entry.level),
        written.map((entry) => (change.entries?.get(entry.principal)?.origin ?? change.origin ?? "person") as string),
      ],
    );
  }

  const owner = change.owner ?? { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy };
  const inherits = change.inherits ?? thing.inherits;
  const above = change.moved === undefined ? at.parent : change.moved.parent;
  const held = atRest({ ...((change.held === undefined ? thing.held === true : change.held !== null) ? { held: true } : {}) }, above);
  const keys = accessKeysOf({
    ...owner,
    entries: [...next.values()].map((entry) => ({ ...entry, grantedBy: null, grantedAt: now, origin: "person" })),
    held,
  });
  const version = change.migrated === undefined ? thing.accessVersion + 1 : thing.accessVersion;
  // Nobody was let in while it is at rest: the first time is its release (24m.6).
  const shared = !held && (hasPeople([...next.values()]) || (inherits && change.parentShared === true));
  const leaves = thing.inherits && change.migrated === undefined && (!inherits || change.moved !== undefined);
  const wasSeen = leaves && at.loaded.firstSharedAt === null && (await seenThroughParent(at));
  const firstSharedAt =
    change.migrated?.firstSharedAt ?? at.loaded.firstSharedAt ?? (shared || wasSeen ? now : null);

  const params: unknown[] = [];
  const bind = placeholders(params);
  const { columns } = declared;
  const set = (column: string, value: unknown, cast = ""): string =>
    `${quoteIdentifier(column)} = ${bind(value)}${cast}`;
  const assignments = [
    // Always both: an old row may hold an empty string, which names nobody (6.3).
    set(columns.ownerUserId, owner.ownerUserId),
    set(columns.managedBy, owner.managedBy),
    set(columns.inherits, inherits),
    set(columns.accessKeys, keys, "::text[]"),
    set(columns.accessVersion, version),
    set(columns.firstSharedAt, firstSharedAt),
  ];
  if (change.marks !== undefined) {
    assignments.push(
      set(columns.deletedAt, change.marks.deletedAt),
      set(columns.deletedBy, change.marks.deletedBy),
      set(columns.lockedAt, change.marks.lockedAt),
      set(columns.purgeAfter, change.marks.purgeAfter),
    );
  }
  if (change.held !== undefined) assignments.push(set(declared.heldColumn as string, change.held));
  if (change.migrated !== undefined) assignments.push(set(columns.privateHistory, change.migrated.privateHistory));
  if (change.moved !== undefined && declared.parent !== undefined) {
    assignments.push(set(declared.parent.column, change.moved.parentId));
  }
  const rows = await tx.query(
    `UPDATE ${quoteIdentifier(declared.table)} SET ${assignments.join(", ")}
      WHERE ${quoteIdentifier(columns.id)} = ${idParam(declared, bind(ref.id))} RETURNING 1`,
    params,
  );
  if (rows.length !== 1) throw new Error("The locked row of a thing was not there any more.");
  const list = [change.entries, change.owner, change.inherits, change.held, change.rested];
  if (list.some((part) => part !== undefined)) await followList(at);
  return version;
}

/**
 * Where nobody had to be asked for a thing of this product, the row holds everybody the using thing
 * is for (24k.5). That is this list, so it follows every change of it, also for what is contained
 * here and takes the list over.
 */
async function followList(at: Locked): Promise<void> {
  const { tx, registry, ref } = at;
  const users = new Map<string, { type: string; id: string }>();
  const itself = usingPrincipalOrNull(registry, ref);
  if (itself !== null) users.set(itself, ref);
  for (const { type, id } of await insideOf(tx, registry, ref)) {
    const name = usingPrincipalOrNull(registry, { ...ref, type, id });
    if (name !== null) users.set(name, { type, id });
  }
  const rows = await tx.query<{ name: string }>(
    `SELECT DISTINCT used_by AS name FROM access_consents
      WHERE organisation_id = $1 AND used_by = ANY($2::text[]) AND origin = '${NOBODY_ASKED}' AND ended_at IS NULL`,
    [ref.organisationId, [...users.keys()]],
  );
  for (const { name } of rows) {
    const { type, id } = users.get(name) as { type: string; id: string };
    const now = await loadThing(tx, registry, { type, id, organisationId: ref.organisationId });
    if (now === null) continue;
    const { thing, parent } = await loadReleasedPair(tx, now);
    await tx.query(
      `UPDATE access_consents SET circle = $3::text[]
        WHERE organisation_id = $1 AND used_by = $2 AND origin = '${NOBODY_ASKED}' AND ended_at IS NULL RETURNING 1`,
      [ref.organisationId, name, sortedCircle(listedPrincipals(thing, parent).keys())],
    );
  }
}

/** The contained things that work with others and take over the list of this one. */
async function insideOf(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef): Promise<Array<{ type: string; id: string }>> {
  const above = typeOf(registry, ref.type);
  const found: Array<{ type: string; id: string }> = [];
  for (const type of Object.values(registry.types)) {
    if (type.parent?.type !== ref.type || type.usedThings === undefined) continue;
    const rows = await tx.query<{ id: string }>(
      `SELECT ${quoteIdentifier(type.columns.id)}::text AS id FROM ${quoteIdentifier(type.table)}
        WHERE ${quoteIdentifier(type.parent.column)} = ${idParam(above, "$1")}
          AND ${quoteIdentifier(type.columns.inherits)} ORDER BY 1`,
      [ref.id],
    );
    found.push(...rows.map(({ id }) => ({ type: type.name, id })));
  }
  return found;
}

async function tellHooks(at: Pick<Save, "tx" | "declared" | "ref">, change: AccessChange): Promise<void> {
  const { hooks } = at.declared;
  if (change.narrower) await hooks?.onNarrowed?.(at.tx, at.ref);
  if (change.wider || change.narrower || change.ownerChanged || change.publicChanged) {
    await hooks?.onAccessChanged?.(at.tx, at.ref, change);
  }
}

function listOf(thing: AccessThing, entries: readonly EntryInput[]): ListState {
  return { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy, inherits: thing.inherits, entries };
}

/** The events of the difference between two lists, `public` on its own. */
function listEvents(
  before: readonly EntryInput[],
  after: ReadonlyMap<string, EntryInput>,
  reason?: string,
  mark: EventMark = {},
): PlannedEvent[] {
  const old = new Map(before.map((entry) => [entry.principal, entry.level]));
  const changes: EntryChange[] = [...new Set([...old.keys(), ...after.keys()])]
    .filter((principal) => principal !== P.public)
    .map((principal) => ({
      principal,
      before: old.get(principal) ?? null,
      after: after.get(principal)?.level ?? null,
      ...(reason === undefined ? {} : { reason }),
    }))
    .filter((change) => change.before !== change.after);
  return entryEvents(changes, mark);
}

/** What the events of a list say about the thing: written at rest, they told nobody anything (24m.6). */
function markOf(at: Pick<Locked, "thing" | "parent">): EventMark {
  return atRest(at.thing, at.parent) ? { held: true } : {};
}

/** This thing with its whole list, as it counts once it is released. For the checks of a widening. */
export async function loadReleased(tx: SqlExecutor, thing: AccessThing): Promise<AccessThing> {
  return thing.held === true ? asReleased(thing, await loadEntries(tx, thing)) : thing;
}

/**
 * The thing and its container for the question whom it is for: the whole list, also at rest. Its people
 * come in with the release, which asks nobody and tells no other product (24k.5, 24m.6).
 */
export async function loadReleasedPair(tx: SqlExecutor, { thing, parent }: Pick<LoadedThing, "thing" | "parent">): Promise<Pick<LoadedThing, "thing" | "parent">> {
  if (!atRest(thing, parent)) return { thing, parent };
  return { thing: asReleased(thing, await loadEntries(tx, thing)), parent: parent === null ? null : await loadReleased(tx, parent) };
}

function done(at: Pick<Save, "eventIds">, version: number, changed: boolean): Extract<WriteAccessResult, { ok: true }> {
  return { ok: true, version, changed, eventIds: at.eventIds, pending: [] };
}

function mapOf(entries: readonly EntryInput[]): Map<string, EntryInput> {
  return new Map(entries.map((entry) => [entry.principal, { principal: entry.principal, level: entry.level }]));
}

async function forget(at: Save, table: "access_pending_entries" | "access_blocked", principals: readonly string[]): Promise<void> {
  if (principals.length === 0) return;
  await at.tx.query(
    `DELETE FROM ${table}
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND principal = ANY($4::text[])
      RETURNING 1`,
    [at.ref.organisationId, at.ref.type, at.ref.id, [...principals]],
  );
}

/** "A person removed this": the product may not bring it back, ever (10.5). */
async function block(at: Save, principals: readonly string[]): Promise<void> {
  if (principals.length === 0) return;
  await at.tx.query(
    `INSERT INTO access_blocked (organisation_id, object_type, object_id, principal, blocked_by, blocked_at)
     SELECT $1, $2, $3, b.principal, $4, $5::timestamptz FROM unnest($6::text[]) AS b(principal)
     ON CONFLICT (organisation_id, object_type, object_id, principal) DO NOTHING RETURNING 1`,
    [at.ref.organisationId, at.ref.type, at.ref.id, at.actor.personUserId, at.now, [...principals]],
  );
}

/** Ends the consents behind `cap:` and `thing:` entries that are gone (12.3, the other direction). */
async function endEntryConsents(
  at: Save,
  principals: readonly string[],
  reason: "owner" | "unused" | "offboarded",
  openOnly = false,
): Promise<void> {
  for (const principal of principals.filter(needsEntryConsent)) {
    const present = await loadConsents(at.tx, at.ref, { usedBy: principal, slotOrKind: ENTRY_CONSENT });
    const ending = openOnly ? present.filter((consent) => consent.givenAt === null) : present;
    await recordConsentChanges(at, await endConsents(at.tx, ending, reason, at.actor.personUserId, at.now));
  }
}

/* ------------------------------------------------------------------- the product may say no */

const REFUSAL_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Who asks, as a copy: the product reads it and changes nothing with it. Nobody for a job (24x.15). */
function askedBy(caller: Caller | SystemCaller | null): ChangeContext["by"] {
  if (caller === null || isSystem(caller)) return null;
  const { callerKind, personUserId, humanPresent, principals } = caller;
  return { callerKind, personUserId, humanPresent, principals: [...principals] };
}

const DETAIL_KEY = /^[a-z][a-zA-Z0-9]{0,39}$/;
const DETAIL_KEYS = 8;
const DETAIL_TEXT = 200;

/**
 * The details of a refusal reach the person who tried the change, so they are only a few plain
 * values. A copy of them, or `null` for anything else: nothing of it is dropped or cut.
 */
function refusalDetails(sent: unknown): Record<string, unknown> | null {
  if (typeof sent !== "object" || sent === null) return null;
  // A plain object only. What another prototype holds would vanish without a word.
  const proto = Object.getPrototypeOf(sent) as object | null;
  if (proto !== null && proto !== Object.prototype) return null;
  const keys = Reflect.ownKeys(sent);
  if (keys.length > DETAIL_KEYS) return null;
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== "string" || !DETAIL_KEY.test(key)) return null;
    if (!Object.prototype.propertyIsEnumerable.call(sent, key)) return null;
    const value = (sent as Record<string, unknown>)[key];
    const plain =
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length <= DETAIL_TEXT);
    if (!plain) return null;
    copy[key] = value;
  }
  return copy;
}

/** The refusal an answer of `beforeChange` says, or `null` when it is no answer. */
function readRefusal(answer: unknown): Refusal | null {
  const { code, details: sent } = (answer ?? {}) as { code?: unknown; details?: unknown };
  if (typeof code !== "string" || !REFUSAL_CODE.test(code)) return null;
  if (sent === undefined) return refuse(409, code);
  const details = refusalDetails(sent);
  return details === null ? null : refuse(409, code, details);
}

/**
 * `beforeChange` (24m.7): the last question before the first write, when the rule has said yes.
 * `null` = go on. A hook that throws, or answers something that is no answer, is never read as a
 * yes: it throws, so that the transaction is rolled back.
 */
export async function refusedByProduct(
  { registry, tx, ref }: Pick<Save, "registry" | "tx" | "ref">,
  change: ProposedChange,
  context: { narrower: boolean; caller: Caller | SystemCaller | null },
): Promise<Refusal | null> {
  const declared = typeOf(registry, ref.type);
  if (declared.beforeChange === undefined) return null;
  let answer: unknown;
  try {
    const { narrower, caller } = context;
    answer = await declared.beforeChange(tx, { ...ref }, change, { narrower, by: askedBy(caller) });
  } catch (error) {
    const failed = new AccessUnavailableError("The product could not be asked about this change.", error);
    // Where the signal of a framework is looked for (24m.5).
    throw Object.assign(failed, { cause: error });
  }
  if (answer === null) return null;
  const none = "The product gave no answer about this change: null, or a code in capital letters, with details that are a few plain values.";
  let refused: Refusal | null;
  try {
    refused = readRefusal(answer);
  } catch (error) {
    // Reading it can run code of the product.
    throw new AccessUnavailableError(none, error);
  }
  if (refused === null) throw new AccessUnavailableError(none);
  return refused;
}

/* ---------------------------------------------------------------------------- the function */

/** Operations of a person or a machine, and those only a present person may ask for (3.3, 10.5). */
const CALLER_OPS: readonly string[] = ["create", "patch", "move", "trash", "restore", "purge", "emergency-unshare"];
const HUMAN_OPS: readonly string[] = ["patch", "move", "purge", "emergency-unshare"];

/** The first columns of the table in 10.5. Throws for a caller that can never ask for this. */
function checkCaller(input: WriteAccessInput): Refusal | null {
  const { caller, op } = input;
  if (isSystem(caller)) {
    const { service } = caller;
    const fits =
      (input.op === "purge" &&
        (input.reason === "person-erased"
          ? service === "person-deletion"
          : service === "purge-job" || (service === "product-sync" && input.reason === "expired"))) ||
      ((input.op === "hold" || input.op === "release") && service === "product-sync") ||
      (input.op === "system" && (service === "product-sync" || service === "consent")) ||
      (input.op === "offboard" &&
        (service === "offboarding" || (service === "person-deletion" && input.action === "drop-person"))) ||
      (input.op === "migrate" && service === "migration");
    if (!fits) throw notAllowed(`The service ${service} cannot do "${op}".`);
    if (caller.organisationId !== input.ref.organisationId) {
      throw notAllowed("The thing belongs to another organisation than the job.");
    }
    if (input.op === "purge" && (input.reason === "person-erased") !== isUuid(input.userId)) {
      throw notAllowed("The reason person-erased needs the person, and no other purge names one.");
    }
    if (input.op === "purge" && input.reason === "expired" && input.soleUses !== undefined) {
      throw notAllowed("Only the erasing of a person and the nightly job take the uses of one person.");
    }
    return null;
  }
  if (!CALLER_OPS.includes(op)) throw notAllowed(`"${op}" is an operation of the system.`);
  if (input.op === "purge" && (input.reason !== undefined || input.userId !== undefined || input.soleUses !== undefined)) {
    throw notAllowed("Only the system purges for a reason of its own.");
  }
  if (HUMAN_OPS.includes(op) && caller.humanPresent !== true) return refuse(403, "HUMAN_ONLY");
  return null;
}

function saveOf(
  tx: SqlExecutor,
  registry: AccessRegistry,
  { caller, ref, now }: Pick<WriteAccessInput, "caller" | "ref" | "now">,
): Save {
  return {
    tx,
    registry,
    declared: typeOf(registry, ref.type),
    ref: { type: ref.type, id: ref.id, organisationId: ref.organisationId },
    now: now ?? new Date(),
    actor: actorOf(registry, caller),
    batchId: crypto.randomUUID(),
    eventIds: [],
  };
}

/** Rows from before the lists may hold the id of a person in capital letters (24y.5). */
const isTheirs = (owner: string | null, userId: string): boolean => owner !== null && owner.toLowerCase() === userId;

/** Steps 1 and 2 of 10.5, and the list as it stands under the lock. */
async function lockFor(save: Save, input: WriteAccessInput): Promise<Refusal | { at: Locked; target: AccessThing | null }> {
  const { tx, registry, ref } = save;
  const { caller } = input;
  const locked = await lockThing(tx, registry, ref, input.op === "move" ? input.toParentId : null);
  if (!locked.found) return locked.reason === "moved" ? CONFLICT() : NOT_FOUND();
  const { thing, parent } = locked.loaded;
  const { ownerUserId } = thing;
  const oldSpelling = input.op === "purge" && input.reason === "person-erased" && isTheirs(ownerUserId, input.userId as string);
  if (input.op !== "create" && input.op !== "migrate" && ownerUserId !== null && !isPersonId(ownerUserId) && !oldSpelling) {
    // The clearing list of the migration (19.1): nobody sees it, and it stays as it is.
    return isSystem(caller) ? refuse(409, "OWNER_INVALID") : NOT_FOUND();
  }
  return { at: { ...save, loaded: locked.loaded, thing, parent, entries: await loadEntries(tx, ref) }, target: locked.target };
}

/**
 * Every change of a list, an owner, the trash or a lock (10.5). `tx` is one open transaction;
 * the product commits after `{ ok: true }` and may commit or roll back after `{ ok: false }`.
 */
export async function writeAccess(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: WriteAccessInput,
): Promise<WriteAccessResult> {
  const refused = checkCaller(input);
  if (refused !== null) return refused;
  const { caller, ref } = input;
  if (input.op === "purge" && hasOutsideErase(registry, ref.type)) {
    // Loud, for every caller: here the row would go and what lies outside would stay for ever (24y.5).
    throw new AccessUsageError("OUTSIDE_STEP_MISSING", `Type ${ref.type}: something outside is erased first. Call eraseThing.`);
  }
  const save = saveOf(tx, registry, input);
  if (input.op === "emergency-unshare") return emergencyUnshare(save, caller as Caller);
  if (caller.organisationId !== ref.organisationId) return NOT_FOUND();
  if (input.op === "create" && countingPrincipals(caller as Caller).length === 0) {
    return refuse(403, "FORBIDDEN");
  }
  const locked = await lockFor(save, input);
  if ("ok" in locked) return locked;
  const { at, target } = locked;

  switch (input.op) {
    case "create":
      return create(at, input, caller as Caller);
    case "patch":
      return applyPatch(at, input, caller as Caller);
    case "move":
      return move(at, input, caller as Caller, target);
    case "trash":
      return trash(at, input, caller as Caller);
    case "restore":
      return restore(at, caller as Caller);
    case "purge":
      return purge(at, input, caller);
    case "system":
      return systemWrite(at, input, caller as SystemCaller);
    case "offboard":
      return offboard(at, input);
    case "migrate":
      return migrate(at, input);
    case "hold":
      return holdThing(at, input);
    case "release":
      return releaseThing(at, input);
  }
}

/** Is the parent shared with people, now? Its `public` entry counts, so the entries are read. */
async function sharedParent(at: Save, parent: AccessThing | null): Promise<boolean> {
  return parent !== null && hasPeople(await loadEntries(at.tx, parent));
}

/* -------------------------------------------------------------------------------- create */

function sameOwnership(a: Ownership, b: Ownership): boolean {
  const flat = (ownership: Ownership): string =>
    JSON.stringify([
      ownership.ownerUserId,
      ownership.managedBy,
      ownership.createdBy,
      ownership.inherits,
      ownership.entries.map((entry) => `${entry.principal}=${entry.level}`).sort(),
    ]);
  return flat(a) === flat(b);
}

async function create(locked: Locked, input: Op<"create">, caller: Caller): Promise<WriteAccessResult> {
  const { thing, parent, registry } = locked;
  let at = locked;
  const insideParent = thing.parentId !== null;
  if (insideParent) {
    const level = levelOf({ ...(parent as AccessThing) }, at.ref.organisationId, caller, null);
    if (level === null) return NOT_FOUND();
    const enough = level === "owner" || RANK[level] >= RANK[input.parentLevel ?? "change"];
    if (!enough) return refuse(403, "FORBIDDEN", { needs: input.parentLevel ?? "change" });
  }
  // Computed again from the verified caller. What the product hands in must be the same.
  const expected = ownershipForCreate(registry, caller, {
    ...(input.ownership.basis ?? {}),
    type: at.ref.type,
    insideParent,
  });
  if (!sameOwnership(expected, input.ownership)) return refuse(403, "FORBIDDEN");
  if (thing.accessKeys.length > 0 || thing.accessVersion > 1 || at.entries.length > 0) {
    return refuse(409, "ALREADY_CREATED");
  }

  // A private thing leaves no event, and would be refused only when somebody shares it for the first time.
  requireEventThing(at.ref);

  // Checked by `ownershipForCreate`: only the product's own service gets this far with a name (24y.4).
  const askedBy = expected.basis?.askedBy?.toLowerCase();
  if (askedBy !== undefined) at = { ...at, actor: { ...at.actor, personUserId: askedBy } };

  const entries = mapOf(expected.entries);
  const version = await store(at, {
    entries,
    origin: "system",
    owner: { ownerUserId: expected.ownerUserId, managedBy: expected.managedBy },
    inherits: expected.inherits,
    parentShared: insideParent && (await sharedParent(at, parent)),
  });
  for (const principal of [...entries.keys()].filter(needsEntryConsent)) {
    const changes = await giveConsent(
      at.tx,
      { ref: at.ref, usedBy: principal, slotOrKind: ENTRY_CONSENT },
      {
        circle: circleForCreate(caller, expected),
        givenBy: expected.ownerUserId,
        requestedBy: null,
        origin: "system",
        now: at.now,
      },
    );
    await recordConsentChanges(at, changes);
  }
  const events = listEvents([], entries, undefined, markOf(at));
  if (askedBy !== undefined) {
    // A thing without an entry would leave no line at all, and the name belongs into the protocol.
    events.push({
      action: "access.owner_changed",
      before: { ownerUserId: null, managedBy: null },
      after: { ownerUserId: expected.ownerUserId, managedBy: expected.managedBy },
    });
  }
  await insertEvents(at, at.ref, events);
  await tellHooks(at, { wider: entries.size > 0 && !atRest(thing, parent), narrower: false, ownerChanged: false, publicChanged: false });
  return done(at, version, true);
}

/* --------------------------------------------------------------------------------- patch */

/** A thing that opens together with the changed one, and what it works with. */
export interface UsingThing {
  /** Missing = the changed thing itself. */
  by?: { type: string; id: string };
  /** Whom it is for by itself, beside the list it takes over. */
  own: string[];
  used: UsedThing[];
}

/**
 * What a change of this list can open (12.2): the things the changed one works with, and those of
 * everything it contains that takes over its list. A wider container is a wider content.
 */
export async function usingThings(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef): Promise<UsingThing[]> {
  const declared = typeOf(registry, ref.type);
  const found: UsingThing[] = [{ own: [], used: [...((await declared.usedThings?.(tx, ref)) ?? [])] }];
  const inside = await insideOf(tx, registry, ref);
  for (const name of new Set(inside.map((one) => one.type))) {
    const type = typeOf(registry, name);
    const ids = inside.filter((one) => one.type === name).map((one) => one.id);
    const things = await loadThings(tx, registry, name, ref.organisationId, ids);
    for (const [id, loaded] of things) {
      const used = [...((await type.usedThings?.(tx, { ...ref, type: type.name, id })) ?? [])];
      if (used.length > 0) {
        const { thing } = await loadReleasedPair(tx, loaded);
        found.push({ by: { type: type.name, id }, own: [...listedPrincipals(thing, null).keys()], used });
      }
    }
  }
  return found;
}

/** The same place in the answers: this used thing, in this slot, of this using thing. */
export function isAnswerFor(answer: UsedByAnswer, item: UsedThing, by: UsingThing["by"]): boolean {
  const { ref, slot } = answer;
  const same = ref.product === item.product && ref.type === item.type && ref.id === item.id && slot === item.slot;
  return same && answer.by?.type === by?.type && answer.by?.id === by?.id;
}

/** What this product's own used things still miss, in the form other products answer (12.2, 24b.2). */
async function usedHere(
  at: Locked,
  caller: Caller,
  principals: readonly string[],
  given: readonly UsedByAnswer[],
  slotChoices: Readonly<Record<string, string>> = {},
  /** Nobody new comes in: only the limits of this product's own things are looked at, and no neighbour is needed. */
  limitsOnly = false,
): Promise<{ answers: UsedByAnswer[]; local: LocalUse[] } | null> {
  const answers = [...given];
  const local: LocalUse[] = [];
  const all = (await usingThings(at.tx, at.registry, at.ref)).flatMap(({ by, own, used }) =>
    used.map((item) => ({ by, own, item })),
  );
  for (const { by, own, item } of all) {
    // The person who starts brings his own: nobody has to agree.
    if (by === undefined && slotChoices[item.slot] === "starter") continue;
    if (item.product !== at.registry.productKey) {
      if (limitsOnly) continue;
      if (!answers.some((answer) => isAnswerFor(answer, item, by))) return null;
      continue;
    }
    const usedBy = usingPrincipal(at.registry, by?.type ?? at.ref.type, by?.id ?? at.ref.id);
    const ref: ThingRef = { type: item.type, id: item.id, organisationId: at.ref.organisationId };
    const found = await loadThing(at.tx, at.registry, ref);
    if (found === null) continue;
    const present = await loadConsents(at.tx, ref, { usedBy, slotOrKind: item.slot });
    const used = { thing: asLive(found.thing), parent: asLive(found.parent) };
    const levelOn = (one: JudgedThing) => levelOf(asLive(one.thing), ref.organisationId, caller, asLive(one.parent ?? null));
    const owns = (one: JudgedThing): boolean => levelOn(one) === "owner";
    const mayUse = reaches(levelOn(used), "use");
    const live = present.find((consent) => consent.givenAt !== null) ?? null;
    // Wider than its owner agreed to is a question to him (24z.22 q). For new people `askConsent` puts it behind them.
    const wider = !owns(used) && at.actor.personUserId !== null && widensScope(at.registry, live, item.scope);
    const limits: LocalUse = { ref, usedBy, slot: item.slot, scope: item.scope, mine: false, mayUse, missing: [], own };
    if (limitsOnly) {
      if (wider) local.push(limits);
      continue;
    }
    // What it is made from has consents of its own (24j.4).
    const consents = found.thing.sources === undefined ? present : await loadConsentsOf(at.tx, ref.organisationId, usedBy);
    const gaps = consentGaps({
      used: used.thing,
      usedParent: used.parent,
      usedBy,
      circle: principals,
      live,
      consents,
      given: owns(used),
    });
    // Sharing his own is his consent, for everybody, also when nobody is missing.
    const all = { ...used, source: false, ask: [...principals], kept: [...principals], run: false };
    const asked = owns(used) ? [all, ...gaps.filter((gap) => gap.source)] : gaps;
    // Nobody has to be asked for it, and nobody agreed either: a run lives on that (24k.5).
    const nobody = !owns(used) && worksAlone(usedBy) && live === null;
    if (nobody && !gaps.some((gap) => !gap.source && gap.kept.length > 0)) {
      local.push({ ref, usedBy, slot: item.slot, scope: item.scope, mine: false, mayUse, missing: [], own, free: used });
    }
    if (wider && !gaps.some((gap) => !gap.source && gap.ask.length > 0)) local.push(limits);
    for (const gap of asked) {
      // The thing itself without anybody to ask: what a run needs is the line above.
      if (!gap.source && gap.run && gap.kept.length === 0) continue;
      const mine = owns(gap);
      const place = { type: gap.thing.type, id: gap.thing.id };
      answers.push({
        ...(by === undefined ? {} : { by }),
        ref: { product: item.product, ...place },
        slot: item.slot,
        ownerName: null,
        actorIsOwner: mine,
        status: "missing",
        principals: gap.kept,
      });
      // The scope is in the words of the used thing and says nothing about a source.
      const scope = gap.source ? undefined : item.scope;
      const key = { ref: { ...ref, ...place }, usedBy, slotOrKind: item.slot };
      // Only a run waits for this yes: one open question is enough, for whomever it was asked.
      const run = gap.run && gap.ask.length === 0 && (mine || !isAsked(consents, key));
      if (gap.ask.length === 0 && !run) continue;
      local.push({ ref: key.ref, usedBy, slot: item.slot, scope, mine, mayUse, missing: run ? [...principals] : gap.ask, own, asSource: gap.source });
    }
  }
  return { answers, local };
}

/**
 * After a waiting entry came in: the things of this product that everybody of the list may use, and
 * nobody agreed to, get the row of 24k.5. A save writes it only when nobody had to be asked then.
 */
export async function noteFreeSlots(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef, now: Date): Promise<void> {
  const { organisationId } = ref;
  for (const { by, used } of await usingThings(tx, registry, ref)) {
    const own = used.filter((item) => item.product === registry.productKey);
    if (own.length === 0) continue;
    const using = { ...ref, ...by };
    const usedBy = usingPrincipal(registry, using.type, using.id);
    const itself = worksAlone(usedBy) ? await loadThing(tx, registry, using) : null;
    if (itself === null) continue;
    const whole = await loadReleasedPair(tx, itself);
    const circle = [...listedPrincipals(whole.thing, whole.parent).keys()];
    for (const { type, id, slot, scope } of own) {
      const place = { type, id, organisationId };
      const found = await loadThing(tx, registry, place);
      if (found === null || !wholeCircleMayUse({ thing: asLive(found.thing), parent: asLive(found.parent) }, circle)) continue;
      const key = { ref: place, usedBy, slotOrKind: slot };
      if ((await loadConsents(tx, place, key)).some((consent) => consent.givenAt !== null)) continue;
      await noteNobodyAsked(tx, key, circle, scope, now);
    }
  }
}

interface LocalUse {
  ref: ThingRef;
  usedBy: string;
  slot: string;
  scope: Record<string, unknown> | undefined;
  mine: boolean;
  /** May the person who saves use the thing himself? Otherwise his scope opens nothing without the owner. */
  mayUse: boolean;
  missing: string[];
  /** Whom a contained thing is for by itself. */
  own: string[];
  /** Asked because something in the slot is made from it. */
  asSource?: boolean;
  /** The used thing, when nobody has to be asked for it (24k.5). */
  free?: JudgedThing;
}

/**
 * The consents of this product behind a wider list. Sharing his own is a person's consent, for
 * everybody the using thing is for now (12.1 rule 2). About the things of others he asks.
 */
async function settleLocal(at: Locked, local: readonly LocalUse[], circle: readonly string[]): Promise<void> {
  const person = at.actor.personUserId;
  for (const use of local) {
    const key = { ref: use.ref, usedBy: use.usedBy, slotOrKind: use.slot };
    const whole = sortedCircle([...circle, ...use.own]);
    if (use.free !== undefined) {
      const all = wholeCircleMayUse(use.free, whole);
      await noteNobodyAsked(at.tx, key, all ? whole : null, all || use.mayUse ? use.scope : undefined, at.now);
      continue;
    }
    // Somebody is asked for, or the owner agrees: what was stored without a question keeps its circle.
    if (use.asSource !== true) await noteNobodyAsked(at.tx, key, null, use.mayUse ? use.scope : undefined, at.now);
    if (use.mine) {
      const given = { circle: whole, scope: use.scope, givenBy: person, requestedBy: person, origin: "person" as const };
      await recordConsentChanges(at, await giveConsent(at.tx, key, { ...given, now: at.now, registry: at.registry }));
    } else {
      const asked = await askConsent(at.tx, key, {
        circle: use.missing,
        scope: use.scope,
        requestedLevel: null,
        requestedBy: person as string,
        now: at.now,
        registry: at.registry,
        asSource: use.asSource === true,
      });
      await recordConsentChanges(at, asked.changes);
    }
  }
}

async function applyPatch(at: Locked, input: Op<"patch">, caller: Caller): Promise<WriteAccessResult> {
  const { thing, parent, tx, ref } = at;
  const current = mapOf(at.entries);
  let { patch } = input;
  if (input.requestId !== undefined) {
    if (!isUuid(input.requestId) || patch.set?.length !== 1) {
      throw notAllowed("A request is answered with exactly one entry.");
    }
    // Who has more already keeps it (13.6).
    const set = patch.set.filter(({ principal, level }) => {
      const has = current.get(principal);
      return has === undefined || RANK[level] > RANK[has.level];
    });
    patch = { ...patch, set };
  }
  const parentEntries = parent === null ? [] : await loadEntries(tx, parent);
  const facts = {
    registry: at.registry,
    thing,
    entries: at.entries,
    parent: parent === null ? null : { thing: parent, entries: parentEntries },
    caller,
    patch,
    checked: input.checked,
    now: at.now,
    consents: await loadConsents(tx, ref, { slotOrKind: ENTRY_CONSENT }),
    parentConsents: parent === null ? [] : await loadConsents(tx, parent, { slotOrKind: ENTRY_CONSENT }),
    waiting: await loadWaiting(tx, ref),
    warnings: input.warnings ?? [],
  };
  // First without the used things: who may not change the list must not learn that a neighbour
  // is missing, and who only takes something away needs no neighbour at all.
  let planned = planAccessChange({ ...facts, used: input.used ?? [] });
  let local: LocalUse[] = [];
  if (planned.ok && planned.plan.newInCircle.length > 0) {
    const used = await usedHere(at, caller, planned.plan.newInCircle, input.used ?? [], input.patch.slotChoices);
    if (used === null) return refuse(503, "CONSENT_CHECK_UNAVAILABLE");
    local = used.local;
    // Without a used thing in either the answer would be the same.
    if (used.answers.length > 0 || (input.used ?? []).length > 0) planned = planAccessChange({ ...facts, used: used.answers });
  } else if (planned.ok && (planned.plan.widened || Object.keys(input.patch.slotChoices ?? {}).length > 0)) {
    local = (await usedHere(at, caller, [], [], input.patch.slotChoices, true))?.local ?? [];
  }
  if (!planned.ok) {
    return refuse(planned.status, planned.code, planned.details as Record<string, unknown> | undefined);
  }
  const { plan } = planned;
  const person = at.actor.personUserId;

  const next = new Map(current);
  for (const principal of plan.remove) next.delete(principal);
  for (const { principal, level } of plan.upsert) next.set(principal, { principal, level });
  if (plan.publicLevel === null) next.delete(P.public);
  else if (plan.publicLevel !== undefined) next.set(P.public, { principal: P.public, level: plan.publicLevel });
  const changed =
    plan.upsert.length > 0 ||
    plan.remove.length > 0 ||
    plan.owner !== undefined ||
    plan.inherits !== undefined ||
    plan.publicLevel !== undefined;

  const deciding = input.requestId !== undefined;
  const does =
    changed ||
    deciding ||
    plan.pendingEntries.length > 0 ||
    plan.dropPending.length > 0 ||
    plan.consents.length > 0 ||
    Object.keys(patch.slotChoices ?? {}).length > 0;
  if (does && at.declared.beforeChange !== undefined) {
    // At rest nobody loses anything now, and all of them with the release, which does not ask again.
    const free = releasedPair(facts);
    const after = {
      ...(plan.owner ?? { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy }),
      inherits: plan.inherits ?? thing.inherits,
      entries: [...next.values()],
    };
    const { narrowed } = compareLists(free.thing, listOf(thing, at.entries), after, free.parent);
    const no = await refusedByProduct(
      at,
      {
        operation: deciding ? "decide-request" : "patch",
        wider: plan.widened || plan.newInCircle.length > 0,
      },
      { narrower: narrowed, caller },
    );
    if (no !== null) return no;
  }

  let version = thing.accessVersion;
  if (changed) {
    version = await store(at, {
      entries: next,
      origin: "person",
      grantedBy: person,
      ...(plan.owner === undefined ? {} : { owner: plan.owner }),
      ...(plan.inherits === undefined ? {} : { inherits: plan.inherits }),
      parentShared: hasPeople(parentEntries),
    });
  }
  await block(at, plan.block);
  await forget(at, "access_blocked", plan.unblock);
  await forget(at, "access_pending_entries", plan.dropPending);
  if (plan.pendingEntries.length > 0) {
    await tx.query(
      `INSERT INTO access_pending_entries (organisation_id, object_type, object_id, principal, level, asked_by, asked_at)
       SELECT $1, $2, $3, w.principal, w.level, $4, $5::timestamptz
         FROM unnest($6::text[], $7::text[]) AS w(principal, level)
       ON CONFLICT (organisation_id, object_type, object_id, principal)
       DO UPDATE SET level = EXCLUDED.level, asked_by = EXCLUDED.asked_by, asked_at = EXCLUDED.asked_at
       RETURNING 1`,
      [
        ref.organisationId,
        ref.type,
        ref.id,
        person,
        at.now,
        plan.pendingEntries.map((entry) => entry.principal),
        plan.pendingEntries.map((entry) => entry.level),
      ],
    );
  }

  await insertEvents(at, ref, plan.events);
  if (input.requestId !== undefined) {
    const level = input.patch.set?.[0]?.level;
    await insertEvents(at, ref, [
      { action: "access.request_decided", before: null, after: { requestId: input.requestId, level, approve: true } },
    ]);
  }
  for (const consent of plan.consents) {
    const key = { ref, usedBy: consent.usedBy, slotOrKind: consent.slotOrKind };
    if (consent.kind === "end") {
      const reason = consent.endReason === "owner" ? "owner" : "unused";
      await endEntryConsents(at, [consent.usedBy], reason, consent.openOnly === true);
    } else if (consent.kind === "give") {
      const given = { circle: consent.circle, givenBy: person, requestedBy: person, origin: "person" as const };
      await recordConsentChanges(at, await giveConsent(tx, key, { ...given, now: at.now, registry: at.registry }));
    } else {
      const asked = await askConsent(tx, key, {
        circle: consent.circle,
        requestedLevel: consent.requestedLevel ?? null,
        requestedBy: person as string,
        now: at.now,
        registry: at.registry,
      });
      await recordConsentChanges(at, asked.changes);
    }
  }
  const owner = plan.owner ?? { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy };
  const inherited = plan.inherits ?? thing.inherits;
  // For whom it is, also while it is at rest: they come in with the release and nobody is asked again.
  const free = parent !== null && parent.held === true ? asReleased(parent, parentEntries) : parent;
  const above = inherited && free !== null ? [...listedPrincipals(free, null).keys()] : [];
  await settleLocal(at, local, [...circleOf({ ...owner, entries: [...next.values()] }), ...above]);

  if (Object.keys(patch.slotChoices ?? {}).length > 0) {
    await at.declared.hooks?.onSlotChoices?.(tx, ref, patch.slotChoices ?? {});
  }
  await tellHooks(at, {
    wider: plan.widened,
    narrower: plan.narrowed,
    ownerChanged: plan.owner !== undefined,
    publicChanged: plan.publicLevel !== undefined,
  });
  return { ...done(at, version, changed), pending: plan.pending };
}

/* ---------------------------------------------------------------------------------- move */

async function move(
  at: Locked,
  input: Op<"move">,
  caller: Caller,
  target: AccessThing | null,
): Promise<WriteAccessResult> {
  const { thing, parent, declared, ref } = at;
  const level = levelOf(thing, ref.organisationId, caller, parent);
  // A type without a parent has no such route (13.2).
  if (level === null || declared.parent === undefined) return NOT_FOUND();
  if (level !== "owner") return refuse(403, "FORBIDDEN", { needs: "owner" });
  if (input.expectedVersion !== thing.accessVersion) return CONFLICT();
  if (input.toParentId === thing.parentId) return done(at, thing.accessVersion, false);

  if (input.toParentId === null) {
    if (declared.parent.required) return refuse(409, "INVALID_TARGET");
    if (thing.ownerUserId === null && thing.managedBy === null) return refuse(409, "NO_OWNER");
  } else {
    if (target === null) return NOT_FOUND();
    // Below the trash mark, so that "it is in the trash" is said only to somebody who may know.
    const there = levelOf({ ...target, deletedAt: null }, ref.organisationId, caller, targetParent(target));
    if (there === null) return NOT_FOUND();
    if (there !== "change" && there !== "owner") return refuse(403, "FORBIDDEN", { needs: "change" });
    const below = target.type === ref.type && (target.id === ref.id || target.parentId === ref.id);
    if (target.deletedAt !== null || below) return refuse(409, "INVALID_TARGET");
  }
  const inherits = input.toParentId === null ? false : thing.inherits;
  const before = listOf(thing, at.entries);
  // The new parent opens the thing like an entry would, and nothing of it can wait (12.2).
  const free = {
    thing: atRest(thing, parent) ? asReleased(thing, at.entries) : thing,
    parent: parent === null ? null : await loadReleased(at.tx, parent),
    target: target === null ? null : await loadReleased(at.tx, target),
  };
  const gained = gainedThroughParent(free.thing, { inherits: thing.inherits, parent: free.parent }, { inherits, parent: free.target });
  let local: LocalUse[] = [];
  if (gained.length > 0) {
    const company = P.org(ref.organisationId);
    const refusal = gained.includes(company) ? checkRefusal(input.checked ?? new Map(), company) : null;
    if (refusal !== null) return refuse(refusal.status, refusal.code, refusal.details);
    const used = await usedHere(at, caller, gained, input.used ?? []);
    if (used === null) return refuse(503, "CONSENT_CHECK_UNAVAILABLE");
    if (unconfirmed(input.warnings ?? [], { confirm: [...(input.confirm ?? [])] }).length > 0) {
      return refuse(409, "CONFIRM_REQUIRED", { warnings: [...(input.warnings ?? [])] });
    }
    const missing = used.answers.filter((item) => holdsBack(item, new Set(gained)));
    if (missing.length > 0) return refuse(409, "CONSENT_REQUIRED", consentRequired(missing));
    local = used.local;
  }
  // What it lay in stands on its list only as its container. The owner may name the new one himself.
  const left = containerOf(at.registry, thing, parent)?.principal;
  const kept = at.entries.filter((entry) => entry.principal !== left);
  const after = { ...before, inherits, entries: kept };
  const compared = compareLists(thing, before, after, parent, target);
  // At rest nobody comes in now, and all of them with the release.
  const later = compareLists(free.thing, before, after, free.parent, free.target);
  const no = await refusedByProduct(
    at,
    { operation: "move", wider: gained.length > 0 || later.widened },
    { narrower: compared.narrowed || later.narrowed, caller },
  );
  if (no !== null) return no;
  const version = await store(at, {
    ...(kept.length === at.entries.length ? {} : { entries: mapOf(kept) }),
    inherits,
    moved: { parentId: input.toParentId, parent: target },
    parentShared: await sharedParent(at, target),
  });
  await insertEvents(at, ref, [
    {
      action: "access.inheritance_changed",
      before: { parentId: thing.parentId },
      after: { parentId: input.toParentId },
    },
    ...listEvents(at.entries, mapOf(kept), "inherited", markOf(at)),
  ]);
  if (left !== undefined) {
    await forget(at, "access_pending_entries", [left]);
    await endEntryConsents(at, [left], "unused");
  }
  await settleLocal(at, local, [...circleOf({ ...thing, entries: kept }), ...gained]);
  await tellHooks(at, {
    wider: compared.widened,
    narrower: compared.narrowed,
    ownerChanged: false,
    publicChanged: false,
  });
  return done(at, version, true);
}

/** The rule wants the parent of a contained thing. A registered parent type has none (10.1). */
function targetParent(target: AccessThing): AccessThing | null {
  return target.parentId === null ? null : { ...target, id: target.parentId, parentId: null, accessKeys: [], deletedAt: null };
}

/* ------------------------------------------------------------------------ trash, restore */

async function trash(at: Locked, input: Op<"trash">, caller: Caller): Promise<WriteAccessResult> {
  const { thing, parent, ref, declared } = at;
  const level = levelOf({ ...thing, deletedAt: null }, ref.organisationId, caller, parent);
  if (level === null) return NOT_FOUND();
  if (level !== "change" && level !== "owner") return refuse(403, "FORBIDDEN", { needs: "change" });
  if (declared.trashable === false) return refuse(409, "NOT_TRASHABLE");
  if (input.expectedVersion !== undefined && input.expectedVersion !== thing.accessVersion) return CONFLICT();

  // Only the owner at the screen starts the 30 days. Everybody else leaves it waiting for him.
  const byOwner = level === "owner" && caller.humanPresent === true;
  const again = thing.deletedAt !== null;
  if (again && (!byOwner || thing.purgeAfter !== null)) {
    return { ...done(at, thing.accessVersion, false), purgeAfter: thing.purgeAfter };
  }
  // Lying there already, nothing more goes away by the owner's click: that question was answered.
  if (declared.askBeforeTrash === true && !again) {
    const no = await refusedByProduct(at, { operation: "trash", wider: false }, { narrower: true, caller });
    if (no !== null) return no;
  }
  if (!again) {
    const no = await partRefusesTrash(at, caller);
    if (no !== null) return no;
  }
  const purgeAfter = byOwner ? new Date(at.now.getTime() + PURGE_AFTER_MS) : null;
  const version = await store(at, {
    marks: {
      deletedAt: thing.deletedAt ?? at.now,
      deletedBy: again ? thing.deletedBy : caller.personUserId,
      lockedAt: null,
      purgeAfter,
    },
  });
  await insertEvents(at, ref, [{ action: "access.trashed", before: null, after: { byOwner } }]);
  // Also when the owner confirms: what follows outside may have refused who put it there.
  await declared.hooks?.onHidden?.(at.tx, ref, askedBy(caller));
  return { ...done(at, version, true), purgeAfter };
}

/**
 * What lies in it goes out of sight with it, so a part whose type asks before the trash is asked here
 * too. The first no of a part the caller may see is the answer, by type and id, with the code and the
 * details of the product, whatever hidden parts say: an answer that changed with a hidden part would
 * tell him about it. Only when no part he sees says no and a hidden one does, he hears `PART_REFUSES`,
 * with nothing of the product in it. Every part is asked, so that an answer of any part that is none
 * still throws.
 */
async function partRefusesTrash(at: Locked, caller: Caller): Promise<Refusal | null> {
  const types = Object.values(at.registry.types)
    .filter((type) => type.parent?.type === at.ref.type && type.askBeforeTrash === true)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  let first: Refusal | null = null;
  let hidden = false;
  for (const type of types) {
    const rows = await at.tx.query<{ id: string }>(
      `SELECT ${quoteIdentifier(type.columns.id)}::text AS id FROM ${quoteIdentifier(type.table)}
        WHERE ${quoteIdentifier(type.parent?.column as string)} = ${idParam(at.declared, "$1")}
          AND ${quoteIdentifier(type.columns.deletedAt)} IS NULL
        ORDER BY ${quoteIdentifier(type.columns.id)} FOR UPDATE`,
      [at.ref.id],
    );
    for (const { id } of rows) {
      const part = { ...at, ref: { ...at.ref, type: type.name, id } };
      const no = await refusedByProduct(part, { operation: "trash", wider: false }, { narrower: true, caller });
      if (no === null) continue;
      const found = await loadThing(at.tx, at.registry, part.ref);
      if (found === null || levelOf(found.thing, part.ref.organisationId, caller, found.parent) === null) hidden = true;
      else first ??= no;
    }
  }
  return first ?? (hidden ? refuse(409, "PART_REFUSES") : null);
}

async function restore(at: Locked, caller: Caller): Promise<WriteAccessResult> {
  const { thing, ref, declared } = at;
  // As if the parent were live: whoever may not restore learns nothing about the parent.
  const parent = at.parent === null ? null : { ...at.parent, deletedAt: null };
  if (levelOf({ ...thing, deletedAt: null }, ref.organisationId, caller, parent) === null) return NOT_FOUND();
  if (thing.deletedAt === null) return done(at, thing.accessVersion, false);
  if (!canRestore(thing, ref.organisationId, caller, parent)) return refuse(403, "FORBIDDEN");
  if (at.parent !== null && at.parent.deletedAt !== null) return refuse(409, "PARENT_IN_TRASH");
  const against = await declared.beforeRestore?.(at.tx, ref);
  if (against) return refuse(409, against.code);

  const version = await store(at, { marks: NO_MARKS });
  await forgetDeparture(at.tx, ref);
  await insertEvents(at, ref, [{ action: "access.restored", before: null, after: {} }]);
  const stopped = await declared.hooks?.onShown?.(at.tx, ref);
  return { ...done(at, version, true), stopped: [...(stopped ?? [])] };
}

/* --------------------------------------------------------------------------------- purge */

interface Child {
  declared: RegisteredType;
  id: string;
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  /** Was it shared with anybody, ever (6.3)? */
  everShared: boolean;
  /** Nobody can tell whether it was shared before the move. */
  unknownHistory: boolean;
}

/** Everything contained in the thing, locked, in the order `(type, id)`. */
async function childrenOf(at: Save): Promise<Child[]> {
  const children: Child[] = [];
  const types = Object.values(at.registry.types)
    .filter((type) => type.parent?.type === at.ref.type)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const declared of types) {
    const { columns } = declared;
    const rows = await at.tx.query<{
      id: string;
      owner: string | null;
      managed: string | null;
      inherits: boolean;
      shared: boolean;
      unknown: boolean;
    }>(
      `SELECT ${quoteIdentifier(columns.id)}::text AS id, ${quoteIdentifier(columns.ownerUserId)}::text AS owner,
              ${quoteIdentifier(columns.managedBy)} AS managed, ${quoteIdentifier(columns.inherits)} AS inherits,
              ${quoteIdentifier(columns.firstSharedAt)} IS NOT NULL AS shared,
              ${quoteIdentifier(columns.privateHistory)} = 'unknown' AS unknown
         FROM ${quoteIdentifier(declared.table)}
        WHERE ${quoteIdentifier(declared.parent?.column as string)} = ${idParam(at.declared, "$1")}
        ORDER BY ${quoteIdentifier(columns.id)} FOR UPDATE`,
      [at.ref.id],
    );
    for (const row of rows) {
      children.push({
        declared,
        id: row.id,
        ownerUserId: row.owner || null,
        managedBy: row.managed || null,
        inherits: row.inherits,
        everShared: row.shared,
        unknownHistory: row.unknown,
      });
    }
  }
  return children;
}

/** Nothing stands against the erasing: what goes, and what the protocol says about it. */
interface Erasable {
  children: Child[];
  after: object;
}

async function purge(at: Locked, input: Op<"purge">, caller: Caller | SystemCaller): Promise<WriteAccessResult> {
  const may = await mayPurge(at, input, caller, false);
  return "ok" in may ? may : eraseAll(at, may, caller);
}

/** Whoever purges a container purges what lies in it: the hook of every part hears the same caller (24z.23 d). */
async function eraseAll(at: Locked, { children, after }: Erasable, caller: Caller | SystemCaller): Promise<WriteAccessResult> {
  for (const child of children) {
    await erase(at, child.declared, { ...at.ref, type: child.declared.name, id: child.id }, after, caller);
  }
  await erase(at, at.declared, at.ref, after, caller);
  return done(at, at.thing.accessVersion, true);
}

/**
 * Every check of a purge. Reads and locks, and writes nothing but the date of a thing nobody can prove
 * private (`ERASE_LATER`). `last`: after the step outside (24y.5).
 */
async function mayPurge(
  at: Locked,
  input: Op<"purge">,
  caller: Caller | SystemCaller,
  last: boolean,
): Promise<Refusal | Erasable> {
  const { thing, ref, declared } = at;
  const byPerson = !isSystem(caller);
  const expired = input.reason === "expired";
  const erased = input.reason === "person-erased" ? (input.userId as string) : null;
  const { retention } = declared;

  if (byPerson) {
    const parent = at.parent === null ? null : { ...at.parent, deletedAt: null };
    const level = levelOf({ ...thing, deletedAt: null }, ref.organisationId, caller, parent);
    if (level === null) return NOT_FOUND();
    if (level !== "owner") return refuse(403, "FORBIDDEN", { needs: "owner" });
    if (thing.deletedAt === null) return refuse(409, "NOT_IN_TRASH");
    if (at.parent !== null && at.parent.deletedAt !== null) return refuse(409, "PARENT_IN_TRASH");
    if (!canPurge(thing, ref.organisationId, caller, at.parent)) return refuse(403, "FORBIDDEN");
  } else if (expired) {
    if (typeof retention !== "object" || retention.expires !== true) {
      throw notAllowed("Only a type that declares it is purged with the reason expired.");
    }
  } else if (erased !== null) {
    if (thing.managedBy !== null || !isTheirs(thing.ownerUserId, erased)) return refuse(409, "NOT_THE_PERSONS");
    // The check put it into the trash. Whoever took it out again in between uses it.
    if (last && thing.deletedAt === null) return refuse(409, "NOT_IN_TRASH");
  } else {
    if (thing.deletedAt === null && thing.lockedAt === null) return refuse(409, "NOT_IN_TRASH");
    if (thing.purgeAfter === null || thing.purgeAfter.getTime() >= at.now.getTime()) return refuse(409, "NOT_DUE");
    // Nothing offboarding locked is erased for a type that never said it may be (10.1).
    if (thing.lockedAt !== null && retention === undefined) return refuse(409, "MUST_KEEP");
  }

  const children = await childrenOf(at);
  if (erased !== null) {
    if (await seenByOthers(at, children, erased)) return refuse(409, "WAS_SHARED");
    // Not MUST_KEEP: that hands a private thing to the successor, and only because the law says so.
    if ([declared, ...children.map((child) => child.declared)].some((type) => type.retention === undefined)) {
      return refuse(409, "RETENTION_MISSING");
    }
  }
  if (await isKept(at, byPerson ? "person" : input.reason === undefined ? "night" : "nobody")) return refuse(409, "MUST_KEEP");
  const others = ofOthers(thing, children, erased);
  if (others.length > 0) return refuse(409, "CONTAINS_OTHER_OWNERS", { count: others.length });
  const needed = erased === null ? null : await neededByOthers(at, children, erased, input.soleUses);
  if (needed !== null && typeof needed !== "string") return needed;
  if (!byPerson && !expired && erased === null) {
    const stays = await neededAtNight(at, children, input.soleUses);
    if (stays !== null) return stays;
  }
  const place = thing.managedBy === null ? null : parsePrincipal(thing.managedBy)?.group;
  if (byPerson && (place === "org-admins" || place === "product-admins") && input.confirm !== true) {
    return refuse(409, "CONFIRM_REQUIRED");
  }

  const no = await refusedByProduct(at, { operation: "purge", wider: false }, { narrower: true, caller });
  if (no !== null) return no;

  // It had its 30 days when it lies here with a date that has passed. From then on the night decides, and a
  // deletion that is repeated asks the same function: what the night waits for goes here neither.
  const waited = putAway(thing) && thing.purgeAfter !== null && thing.purgeAfter.getTime() <= at.now.getTime();
  if (needed !== null && !waited) {
    await dateForNight(at, children, erased as string);
    return needed === "unasked" ? refuse(409, "ERASE_LATER", { why: NOT_ANSWERED }) : refuse(409, "ERASE_LATER");
  }
  // What lies outside is gone after its step, so the thing goes too (24y.5).
  if (needed !== null && !last) {
    const stays = await neededAtNight(at, children, input.soleUses);
    if (stays !== null) return stays;
  }

  const { reason } = input;
  return { children, after: reason !== undefined ? { reason } : byPerson ? { byOwner: true } : {} };
}

/**
 * Does its own type, or that of a part, keep the thing? `keep` does against every erasing.
 * `keep-at-departure` gives way when a person asked for it: `person` is his "delete for good", and at
 * `night` his own date in the trash counts as well. A date of a departure is nobody's request, and
 * neither is the deletion of a person or a thing that expires (`nobody`). At night, what is on its way
 * out already goes on (24y.5).
 */
async function isKept(at: Locked, asks: "person" | "night" | "nobody"): Promise<boolean> {
  const { tx, registry, ref } = at;
  if ((await keptAmong(tx, registry, ref.type, [ref.id])).has(ref.id)) return true;
  if (asks === "person" || !(await keptAtDepartureAmong(tx, registry, ref.type, [ref.id])).has(ref.id)) return false;
  return asks === "nobody" || ((await leaverWhoseDate(at)) !== null && !(await erasingOutside(at)));
}

/**
 * The parts that belong to somebody else. `userId`: the person who is erased, in any spelling; without
 * him the owner column is compared as it stands.
 *
 * Whose a contained thing is does not depend on whose list it takes over (10.3: the owner stays).
 * Only one that names nobody belongs to the container's owner.
 */
function ofOthers(thing: AccessThing, children: readonly Child[], userId: string | null): Child[] {
  return children.filter(
    (child) =>
      (!child.inherits || child.ownerUserId !== null || child.managedBy !== null) &&
      ((userId === null ? child.ownerUserId !== thing.ownerUserId : !isTheirs(child.ownerUserId, userId)) ||
        child.managedBy !== thing.managedBy),
  );
}

/**
 * Would the nightly purge refuse this thing every night (24z.17 a)? Then it gets no date: something in it
 * is kept or belongs to somebody else, or nobody ever said that its type, or that of a part, may go.
 */
async function nightRefuses(at: Locked, children: readonly Child[], userId: string | null): Promise<boolean> {
  if ([at.declared, ...children.map((child) => child.declared)].some((type) => type.retention === undefined)) return true;
  if (ofOthers(at.thing, children, userId).length > 0) return true;
  return (await keptAtDepartureAmong(at.tx, at.registry, at.ref.type, [at.ref.id])).has(at.ref.id);
}

/** Locked or in the trash, the thing itself: nobody works with it, and nobody can have shared it since. */
const putAway = ({ deletedAt, lockedAt }: AccessThing): boolean => deletedAt !== null || lockedAt !== null;

/**
 * Did anybody but this person ever see the thing, a part of it, or what it takes its list from (24y.5)?
 * Asked here too, although the product asked: erasing must not depend on that.
 */
async function seenByOthers(at: Locked, children: readonly Child[], userId: string): Promise<boolean> {
  const { thing, parent } = at;
  if (at.loaded.firstSharedAt !== null || children.some((child) => child.everShared)) return true;
  // At rest nobody was let in yet (24m.6).
  if (!atRest(thing, parent) && hasPeople(at.entries)) return true;
  if (!thing.inherits || parent === null) return false;
  // His own outside account, put away: whose the container is by now, and who reads it, says nothing (24z.18 c).
  if (putAway(thing) && (await personalAmong(at.tx, at.declared, [at.ref.id])).has(at.ref.id)) return false;
  if (parent.managedBy !== null || !isTheirs(parent.ownerUserId, userId)) return true;
  const above = await loadThing(at.tx, at.registry, parent);
  return above === null || above.firstSharedAt !== null;
}

/**
 * Does something others can see or start work with it (18.1 c)? Then it is shared and goes to the
 * successor. A schedule or data of outsiders hands nothing over (owner's decision of 29 Dec 2026).
 * Where the product says nothing about a thing nobody may guess. His own outside account is never handed
 * on (18.1), so nothing keeps it.
 *
 * `"doubt"`: nobody can prove that it was private. That hands nothing over either, but this erasing has
 * no 30 days, so the thing gets them (`dateForNight`). `"unasked"`: doubt as well, and a product still has
 * to answer, so not even the end of the 30 days erases it.
 */
async function neededByOthers(
  at: Locked,
  children: readonly Child[],
  userId: string,
  soleUses: readonly string[] | undefined,
): Promise<Refusal | "doubt" | "unasked" | null> {
  const { missing, personal } = await factsOf(at, children);
  const used = await usedByOthers(at, personal, userId, soleUses);
  if (used === "yes") return refuse(409, "MUST_KEEP", { why: "used_by_others" });
  if (missing) return refuse(409, "FACTS_MISSING");
  if (used === "unasked") return used;
  return used !== "no" || (await unknownHistory(at, children, personal)) ? "doubt" : null;
}

/**
 * The night does not erase by the date alone. When a departure set it, by a lock or by the deletion of the
 * person, the rule of the hand-over is asked once more: a lot can happen in 30 days, and a run that found
 * the proof may have ended before it could hand over. Proven: the thing stays for its new owner. A product
 * that was not asked or did not answer: it waits. Asked and not proven: its 30 days are over, it goes. A
 * deletion of the person that is repeated after the date asks here too (`mayPurge`).
 *
 * Not asked for a date its owner set himself, for his own outside account, which nobody is ever handed
 * (18.1), and for what is on its way out already (24y.5).
 */
async function neededAtNight(
  at: Locked,
  children: readonly Child[],
  soleUses: readonly string[] | undefined,
): Promise<Refusal | null> {
  const { ref } = at;
  const leaver = await leaverWhoseDate(at);
  if (leaver === null) return null;
  const { personal } = await factsOf(at, children);
  if (personal.has(`${ref.type}/${ref.id}`) || (await erasingOutside(at))) return null;
  if (await seenByOthers(at, children, leaver.toLowerCase())) return refuse(409, "MUST_KEEP", { why: "shared" });
  const used = await usedByOthers(at, personal, leaver, soleUses);
  if (used === "yes") return refuse(409, "MUST_KEEP", { why: "used_by_others" });
  return used === "unasked" ? refuse(409, "ERASE_LATER", { why: NOT_ANSWERED }) : null;
}

/** Whose departure set the date, by a lock or by the deletion of the person. `null`: its owner did, or there is none. */
async function leaverWhoseDate({ tx, ref, thing }: Locked): Promise<string | null> {
  const leaver = thing.managedBy === null ? thing.ownerUserId : null;
  if (leaver === null) return null;
  return datedByLock(thing) || (await datedByDeparture(tx, ref, thing, leaver)) !== null ? leaver : null;
}

/** In `details.why` of `ERASE_LATER`: a product still has to say who else can use the thing. */
export const NOT_ANSWERED = "NOT_ANSWERED";

/** What the product says about the thing and its parts. `missing`: it says nothing about one of them. */
async function factsOf(at: Locked, children: readonly Child[]): Promise<{ missing: boolean; personal: Set<string> }> {
  const asked = new Map<RegisteredType, string[]>([[at.declared, [at.ref.id]]]);
  for (const { declared, id } of children) asked.set(declared, [...(asked.get(declared) ?? []), id]);
  const personal = new Set<string>();
  let missing = false;
  for (const [type, ids] of asked) {
    const answer = await type.offboardingFacts?.(at.tx, ids);
    for (const id of ids) {
      const its = answer?.get(id);
      if (its === undefined) missing = true;
      else if (its.personal === true) personal.add(`${type.name}/${id}`);
    }
  }
  return { missing, personal };
}

/**
 * 18.1 (c): does something that anybody else can see or start work with it, a part of it, or its container?
 * `"unasked"`: that depends on a product `soleUses` has no answer of. `"unclear"`: asked, and nobody knows.
 *
 * A part that takes its list from its container goes where the container goes, and that is judged with
 * everything in it. Whoever erases comes to the part first, the night and the deletion alike, so the
 * question is about the whole container. Something with an answer of its own (`personal`) follows nothing.
 */
async function usedByOthers(
  at: Locked,
  personal: ReadonlySet<string>,
  userId: string,
  soleUses: readonly string[] | undefined,
): Promise<"yes" | "no" | "unasked" | "unclear"> {
  const { tx, registry, ref } = at;
  const around = await aroundThing(tx, registry, ref);
  if (around === null) return "unclear";
  const { itself, parts } = around;
  const own = !personal.has(`${itself.type}/${itself.id}`);
  const container = own ? around.container : null;
  const things = [...(own ? [itself] : []), ...parts.filter(({ type, id }) => !personal.has(`${type}/${id}`))];
  // His own outside account goes with everything in it, so it keeps no part back either.
  if (container !== null && (await personalAmong(tx, typeOf(registry, container.type), [container.id])).size === 0) {
    things.push(container);
    const whole = await aroundThing(tx, registry, { ...container, organisationId: ref.organisationId });
    if (whole === null) return "unclear";
    for (const declared of new Set(whole.parts.map(({ type }) => typeOf(registry, type)))) {
      const ids = whole.parts.filter(({ type }) => type === declared.name).map(({ id }) => id);
      const accounts = await personalAmong(tx, declared, ids);
      things.push(...ids.filter((id) => !accounts.has(id)).map((id) => ({ type: declared.name, id })));
    }
  }
  const reach = await reachHere(tx, registry, { organisationId: ref.organisationId, userId }, await usersOf(tx, ref.organisationId, things));
  if (reach.others) return "yes";
  // Another product was asked before this transaction. Only what `soleUses` marks as used by others is
  // proof; a use it does not name began after the question, or nobody asked about it, and that is doubt.
  if (soleUses !== undefined && reach.elsewhere.some((principal) => soleUses.includes(provenOthers(principal)))) return "yes";
  const open = reach.elsewhere.filter((principal) => soleUses?.includes(principal) !== true);
  if (open.some((principal) => soleUses?.includes(notKnownThere(principal)) !== true)) return "unasked";
  return open.length > 0 || reach.unclear ? "unclear" : "no";
}

/**
 * Moved rows of which nobody knows whether they were shared are not "private" (18.1), and not shared
 * either. An offboarding gives them 30 locked days, and so does the deletion of a person.
 */
async function unknownHistory(at: Locked, children: readonly Child[], personal: ReadonlySet<string>): Promise<boolean> {
  const { ref, thing, parent, loaded } = at;
  if (children.some((child) => child.unknownHistory && !personal.has(`${child.declared.name}/${child.id}`))) return true;
  if (personal.has(`${ref.type}/${ref.id}`)) return false;
  if (loaded.privateHistory === "unknown") return true;
  if (!thing.inherits || parent === null) return false;
  return (await loadThing(at.tx, at.registry, parent))?.privateHistory !== "known";
}

/* ------------------------------------------------------- the two steps around an outside (24y.5) */

const outsideKey = (type: string, id: string): string => `${type}/${id}`;

export type PurgeStep =
  /** Every check, the marks, and `begin`. Erases nothing. */
  | { step: "check" }
  /** Every check again, then the erasing. `done`: `<type>/<id>` of what is gone outside. */
  | { step: "final"; done: ReadonlySet<string> };

export type PurgeStepResult =
  | WriteAccessResult
  /** After the check: what has to go outside, in this order, and since when the thing is due. */
  | { outside: ThingRef[]; dueSince: Date | null };

/**
 * One of the two steps of an erasing with something outside. For `erase.ts` alone, which has done what it
 * says is done: not in the barrel, and a test holds that nobody else imports it.
 */
export async function purgeStep(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: WriteAccessInput & Op<"purge">,
  step: PurgeStep,
): Promise<PurgeStepResult> {
  const refused = checkCaller(input);
  if (refused !== null) return refused;
  const { caller, ref } = input;
  if (caller.organisationId !== ref.organisationId) return NOT_FOUND();
  const locked = await lockFor(saveOf(tx, registry, input), input);
  if ("ok" in locked) return locked;
  const { at } = locked;
  const may = await mayPurge(at, input, caller, step.step === "final");
  if ("ok" in may) return may;
  const outside = [
    ...may.children.map((child) => ({ declared: child.declared, ref: { ...at.ref, type: child.declared.name, id: child.id } })),
    { declared: at.declared, ref: at.ref },
  ].filter(({ declared }) => declared.outsideErase !== undefined);
  if (step.step === "final") {
    // Something was added since: its outside is still there.
    if (outside.some((one) => !step.done.has(outsideKey(one.ref.type, one.ref.id)))) return refuse(409, "ERASE_LATER");
    return eraseAll(at, may, caller);
  }
  // Before anything goes outside: the last step could not write its lines, and the row would stay without it.
  requireEventIds(at, may.children);
  const dueSince = await markDue(at, input, caller, may.children);
  for (const one of outside) await one.declared.outsideErase?.begin(tx, { ...one.ref });
  return { outside: outside.map((one) => one.ref), dueSince };
}

/** The thing and everything in it can have a line in the protocol, which every erasing writes (24z.17 d). */
function requireEventIds(at: Locked, children: readonly Child[]): void {
  for (const { declared, id } of children) requireEventThing({ type: declared.name, id });
  requireEventThing(at.ref);
}

/**
 * The date from which the nightly job goes on when the outside is down, and from which it counts until
 * the alarm. The job itself comes only for what has one.
 */
async function markDue(at: Locked, input: Op<"purge">, caller: Caller | SystemCaller, children: readonly Child[]): Promise<Date | null> {
  const { thing, now, tx, ref, declared } = at;
  const erased = input.reason === "person-erased" ? (input.userId as string) : null;
  if (isSystem(caller) && erased === null) return thing.purgeAfter;
  const respelled = erased !== null && thing.ownerUserId !== erased;
  if (erased !== null) await spellOwner(at, children, erased);
  const purgeAfter = thing.purgeAfter !== null && thing.purgeAfter.getTime() <= now.getTime() ? thing.purgeAfter : now;
  if (thing.deletedAt !== null && purgeAfter === thing.purgeAfter && !respelled) return purgeAfter;

  await store(at, {
    marks: { deletedAt: thing.deletedAt ?? now, deletedBy: thing.deletedBy, lockedAt: thing.lockedAt, purgeAfter },
    ...(respelled ? { owner: { ownerUserId: erased, managedBy: null } } : {}),
  });
  // A date it had is its owner's, or has its mark already: here it only comes sooner.
  if (erased !== null && (thing.deletedAt === null || thing.purgeAfter === null)) await noteDeparture(at, erased);
  if (thing.deletedAt === null) {
    await insertEvents(at, ref, [{ action: "access.trashed", before: null, after: { byOwner: false, reason: "person-erased" } }]);
    if (thing.lockedAt === null) await declared.hooks?.onHidden?.(tx, ref, null);
  } else if (erased === null && thing.purgeAfter === null) {
    // It waited for its owner. His click is what lets the job erase it, so it is said as with `trash`.
    await insertEvents(at, ref, [{ action: "access.trashed", before: null, after: { byOwner: true } }]);
  }
  return purgeAfter;
}

/** The parts of a person who goes, in the spelling the nightly job compares with. */
async function spellOwner(at: Locked, children: readonly Child[], userId: string): Promise<void> {
  for (const { declared, id, ownerUserId } of children) {
    if (ownerUserId === null || ownerUserId === userId) continue;
    await at.tx.query(
      `UPDATE ${quoteIdentifier(declared.table)} SET ${quoteIdentifier(declared.columns.ownerUserId)} = $2
        WHERE ${quoteIdentifier(declared.columns.id)} = ${idParam(declared, "$1")} RETURNING 1`,
      [id, userId],
    );
  }
}

/* ------------------------------------------- a private account the erasing of its person left behind */

/**
 * After a refused `person-erased` of a private account: gives it the date from which the nightly purge
 * erases it, 30 days from now, and answers that date. In the caller's transaction. One that has a date
 * keeps it. One that is still at work goes into the trash.
 *
 * `null`, and nothing written, when it is not to be erased, or not yet: it is not there, not this
 * person's, or not his own outside account (`offboardingFacts`, `personal`); somebody else stands on its
 * list, or at work reads it through its container, so it goes to the successor (18.1); or the nightly
 * purge would refuse it, or take a part along that others work with.
 *
 * `soleUses`: from `askSoleUses`, asked before the transaction, unchanged. Without it a part that a thing
 * of another product works with holds the date back, also when that thing is only his.
 *
 * It asks for no caller and no level. Only for the server's own deletion of a person, never for a route.
 */
export async function eraseByNight(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { ref: ThingRef; userId: string; now?: Date; soleUses?: readonly string[] },
): Promise<{ purgeAfter: Date } | null> {
  const { ref, now } = input;
  if (typeof input.userId !== "string" || !isUuid(input.userId.toLowerCase())) {
    throw notAllowed("Erasing by night needs the person.");
  }
  const userId = input.userId.toLowerCase();
  const caller: SystemCaller = { system: true, service: "person-deletion", organisationId: ref.organisationId };
  const save = saveOf(tx, registry, { caller, ref, ...(now === undefined ? {} : { now }) });
  const { declared } = save;
  const locked = await lockThing(tx, registry, save.ref);
  if (!locked.found) return null;
  const { thing, parent } = locked.loaded;
  if (thing.managedBy !== null || !isTheirs(thing.ownerUserId, userId)) return null;
  if (!(await personalAmong(tx, declared, [ref.id])).has(ref.id)) return null;
  const named = async (one: AccessThing): Promise<boolean> =>
    (await loadEntries(tx, one)).some((entry) => meansOthers(entry.principal, userId));
  if (await named(thing)) return null;
  if (!putAway(thing) && thing.inherits && parent !== null) {
    if (parent.managedBy !== null || !isTheirs(parent.ownerUserId, userId) || (await named(parent))) return null;
  }
  const at: Locked = { ...save, loaded: locked.loaded, thing, parent, entries: await loadEntries(tx, save.ref) };
  const children = await childrenOf(at);
  if ((await nightRefuses(at, children, userId)) || (await partsStay(at, children, userId, input.soleUses))) return null;
  return dateForNight(at, children, userId);
}

/**
 * Gives a thing of a person who goes the date from which the nightly purge erases it, 30 days from now. One
 * that has a date keeps it. One that is still at work goes into the trash. The checks are the caller's.
 */
async function dateForNight(at: Locked, children: readonly Child[], userId: string): Promise<{ purgeAfter: Date }> {
  const { tx, thing, declared } = at;
  // A date the night could never keep: said now, not every night.
  requireEventIds(at, children);

  // The night compares the owners as they are spelled.
  await spellOwner(at, children, userId);
  const respelled = thing.ownerUserId !== userId;
  const present = putAway(thing) ? thing.purgeAfter : null;
  if (present !== null && !respelled) return { purgeAfter: present };
  const purgeAfter = present ?? lockEnd(at.now);
  await store(at, {
    marks: {
      deletedAt: putAway(thing) ? thing.deletedAt : at.now,
      deletedBy: thing.deletedBy,
      // Together with the date: `marksBeforeLock` knows the date of a lock by its distance.
      lockedAt: thing.lockedAt !== null && present === null ? at.now : thing.lockedAt,
      purgeAfter,
    },
    ...(respelled ? { owner: { ownerUserId: userId, managedBy: null } } : {}),
  });
  if (present === null) await noteDeparture(at, userId);
  if (!putAway(thing)) {
    await insertEvents(at, at.ref, [{ action: "access.trashed", before: null, after: { byOwner: false, reason: "person-erased" } }]);
    await declared.hooks?.onHidden?.(tx, at.ref, null);
  }
  return { purgeAfter };
}

/**
 * The mark beside a date that the deletion of a person set, in `access_offboarding_items`: one row of the
 * type `dated-<type>`. The columns of the thing cannot say it: who threw it away may be named or not, and
 * that name goes when its person is erased. `state` says what taking the date back means: `locked` = the
 * deletion itself put it away, `listed` = it lay in the trash before. The person stands where the case
 * stands, because a deletion needs none. The hyphen keeps the row out of the lists of things.
 */
export const datedType = (type: string): string => `dated-${type}`;

/**
 * The mark of the successor a case named, in the same table: `object_id` is the successor, `user_id` who
 * leaves. At most one for each person and organisation (`offboardingExecute`). The night reads it.
 */
export const SUCCESSOR_MARK = "case-successor";

/**
 * Only for a date the deletion set new. An old mark is replaced: it told of a date that is gone. What a
 * lock put away needs no mark: `unlock` tells by the lock itself.
 */
async function noteDeparture({ tx, ref, thing }: Locked, userId: string): Promise<void> {
  if (thing.lockedAt !== null) return;
  await forgetDeparture(tx, ref);
  await tx.query(
    `INSERT INTO access_offboarding_items
       (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version, state)
     VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7::int, $8) RETURNING 1`,
    [userId, ref.organisationId, userId, datedType(ref.type), ref.id, "private", thing.accessVersion, thing.deletedAt === null ? "locked" : "listed"],
  );
}

/** The date is gone, or the thing itself. */
async function forgetDeparture(tx: SqlExecutor, ref: ThingRef): Promise<void> {
  await tx.query(
    "DELETE FROM access_offboarding_items WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 RETURNING 1",
    [ref.organisationId, datedType(ref.type), ref.id],
  );
}

/**
 * Does a part stay when the account goes, although it is his? What others work with goes to the successor
 * (18.1), and the nightly purge does not ask for that: it takes along what lies in the thing. A part
 * without an owner is the account itself, so there only somebody on its list counts. A schedule or data of
 * outsiders hands no part over, so neither holds the date back (owner's decision of 29 Dec 2026). What
 * the product says nothing about stays. Doubt holds back here: `null` hands nothing over. A part that only
 * his own things work with, as `soleUses` says, goes along.
 */
async function partsStay(
  at: Locked,
  children: readonly Child[],
  userId: string,
  soleUses: readonly string[] | undefined,
): Promise<boolean> {
  const { tx, ref, loaded } = at;
  const noQuestion = new Set([`${ref.type}/${ref.id}`]);
  for (const type of new Set(children.map((child) => child.declared))) {
    const its = children.filter((child) => child.declared === type);
    const ids = its.map(({ id }) => id);
    const facts = await type.offboardingFacts?.(tx, ids);
    const { entries } = await namesOf(tx, ref.organisationId, type.name, ids);
    for (const { id, ownerUserId, inherits, everShared } of its) {
      const said = facts?.get(id);
      if (said === undefined) return true;
      if ((entries.get(id) ?? []).some((principal) => meansOthers(principal, userId))) return true;
      if (said.personal === true || ownerUserId === null) {
        noQuestion.add(`${type.name}/${id}`);
        continue;
      }
      if (everShared || (inherits && loaded.firstSharedAt !== null)) return true;
    }
  }
  return (await usedByOthers(at, noQuestion, userId, soleUses)) !== "no";
}

/** Row, parts, entries, waiting entries, blocked marks and consents of one thing (14). */
async function erase(
  at: Save,
  declared: RegisteredType,
  ref: ThingRef,
  after: object,
  caller: Caller | SystemCaller,
): Promise<void> {
  await insertEvents(at, ref, [{ action: "access.purged", before: null, after }]);
  // What it used in this product: the slots are gone with it. Other products are told by the outbox.
  const self = `thing:${at.registry.productKey}/${ref.type}/${ref.id}`;
  if (parsePrincipal(self) !== null) {
    const usedBy = usingPrincipalOrNull(at.registry, ref) ?? self;
    const slots = (await loadConsentsOf(at.tx, ref.organisationId, usedBy)).filter(
      (consent) => consent.slotOrKind !== ENTRY_CONSENT,
    );
    await recordConsentChanges(at, await endConsents(at.tx, slots, "unused", null, at.now));
  }
  await declared.hooks?.onPurge?.(at.tx, ref, askedBy(caller));
  for (const table of ["access_entries", "access_pending_entries", "access_blocked", "access_consents"]) {
    await at.tx.query(
      `DELETE FROM ${table} WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 RETURNING 1`,
      [ref.organisationId, ref.type, ref.id],
    );
  }
  await at.tx.query(
    `DELETE FROM ${quoteIdentifier(declared.table)}
      WHERE ${quoteIdentifier(declared.columns.id)} = ${idParam(declared, "$1")} RETURNING 1`,
    [ref.id],
  );
  await forgetDeparture(at.tx, ref);
  // What was asked for only because this thing was made from it (24k.7).
  if (declared.sources !== undefined) await endAllFormerSources(at.tx, at.registry, ref.organisationId, at.now);
}

function usingPrincipalOrNull(registry: AccessRegistry, ref: ThingRef): string | null {
  try {
    return usingPrincipal(registry, ref.type, ref.id);
  } catch (error) {
    if (error instanceof AccessUsageError) return null;
    throw error;
  }
}

/* -------------------------------------------------------------------- the product itself */

/** What a product may maintain by itself (10.5). Never a team, the company or `public`. */
const SYSTEM_KINDS: readonly PrincipalKind[] = ["user", "lab_group", "svc", "key", "runs", "thing", "cap"];

async function systemWrite(at: Locked, input: Op<"system">, caller: SystemCaller): Promise<WriteAccessResult> {
  const { thing, ref, tx } = at;
  const byConsent = caller.service === "consent";
  const current = new Map(at.entries.map((entry) => [entry.principal, entry]));
  const waiting = new Map((await loadWaiting(tx, ref)).map((entry) => [entry.principal, entry]));
  const blockedRows = await tx.query<{ principal: string }>(
    `SELECT principal FROM access_blocked WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3`,
    [ref.organisationId, ref.type, ref.id],
  );
  const blocked = new Set(blockedRows.map((row) => row.principal));
  const ownerPrincipal = thing.ownerUserId === null ? null : P.user(thing.ownerUserId);
  const next = mapOf(at.entries);
  const skipped = new Set<string>();
  const settled: string[] = [];
  const given: Array<{ principal: string; circle: readonly string[] }> = [];

  for (const { principal, level } of input.set ?? []) {
    const parsed = parsePrincipal(principal);
    const asked = waiting.get(principal);
    // A waiting entry was checked when a person asked for it, so any kind may come out of it.
    const known = byConsent && asked !== undefined && RANK[asked.level] >= RANK[level];
    const fits =
      parsed !== null &&
      (SYSTEM_KINDS.includes(parsed.kind) || known) &&
      (parsed.organisationId === null || parsed.organisationId === ref.organisationId) &&
      (parsed.kind !== "lab_group" || parsed.productKey === at.registry.productKey);
    if (!fits) throw new AccessUsageError("PRINCIPAL_INVALID", "The product cannot maintain an entry for this principal.");
    if (RANK[level] === undefined) throw new AccessUsageError("LEVEL_INVALID", "This is no level.");
    if (principal === ownerPrincipal) continue;
    const has = current.get(principal);
    if (byConsent) {
      settled.push(principal);
      // A yes gives what was asked. It never takes away.
      if (has !== undefined && RANK[has.level] >= RANK[level]) continue;
    } else {
      // What a person decided about this principal stands: removed by hand, or set by hand. And the
      // product never lowers, whoever wrote the entry: a job that repeats itself would undo a move.
      const lowers = has !== undefined && RANK[has.level] > RANK[level];
      if (blocked.has(principal) || lowers || (has !== undefined && has.origin === "person" && has.level !== level)) {
        skipped.add(principal);
        continue;
      }
      if (has?.level === level) continue;
    }
    if (needsEntryConsent(principal)) {
      const circle = input.circles?.[principal];
      if (circle !== undefined) given.push({ principal, circle });
      else {
        const present = await loadConsents(tx, ref, { usedBy: principal, slotOrKind: ENTRY_CONSENT });
        if (!present.some((consent) => consent.givenAt !== null)) {
          throw new AccessUsageError("CONSENT_MISSING", "This entry needs a consent row: name its circle.");
        }
      }
    }
    next.set(principal, { principal, level });
  }
  const removed: string[] = [];
  for (const principal of input.remove ?? []) {
    const has = current.get(principal);
    if (has === undefined) continue;
    if (!byConsent && has.origin === "person") {
      skipped.add(principal);
      continue;
    }
    next.delete(principal);
    removed.push(principal);
  }

  const mark = markOf(at);
  const events = listEvents(at.entries, next, input.reason === "product" ? undefined : input.reason, mark);
  const publicChanged = current.get(P.public)?.level !== next.get(P.public)?.level;
  if (publicChanged) {
    events.push({
      action: "access.public_changed",
      before: { level: current.get(P.public)?.level ?? null },
      after: { level: next.get(P.public)?.level ?? null, ...mark },
    });
  }
  const changed = events.length > 0;
  const version = changed
    ? await store(at, {
        entries: next,
        origin: byConsent ? "person" : "system",
        grantedBy: byConsent ? at.actor.personUserId : null,
      })
    : thing.accessVersion;
  for (const { principal, circle } of given) {
    const changes = await giveConsent(
      tx,
      { ref, usedBy: principal, slotOrKind: ENTRY_CONSENT },
      { circle, givenBy: thing.ownerUserId, requestedBy: null, origin: "system", now: at.now, registry: at.registry },
    );
    await recordConsentChanges(at, changes);
  }
  await endEntryConsents(at, removed, "unused");
  await forget(at, "access_pending_entries", settled.filter((principal) => waiting.has(principal)));
  await forget(at, "access_blocked", settled.filter((principal) => blocked.has(principal)));
  await insertEvents(at, ref, events);
  const compared = compareLists(
    thing,
    listOf(thing, at.entries),
    listOf(thing, [...next.values()]),
    at.parent,
  );
  await tellHooks(at, {
    wider: compared.widened,
    narrower: compared.narrowed,
    ownerChanged: false,
    publicChanged,
  });
  return { ...done(at, version, changed), skipped: [...skipped] };
}

/* ------------------------------------------------------------------- offboarding, emergency */

async function offboard(at: Locked, input: Op<"offboard">): Promise<WriteAccessResult> {
  const { thing, ref, tx, declared } = at;
  if (!isUuid(input.caseId)) throw notAllowed("Offboarding needs its case.");
  const why = { reason: "offboarding" };

  if (input.action === "drop-person") {
    if (!isUuid(input.userId)) throw notAllowed("drop-person needs the person.");
    const principal = P.user(input.userId);
    await forget(at, "access_pending_entries", [principal]);
    await forget(at, "access_blocked", [principal]);
    if (!at.entries.some((entry) => entry.principal === principal)) return done(at, thing.accessVersion, false);
    return replaceList(at, { without: [principal], reason: "offboarding" });
  }

  const items = await tx.query<{ user_id: string }>(
    `SELECT user_id::text AS user_id FROM access_offboarding_items
      WHERE case_id = $1::uuid AND organisation_id = $2 AND object_type = $3 AND object_id = $4`,
    [input.caseId, ref.organisationId, ref.type, ref.id],
  );
  const leaver = items[0]?.user_id;
  // Exactly the stored items are worked on (18.1), so a thing of somebody else is a mistake.
  if (leaver === undefined) throw notAllowed("This thing is not on the list of the case.");

  switch (input.action) {
    case "transfer": {
      if (input.toUserId !== undefined && (!isUuid(input.toUserId) || input.toUserId === leaver)) {
        throw notAllowed("The successor is another person.");
      }
      const owner =
        input.toUserId === undefined
          ? { ownerUserId: null, managedBy: placeOf(at.registry, ref.organisationId) }
          : { ownerUserId: input.toUserId, managedBy: null };
      if (thing.ownerUserId === owner.ownerUserId && thing.managedBy === owner.managedBy) {
        return done(at, thing.accessVersion, false);
      }
      // Somebody else owns it by now: not a thing of this case any more.
      if (thing.ownerUserId !== leaver) return CONFLICT();
      const without = [P.user(leaver), ...(input.toUserId === undefined ? [] : [P.user(input.toUserId)])];
      const dated = await datedByDeparture(tx, ref, thing, leaver);
      if (dated === null) return replaceList(at, { without, owner, reason: "owner" });
      // Dated while nobody could prove it, and proven since: with that date the night would erase a shared thing.
      if (await erasingOutside(at)) return refuse(409, "ERASING");
      const open = await undate(at, dated);
      const written = await replaceList(open.at, { without, owner, reason: "owner" });
      return written.ok ? { ...written, stopped: open.stopped } : written;
    }
    case "lock": {
      if (thing.ownerUserId !== leaver) return CONFLICT();
      if (thing.lockedAt !== null) return done(at, thing.accessVersion, false);
      // Of a kept type only the person's own outside account is ever locked, and it gets its date (24z.16).
      // No date that is refused every night: `eraseByNight` gives one when nothing stands against it (24z.17 a).
      const dated = thing.purgeAfter === null && !(await nightRefuses(at, await childrenOf(at), null));
      const version = await store(at, {
        marks: {
          deletedAt: thing.deletedAt,
          deletedBy: thing.deletedBy,
          lockedAt: at.now,
          // A date its owner started himself stays: `unlock` has to find it again.
          purgeAfter: thing.purgeAfter ?? (dated ? lockEnd(at.now) : null),
        },
      });
      await insertEvents(at, ref, [
        { action: "access.trashed", before: null, after: { byOwner: false, ...why } },
      ]);
      await declared.hooks?.onHidden?.(tx, ref, null);
      return done(at, version, true);
    }
    case "unlock": {
      if (thing.lockedAt === null) return done(at, thing.accessVersion, false);
      // Its outside may be gone already, so it does not come back (24y.5). Any other code is a word about
      // a restore, and the lock was none.
      if (await erasingOutside(at)) return refuse(409, "ERASING");
      const open = await takeOff(at, marksBeforeLock(thing), why.reason);
      return { ...done(at, open.at.thing.accessVersion, true), stopped: open.stopped };
    }
  }
}

/** Has the step outside of an erasing begun (24y.5)? Any other code of `beforeRestore` is a word about a restore. */
async function erasingOutside({ tx, registry, ref, declared }: Save): Promise<boolean> {
  return hasOutsideErase(registry, ref.type) && (await declared.beforeRestore?.(tx, ref))?.code === "ERASING";
}

/** What the deletion of a person did to a thing: put it away, or only dated what lay in the trash before. */
type Dated = "put-away" | "only-dated";

/**
 * Did the deletion of this person set the date of the thing (`noteDeparture`)? Never told by who stands in
 * `deletedBy`. `null`: no, so the date is its owner's. What a lock holds is `unlock`'s.
 */
async function datedByDeparture(tx: SqlExecutor, ref: ThingRef, thing: AccessThing, userId: string): Promise<Dated | null> {
  if (thing.deletedAt === null || thing.purgeAfter === null || thing.lockedAt !== null) return null;
  const rows = await tx.query<{ state: string }>(
    `SELECT state FROM access_offboarding_items
      WHERE organisation_id = $1 AND user_id = $2 AND object_type = $3 AND object_id = $4`,
    [ref.organisationId, userId, datedType(ref.type), ref.id],
  );
  if (rows[0] === undefined) return null;
  return rows[0].state === "locked" ? "put-away" : "only-dated";
}

/**
 * Takes back what the deletion wrote. What it had put into the trash itself comes out, and the product
 * hears of it. What lay there before lies there again without a date, whoever had thrown it away.
 */
async function undate(at: Locked, dated: Dated): Promise<{ at: Locked; stopped: string[] }> {
  await forgetDeparture(at.tx, at.ref);
  return takeOff(at, dated === "put-away" ? NO_MARKS : undatedMarks(at.thing), "person-erased");
}

/** No lock and no date. What lies in the trash stays there, waiting for its owner. */
const undatedMarks = ({ deletedAt, deletedBy }: AccessThing): Marks =>
  deletedAt === null ? NO_MARKS : { deletedAt, deletedBy, lockedAt: null, purgeAfter: null };

/** Takes a lock or a date off. What is at work again is shown, and the product hears of it. */
async function takeOff(at: Locked, marks: Marks, reason: string): Promise<{ at: Locked; stopped: string[] }> {
  const { thing, tx, ref, declared } = at;
  const inTrash = marks.deletedAt !== null;
  const accessVersion = await store(at, { marks });
  await insertEvents(at, ref, [
    { action: "access.restored", before: null, after: inTrash ? { reason, inTrash } : { reason } },
  ]);
  const stopped = inTrash ? [] : await declared.hooks?.onShown?.(tx, ref);
  return { at: { ...at, thing: { ...thing, ...marks, accessVersion } }, stopped: [...(stopped ?? [])] };
}

/**
 * The night may not erase a thing of a person who left: others use it, something of others lies in it, or
 * the law keeps it. Nobody comes back for it, because the platform closes the case of a departure after 30
 * days without another call. So the night finishes it here, under the lock and with the same decision:
 * lock and date go, and it gets a new owner. What takes its list from something that has a new owner by now
 * goes to that owner, who reads it already. Everything else goes to the successor the case named, and
 * without one to the place that takes over then, whose admins see it. Nobody is asked again whether the
 * successor may still have it: his own departure takes his name off.
 *
 * `null`, and nothing written: no departure put it away, it is his own outside account, its erasing outside
 * has begun, nobody decided about its type, or it is not settled (another product still has to answer).
 * For the nightly job alone, in the transaction in which the purge was refused. Not in the barrel.
 */
export async function handOnAtNight(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { ref: ThingRef; now: Date; soleUses?: readonly string[] },
): Promise<HandedOnWhy | null> {
  const { organisationId } = input.ref;
  const caller: SystemCaller = { system: true, service: "purge-job", organisationId };
  const save = saveOf(tx, registry, { caller, ref: input.ref, now: input.now });
  const locked = await lockThing(tx, registry, save.ref);
  if (!locked.found || save.declared.retention === undefined) return null;
  const { thing, parent } = locked.loaded;
  const leaver = thing.managedBy === null ? thing.ownerUserId : null;
  if (leaver === null) return null;
  const dated = await datedByDeparture(tx, save.ref, thing, leaver);
  if (thing.lockedAt === null && dated === null) return null;

  const at: Locked = { ...save, loaded: locked.loaded, thing, parent, entries: await loadEntries(tx, save.ref) };
  const children = await childrenOf(at);
  const { personal } = await factsOf(at, children);
  if (personal.has(`${save.ref.type}/${save.ref.id}`) || (await erasingOutside(at))) return null;
  const why = await staysWhy(at, children, leaver, input.soleUses);
  if (why === null) return null;

  // Also a date he had set in the trash before the lock: with it the night would find the thing again tomorrow.
  const open = dated === null ? await takeOff(at, undatedMarks(thing), "offboarding") : await undate(at, dated);
  const above = thing.inherits && parent !== null && !isTheirs(parent.ownerUserId, leaver.toLowerCase()) ? parent : null;
  const successor = above === null ? await successorOf(tx, organisationId, leaver) : null;
  const owner =
    above !== null
      ? { ownerUserId: above.ownerUserId, managedBy: above.managedBy }
      : { ownerUserId: successor, managedBy: successor === null ? placeOf(registry, organisationId) : null };
  const without = [P.user(leaver), ...(owner.ownerUserId === null ? [] : [P.user(owner.ownerUserId)])];
  await replaceList(open.at, { without, owner, reason: "owner" });
  return why;
}
export type HandedOnWhy = "used_by_others" | "shared" | "contains_others" | "kept_by_law";

/** Whom the case of this person named. `null`: nobody, he came back, or the successor left as well. */
async function successorOf(tx: SqlExecutor, organisationId: string, leaver: string): Promise<string | null> {
  const rows = await tx.query<{ id: string }>(
    `SELECT object_id AS id FROM access_offboarding_items
      WHERE organisation_id = $1 AND user_id = $2 AND object_type = $3 ORDER BY created_at DESC, object_id LIMIT 1`,
    [organisationId, leaver.toLowerCase(), SUCCESSOR_MARK],
  );
  return rows[0]?.id ?? null;
}

/** Why the night must not erase it, in the order of `mayPurge`. `null`: it may, or it has to wait. */
async function staysWhy(
  at: Locked,
  children: readonly Child[],
  leaver: string,
  soleUses: readonly string[] | undefined,
): Promise<HandedOnWhy | null> {
  if (await isKept(at, "night")) return "kept_by_law";
  if (ofOthers(at.thing, children, leaver.toLowerCase()).length > 0) return "contains_others";
  const refused = await neededAtNight(at, children, soleUses);
  if (refused === null || refused.code !== "MUST_KEEP") return null;
  return (refused.details as { why: "used_by_others" | "shared" }).why;
}

/**
 * The person is back: takes the date off a thing the deletion had dated for the night. Not in the
 * barrel. `null`, and nothing written: it is not there, not this person's, not dated that way, or its
 * erasing outside has begun. Otherwise what the inventory would have called it, and its version.
 */
export async function giveBack(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { ref: ThingRef; userId: string; now: Date },
): Promise<{ group: "private" | "unknown"; version: number } | null> {
  const caller: SystemCaller = { system: true, service: "offboarding", organisationId: input.ref.organisationId };
  const save = saveOf(tx, registry, { caller, ref: input.ref, now: input.now });
  const locked = await lockThing(tx, registry, save.ref);
  if (!locked.found) return null;
  const { thing, parent, privateHistory } = locked.loaded;
  if (thing.managedBy !== null || !isTheirs(thing.ownerUserId, input.userId)) return null;
  const dated = await datedByDeparture(tx, save.ref, thing, input.userId);
  if (dated === null || (await erasingOutside(save))) return null;
  const { at } = await undate({ ...save, loaded: locked.loaded, thing, parent, entries: await loadEntries(tx, save.ref) }, dated);
  return { group: privateHistory === "unknown" ? "unknown" : "private", version: at.thing.accessVersion };
}

/**
 * The person of an earlier case leaves again, and the return in between never reached this product
 * (24z.22 d): what that case locked gets the 30 days of this departure. For the inventory alone, which
 * knows that another case locked the thing: a second look of the same case must not move the date. Not
 * in the barrel.
 *
 * `false`, and nothing written: the thing is not there, not this person's or not locked; it has no date,
 * or one its owner started in the trash; its date is the later one; or its erasing outside has begun, and
 * the night goes on with that. No line in the protocol and no hook: nobody sees more or less than before.
 */
export async function lockLonger(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { ref: ThingRef; userId: string; now: Date },
): Promise<boolean> {
  const { ref, userId, now } = input;
  const caller: SystemCaller = { system: true, service: "offboarding", organisationId: ref.organisationId };
  const save = saveOf(tx, registry, { caller, ref, now });
  const locked = await lockThing(tx, registry, save.ref);
  if (!locked.found) return false;
  const { thing, parent } = locked.loaded;
  if (thing.managedBy !== null || thing.ownerUserId !== userId || !datedByLock(thing)) return false;
  const purgeAfter = lockEnd(save.now);
  if (thing.purgeAfter !== null && thing.purgeAfter.getTime() >= purgeAfter.getTime()) return false;
  if (await erasingOutside(save)) return false;
  const at: Locked = { ...save, loaded: locked.loaded, thing, parent, entries: await loadEntries(tx, save.ref) };
  // Both together: the distance of the two is what tells the date of a lock from the owner's.
  await store(at, { marks: { deletedAt: thing.deletedAt, deletedBy: thing.deletedBy, lockedAt: save.now, purgeAfter } });
  return true;
}

const lockEnd = (lockedAt: Date): Date => new Date(lockedAt.getTime() + PURGE_AFTER_MS);

/**
 * Did a lock set the date of this thing? In the trash only when it stands exactly 30 days after `lockedAt`,
 * or it is the owner's. Outside of the trash an owner has no date, so any date there is the lock's.
 */
const datedByLock = ({ deletedAt, lockedAt, purgeAfter }: AccessThing): boolean =>
  lockedAt !== null && purgeAfter !== null && (deletedAt === null || purgeAfter.getTime() === lockEnd(lockedAt).getTime());

/**
 * The marks without what the lock set. The four columns are enough to tell: the lock leaves
 * `deletedAt` and `deletedBy` alone and sets `purgeAfter` only where there was none, always to the
 * end of its own 30 days. Any other date is the owner's.
 */
function marksBeforeLock(thing: AccessThing): Marks {
  if (thing.deletedAt === null) return NO_MARKS;
  return {
    deletedAt: thing.deletedAt,
    deletedBy: thing.deletedBy,
    lockedAt: null,
    purgeAfter: datedByLock(thing) ? null : thing.purgeAfter,
  };
}

/** Takes entries off, and changes the owner if asked, with everything that goes with it. */
async function replaceList(
  at: Locked,
  change: {
    without: readonly string[];
    owner?: { ownerUserId: string | null; managedBy: string | null };
    reason: string;
  },
): Promise<WriteAccessResult> {
  const { thing } = at;
  const next = mapOf(at.entries);
  for (const principal of change.without) next.delete(principal);
  const version = await store(at, {
    entries: next,
    ...(change.owner === undefined ? {} : { owner: change.owner }),
  });
  const events: PlannedEvent[] = [];
  if (change.owner !== undefined) {
    events.push({
      action: "access.owner_changed",
      before: { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy },
      after: { ...change.owner },
    });
  }
  events.push(...listEvents(at.entries, next, change.reason, markOf(at)));
  await insertEvents(at, at.ref, events);
  const compared = compareLists(
    thing,
    listOf(thing, at.entries),
    { ...listOf(thing, [...next.values()]), ...(change.owner ?? {}) },
    at.parent,
  );
  await tellHooks(at, {
    wider: compared.widened,
    narrower: compared.narrowed,
    ownerChanged: change.owner !== undefined,
    publicChanged: false,
  });
  return done(at, version, true);
}

/**
 * The emergency route (13.3). It removes `org:<org>` and says nothing: "no such thing", "no such
 * entry" and "another organisation" are one and the same answer.
 *
 * An entry of the company that only waits for the owner of a used thing (12.2) goes as well: nobody
 * would share again, and it would come in by itself with the last yes.
 *
 * With the company goes every yes for a slot (24m.8), also on what the thing contains and what was
 * open only through it: otherwise an agent of the whole company would go on using it. The entries of
 * teams, persons and agents stay, and so do the consents behind them.
 *
 * The product is not asked (24m.7 does not name it): this only takes away, and the route answers the
 * same for every thing.
 */
async function emergencyUnshare(save: Save, caller: Caller): Promise<WriteAccessResult> {
  const admins = P.orgAdmins(caller.organisationId);
  if (caller.emergency !== true || !caller.principals.includes(admins)) return refuse(403, "FORBIDDEN");
  const nothing = done(save, 0, false);
  if (caller.organisationId !== save.ref.organisationId) return nothing;
  const locked = await lockThing(save.tx, save.registry, save.ref);
  if (!locked.found) return locked.reason === "moved" ? CONFLICT() : nothing;
  const { thing, parent } = locked.loaded;
  const entries = await loadEntries(save.tx, save.ref);
  const org = P.org(caller.organisationId);
  const entry = entries.find((candidate) => candidate.principal === org);
  const waiting = (await loadWaiting(save.tx, save.ref)).find((candidate) => candidate.principal === org);
  if ((entry === undefined && waiting === undefined) || (thing.ownerUserId !== null && !isPersonId(thing.ownerUserId))) return nothing;
  const at: Locked = { ...save, loaded: locked.loaded, thing, parent, entries };
  await forget(at, "access_pending_entries", [org]);
  if (entry === undefined) {
    // The list stays as it is. The owner is told all the same: somebody undid what he had asked for.
    const gone: EntryInput[] = [{ principal: org, level: (waiting as { level: StoredLevel }).level }];
    await insertEvents(at, at.ref, listEvents(gone, new Map(), "emergency", { ...markOf(at), waiting: true }));
    return done(at, thing.accessVersion, true);
  }
  const result = await replaceList(at, { without: [org], reason: "emergency" });
  if (entry.origin === "system") await block(at, [org]);
  const how = { actorUserId: at.actor.personUserId, now: at.now, keepEntries: true };
  for (const ref of [at.ref, ...(await openThrough(at, org))]) await endOn(at.tx, at.registry, ref, "owner", how);
  return result;
}

/**
 * What the thing contains and what this principal reached only through it, as far as something works
 * with it. Locked, like every thing whose consents change.
 */
async function openThrough(at: Save, principal: string): Promise<ThingRef[]> {
  const { organisationId } = at.ref;
  const inside = (await childrenOf(at)).filter((child) => child.inherits);
  const found: ThingRef[] = [];
  for (const type of new Set(inside.map((child) => child.declared.name))) {
    const ids = inside.filter((child) => child.declared.name === type).map(({ id }) => id);
    const rows = await at.tx.query<{ id: string }>(
      `SELECT DISTINCT c.object_id AS id FROM access_consents AS c
        WHERE c.organisation_id = $1 AND c.object_type = $2 AND c.object_id = ANY($3::text[]) AND c.ended_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM access_entries AS e
             WHERE e.organisation_id = c.organisation_id AND e.object_type = c.object_type
               AND e.object_id = c.object_id AND e.principal = $4)
        ORDER BY 1`,
      [organisationId, type, ids, principal],
    );
    found.push(...rows.map(({ id }) => ({ type, id, organisationId })));
  }
  return found;
}

/* --------------------------------------------------------------- the end of consents (12.3, 24m.8) */

/** Ends rows and, for `entry`, takes the entry off in the same transaction (12.3). */
export async function finishConsents(
  tx: SqlExecutor,
  registry: AccessRegistry,
  caller: Caller | SystemCaller,
  consents: readonly AccessConsent[],
  reason: ConsentEndReason,
  now: Date,
): Promise<number> {
  const save = consentSave(tx, registry, caller, now);
  const changes = await endConsents(tx, consents, reason, save.actor.personUserId, now);
  await recordConsentChanges(save, changes);
  for (const { consent } of changes) {
    if (consent.givenAt === null) continue;
    if (consent.slotOrKind !== ENTRY_CONSENT) {
      // The owner took his yes back: nothing beside it keeps the slot open (12.1 rule 6).
      await endNobodyAsked(tx, consent.ref, consent, reason, now);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(registry.types, consent.ref.type)) continue;
    const result = await writeAccess(tx, registry, {
      ref: consent.ref,
      caller: {
        system: true,
        service: "consent",
        organisationId: consent.ref.organisationId,
        actorUserId: save.actor.personUserId,
      },
      now,
      op: "system",
      remove: [consent.usedBy],
      reason: "consent",
    });
    if (!result.ok && result.code === "OWNER_INVALID") {
      // The clearing list of the migration (19.1): the thing has no keys, so there are none to write
      // again. Its entry goes with the consent all the same, or it would count once an owner is found.
      await tx.query(
        `DELETE FROM access_entries
          WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND principal = $4 RETURNING 1`,
        [consent.ref.organisationId, consent.ref.type, consent.ref.id, consent.usedBy],
      );
      continue;
    }
    // The thing is gone: so is its entry, and the reconcile job clears what is left.
    if (!result.ok && result.code !== "NOT_FOUND") {
      throw new Error(`The entry of an ended consent was not removed: ${result.code}`);
    }
  }
  return changes.length;
}

const END_REASONS: readonly string[] = ["owner", "unused", "offboarded"] satisfies EndConsentsOnReason[];
const rowPlace = (consent: AccessConsent): string => consentPlace(placeOfRow(consent));

/**
 * Things leave the slots of a using thing: their rows end, and with them what was asked for only
 * because they were made from it. The used things have to be locked. Answers how many rows ended.
 */
export async function leaveSlots(
  tx: SqlExecutor,
  registry: AccessRegistry,
  caller: SystemCaller,
  input: { usedBy: string; slot?: string | undefined; ref?: { type: string; id: string } | undefined; now: Date },
): Promise<number> {
  const { organisationId } = caller;
  const { usedBy, slot, ref, now } = input;
  const wanted = (consent: AccessConsent): boolean =>
    (slot === undefined || consent.slotOrKind === slot) &&
    (ref === undefined || (consent.ref.type === ref.type && consent.ref.id === ref.id));
  // Before anything is judged: what leaves now is no reason for a question any more, a no included.
  await markLeft(tx, organisationId, usedBy, { slot, ref });
  const all = await loadConsentsOf(tx, organisationId, usedBy);
  const chosen = all.filter(wanted);
  // What it is made from was asked for in the same slot. Unless something else in that slot still
  // needs it, that yes is over as well, and an open question must not hold anybody back.
  const over = await sourcePlaces(tx, registry, organisationId, chosen.map(placeOfRow));
  const others = all.filter((consent) => !wanted(consent) && !over.has(rowPlace(consent)));
  const rest = await sourcePlaces(tx, registry, organisationId, others.map(placeOfRow));
  // A thing whose owner said no is still in the slot, and an open question goes on for it (24l.4).
  const refused = over.size === 0 ? [] : await placesStillFilled(tx, organisationId, usedBy);
  const waits = await sourcePlaces(tx, registry, organisationId, refused);
  const gone = all.filter((consent) => {
    const key = rowPlace(consent);
    return wanted(consent) || (over.has(key) && !rest.has(key) && !(consent.givenAt === null && waits.has(key)));
  });
  const ended = await finishConsents(tx, registry, caller, gone, "unused", now);
  // The used thing may be gone already, or made from something else by now (24k.7).
  const former = await endFormerSources(tx, registry, { organisationId, usedBy, now });
  return ended + former.size;
}

async function endOn(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  reason: EndConsentsOnReason,
  { actorUserId = null, now = new Date(), keepEntries = false }: RestOptions & { keepEntries?: boolean },
): Promise<number> {
  const { organisationId, type, id } = ref;
  const caller: SystemCaller = { system: true, service: "consent", organisationId, actorUserId };
  // Whoever works with it, or whose no is remembered: that no ends with the thing as well.
  const using = await tx.query<{ name: string }>(
    `SELECT DISTINCT used_by AS name FROM access_consents
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3
        AND (ended_at IS NULL${reason === "unused" ? " OR end_reason <> 'unused'" : ""}) ORDER BY 1`,
    [organisationId, type, id],
  );
  let ended = 0;
  for (const { name: usedBy } of using) {
    if (reason === "unused") {
      ended += await leaveSlots(tx, registry, caller, { usedBy, ref: { type, id }, now });
      continue;
    }
    const its = (await loadConsentsOf(tx, organisationId, usedBy)).filter(
      (consent) =>
        consent.ref.type === type && consent.ref.id === id && !(keepEntries && consent.slotOrKind === ENTRY_CONSENT),
    );
    // It still sits in the slot, like after a no: what it is made from is asked for as before (24l.4).
    ended += await finishConsents(tx, registry, caller, its, reason, now);
  }
  return ended;
}

/**
 * Ends every consent on one used thing, every question about it, and every row that says nobody had
 * to be asked (24m.8), in the transaction of the change that is the reason for it. An entry that
 * lives by such a consent goes with it. `unused` ends what `endConsentsFor` would end if every using
 * thing took it out, and holds back the same: what something else in a slot still needs.
 *
 * For the product's own code only: it checks who may, and no route of this package hands a reason or
 * a thing in here. The same call twice ends nothing. `ended` counts rows; a thing nobody works with,
 * or of another organisation, is `0`.
 */
export async function endConsentsOn(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  reason: EndConsentsOnReason,
  options: RestOptions = {},
): Promise<{ ended: number }> {
  if (!END_REASONS.includes(reason)) throw notAllowed("Consents on a thing end with owner, unused or offboarded.");
  typeOf(registry, ref.type);
  // Like every write: the thing first, then its rows. It may be gone already.
  await lockThing(tx, registry, ref);
  return { ended: await endOn(tx, registry, ref, reason, options) };
}

/* ------------------------------------------------------------------- a thing at rest (24m.6) */

const HOLD_REASON = /^[a-z][a-z0-9_-]{0,39}$/;

function mustRest(at: Locked): void {
  if (at.declared.heldColumn === undefined) {
    throw notAllowed(`The type ${at.declared.name} declares no heldColumn, so nothing of it can be held.`);
  }
}

/** The change of who is in, and what the hooks and the mirror have to hear, when a thing starts or ends its rest. */
async function restChanged(at: Locked, now: { thing: AccessThing; parent: AccessThing | null }, events: PlannedEvent[]): Promise<void> {
  const list = listOf(at.thing, at.entries);
  await insertEvents(at, at.ref, events);
  // The row was read before: its keys are those of the other state.
  const compared = compareLists(at.thing, list, list, at.parent, now.parent, withList(now.thing, list));
  await tellHooks(at, {
    wider: compared.widened,
    narrower: compared.narrowed,
    ownerChanged: false,
    publicChanged:
      atRest(at.thing, at.parent) !== atRest(now.thing, now.parent) && at.entries.some((entry) => entry.principal === P.public),
  });
}

/**
 * Every contained thing with entries of its own: they count together with those of the container
 * (24m.6), so its keys change as well, whether it inherits or not. One without entries has none
 * that could change. Called after the container was written, with its row as it is now.
 */
async function restInside(at: Locked, above: AccessThing, eventsOf: (child: Locked) => PlannedEvent[]): Promise<void> {
  const { tx, registry, ref } = at;
  const children = await childrenOf(at);
  for (const name of new Set(children.map((child) => child.declared.name))) {
    const ids = children.filter((child) => child.declared.name === name).map(({ id }) => id);
    const rows = await tx.query<{ id: string }>(
      `SELECT DISTINCT object_id AS id FROM access_entries
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[]) ORDER BY 1`,
      [ref.organisationId, name, ids],
    );
    const things = await loadThings(tx, registry, name, ref.organisationId, rows.map(({ id }) => id));
    for (const [id, loaded] of things) {
      const its = { type: name, id, organisationId: ref.organisationId };
      const { thing } = loaded;
      // The clearing list of the migration has no keys and gets none (19.1).
      if (thing.ownerUserId !== null && !isPersonId(thing.ownerUserId)) continue;
      const child: Locked = {
        ...at,
        declared: typeOf(registry, name),
        ref: its,
        loaded,
        thing,
        parent: above,
        entries: await loadEntries(tx, its),
      };
      await store(child, { rested: true });
      await restChanged({ ...child, parent: at.thing }, { thing, parent: above }, eventsOf(child));
    }
  }
}

/**
 * The reason as an event may say it. The product can fill the column in its own INSERT with any text,
 * and that could be a sentence with a name in it: only the short word of `hold` leaves the product.
 */
const saidReason = (heldAs: string): string => (HOLD_REASON.test(heldAs) ? heldAs : "other");

/** Puts a thing at rest: from now on only its owner and the managers of its place count. Tells nobody. */
async function holdThing(at: Locked, input: Op<"hold">): Promise<WriteAccessResult> {
  mustRest(at);
  const { reason } = input;
  if (typeof reason !== "string" || !HOLD_REASON.test(reason)) {
    throw notAllowed("The reason of a hold is one short word: a-z, 0-9, _ and -, at most 40 characters.");
  }
  const { heldAs } = at.loaded;
  if (heldAs === reason) return done(at, at.thing.accessVersion, false);
  const version = await store(at, { held: reason });
  const thing: AccessThing = { ...at.thing, held: true };
  const event = (before: string | undefined): PlannedEvent => ({
    action: "access.paused",
    before: before === undefined ? null : { held: true, reason: saidReason(before) },
    after: { held: true, reason },
  });
  // Only the word changed: everything it contains rests already.
  if (heldAs === undefined) await restInside(at, thing, () => [event(undefined)]);
  await restChanged(at, { thing, parent: at.parent }, [event(heldAs)]);
  return done(at, version, true);
}

/** The list as the first release opens it: the events of a new share, so that its people are told. */
function firstShare(entries: readonly AccessEntry[]): PlannedEvent[] {
  const opened = entries.find((entry) => entry.principal === P.public);
  const first: EventMark = { first: true };
  return [
    ...(opened === undefined
      ? []
      : [{ action: "access.public_changed" as const, before: { level: null }, after: { level: opened.level, ...first } }]),
    ...listEvents([], mapOf(entries), undefined, first),
  ];
}

/**
 * Ends the rest: the stored list counts again. `first` = a new thing goes out for the first time,
 * and its people hear of it like of a new share. Every other release is silent.
 */
async function releaseThing(at: Locked, input: Op<"release">): Promise<WriteAccessResult> {
  mustRest(at);
  const { heldAs } = at.loaded;
  if (heldAs === undefined) return done(at, at.thing.accessVersion, false);
  const first = input.first === true;
  const { held: _held, ...thing } = at.thing;
  const version = await store(at, { held: null });
  const event: PlannedEvent = {
    action: "access.resumed",
    before: { held: true, reason: saidReason(heldAs) },
    after: { held: false, first },
  };
  // A part somebody had access to before the container was held is no news to him.
  await restInside(at, thing, (child) => [event, ...(first && child.loaded.firstSharedAt === null ? firstShare(child.entries) : [])]);
  await restChanged(at, { thing, parent: at.parent }, [event, ...(first ? firstShare(at.entries) : [])]);
  return done(at, version, true);
}

/** Who did it, for the protocol, and when. */
export interface RestOptions {
  actorUserId?: string | null;
  now?: Date;
}

function byProduct(ref: ThingRef, { actorUserId = null, now }: RestOptions) {
  const caller: SystemCaller = { system: true, service: "product-sync", organisationId: ref.organisationId, actorUserId };
  return { ref, caller, ...(now === undefined ? {} : { now }) };
}

/**
 * Puts a thing at rest (24m.6), in the transaction of the change that is the reason for it. For the
 * product's own code only: it checks who may, and no route of this package leads here. `reason` is
 * what stands in the `heldColumn`. The same reason twice changes nothing.
 */
export async function hold(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  reason: string,
  options: RestOptions = {},
): Promise<WriteAccessResult> {
  return writeAccess(tx, registry, { ...byProduct(ref, options), op: "hold", reason });
}

/** The end of it. `first: true` for the first release of a new thing. A thing that is not held stays as it is. */
export async function release(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  { first = false, ...options }: RestOptions & { first?: boolean } = {},
): Promise<WriteAccessResult> {
  return writeAccess(tx, registry, { ...byProduct(ref, options), op: "release", first });
}

/* ----------------------------------------------------------------------------- migration */

/** Is this row still as the migration left it, so that a second run may replace it (19.2)? */
function untouched(at: Locked): boolean {
  return at.thing.accessVersion === 1 && at.entries.every((entry) => entry.origin !== "person");
}

async function migrate(at: Locked, input: Op<"migrate">): Promise<WriteAccessResult> {
  const { state } = input;
  const { ref, tx, thing } = at;
  if (!untouched(at)) return refuse(409, "ALREADY_MANAGED");
  if (state.ownerUserId !== null) P.user(state.ownerUserId);
  const owners = (state.ownerUserId === null ? 0 : 1) + (state.managedBy === null ? 0 : 1);
  const contained = thing.parentId !== null && state.inherits;
  if (owners !== 1 && !(owners === 0 && contained)) {
    throw notAllowed("A migrated thing has exactly one owner or place, or inherits from its parent.");
  }
  if (state.inherits && thing.parentId === null) throw notAllowed("Only a contained thing inherits.");

  const ownerPrincipal = state.ownerUserId === null ? null : P.user(state.ownerUserId);
  const entries = new Map<string, EntryInput & { origin: EntryOrigin }>();
  for (const entry of state.entries) {
    const parsed = parsePrincipal(entry.principal);
    if (parsed === null || (parsed.organisationId !== null && parsed.organisationId !== ref.organisationId)) {
      throw new AccessUsageError("PRINCIPAL_INVALID", "This principal cannot stand on a thing of this organisation.");
    }
    if (RANK[entry.level] === undefined || (parsed.kind === "public" && entry.level === "change")) {
      throw new AccessUsageError("LEVEL_INVALID", "This principal cannot have this level.");
    }
    // A grant of the owner to himself, and the lower of two sources for one principal (19.1).
    if (entry.principal === ownerPrincipal) continue;
    const has = entries.get(entry.principal);
    if (has !== undefined && RANK[has.level] >= RANK[entry.level]) continue;
    entries.set(entry.principal, {
      principal: entry.principal,
      level: entry.level,
      origin: entry.origin ?? "migration",
    });
    const agreed = state.consents.some(
      (consent) => consent.usedBy === entry.principal && consent.slotOrKind === ENTRY_CONSENT,
    );
    if (needsEntryConsent(entry.principal) && !agreed) {
      throw new AccessUsageError("CONSENT_MISSING", "A cap or thing entry comes with its consent (12.3).");
    }
  }

  const version = await store(at, {
    entries,
    owner: { ownerUserId: state.ownerUserId, managedBy: state.managedBy },
    inherits: state.inherits,
    migrated: {
      firstSharedAt: state.firstSharedAt ?? (hasPeople([...entries.values()]) && !atRest(thing, at.parent) ? at.now : null),
      privateHistory: state.privateHistory,
    },
  });
  for (const table of ["access_blocked", "access_consents"]) {
    // Everything of an earlier rehearsal. Nobody else wrote yet: the version is still 1.
    await tx.query(
      `DELETE FROM ${table} WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 RETURNING 1`,
      [ref.organisationId, ref.type, ref.id],
    );
  }
  await block(at, [...new Set(state.blocked)]);
  for (const consent of state.consents) {
    await giveConsent(
      tx,
      { ref, usedBy: consent.usedBy, slotOrKind: consent.slotOrKind },
      {
        circle: consent.circle,
        scope: consent.scope,
        givenBy: null,
        requestedBy: null,
        origin: "migration",
        now: at.now,
      },
    );
  }
  // No event: the report of the migration is the record (16.5).
  return done(at, version, true);
}

/* ----------------------------------------------------------------------------- reconcile */

/** What one night found, with what it could not finish. */
export interface ReconcileAccessOutcome extends ReconcileAccessResult {
  /**
   * Things whose keys are still wrong, because a hook of their type failed: the correction was taken
   * back with everything the hooks had written. The next night tries again. Missing when there is none.
   */
  notRepaired?: Array<{ type: string; id: string }>;
}

/** The same with what only the log says. */
interface Night extends ReconcileAccessOutcome {
  /** Repaired, but nobody could say for which organisation, so no hook heard of it. */
  untold: Array<{ type: string; id: string }>;
}

/**
 * The nightly check (11.2): `accessKeys` of every thing computed again from its owner and its
 * entries. A difference is always a bug somewhere, so it is repaired AND reported. It must not
 * run before the migration of an organisation is complete.
 *
 * Whoever went by the wrong keys has to hear of it, so a correction tells the hooks of the type like
 * any other change of a list, in its transaction (24z.22 s).
 */
export async function reconcileAccess(input: ReconcileAccessInput): Promise<ReconcileAccessOutcome> {
  const size = input.batch ?? 500;
  if (!Number.isInteger(size) || size < 1) {
    throw new AccessUsageError("FILTER_INVALID", "batch is a whole number from 1 on.");
  }
  const night: Night = { checked: 0, repaired: [], orphansDeleted: 0, ownerProblems: [], untold: [] };
  for (const declared of Object.values(input.registry.types)) {
    let after: string | null = null;
    for (;;) {
      const batch: { last: string | null; rows: number } = await input.transaction((tx) =>
        reconcileBatch(tx, input.registry, declared, after, size, night),
      );
      if (batch.last === null || batch.rows < size) break;
      after = batch.last;
    }
    night.orphansDeleted += await input.transaction((tx) => deleteOrphans(tx, declared));
  }
  const { untold, ...result } = night;
  const machineManaged = result.machineManaged ?? [];
  const notRepaired = result.notRepaired ?? [];
  if ([result.repaired, notRepaired, result.ownerProblems, machineManaged].some((things) => things.length > 0)) {
    const log = input.log ?? ((entry) => console.error(`[access] ${entry.code} ${entry.message}`, entry.detail ?? {}));
    if (result.repaired.length > 0) {
      log({
        level: "error",
        code: "ACCESS_KEYS_DRIFT",
        message: `${result.repaired.length} things had wrong access keys. They were repaired.`,
        detail: { count: result.repaired.length, things: result.repaired },
      });
    }
    if (notRepaired.length > 0) {
      // Not the error of the hook: it may quote a title.
      log({
        level: "error",
        code: "ACCESS_KEYS_NOT_REPAIRED",
        message: `${notRepaired.length} things keep wrong access keys, because a hook of their type failed. They are tried again the next night.`,
        detail: { count: notRepaired.length, things: notRepaired },
      });
    }
    if (untold.length > 0) {
      log({
        level: "error",
        code: "ACCESS_REPAIR_UNTOLD",
        message: `${untold.length} things were repaired and no hook was told, because their organisation is not known.`,
        detail: { count: untold.length, things: untold },
      });
    }
    if (result.ownerProblems.length > 0) {
      log({
        level: "error",
        code: "ACCESS_OWNER_RULE",
        message: `${result.ownerProblems.length} things break the one-owner rule.`,
        detail: { count: result.ownerProblems.length, things: result.ownerProblems },
      });
    }
    if (machineManaged.length > 0) {
      log({
        level: "error",
        code: "ACCESS_MACHINE_MANAGES",
        message: `${machineManaged.length} things are managed by a group that keys and runs carry. Hand them over to a person or to another group.`,
        detail: { count: machineManaged.length, things: machineManaged },
      });
    }
  }
  return result;
}

interface ReconcileRow {
  id: string;
  org: string | null;
  owner: string | null;
  managed: string | null;
  inherits: boolean;
  parent: string | null;
  keys: string[];
  held?: boolean;
}

/** Which of these containers are at rest, now. */
async function heldAmong(tx: SqlExecutor, above: RegisteredType, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (above.heldColumn === undefined || ids.length === 0) return new Set();
  const id = quoteIdentifier(above.columns.id);
  const cast = above.idType === "uuid" ? "$1::text[]::uuid[]" : "$1::text[]";
  const rows = await tx.query<{ id: string }>(
    `SELECT ${id}::text AS id FROM ${quoteIdentifier(above.table)}
      WHERE ${id} = ANY(${cast}) AND ${quoteIdentifier(above.heldColumn)} IS NOT NULL`,
    [[...new Set(ids)]],
  );
  return new Set(rows.map((row) => row.id));
}

/** What a correction of the keys did for the people behind them. A key nobody can read stands for itself. */
function changeOfKeys(before: readonly string[], after: readonly string[]): AccessChange {
  const ranks = (keys: readonly string[]): Map<string, number> => {
    const found = new Map<string, number>();
    for (const key of keys) {
      const entry = decodeEntry(key);
      const name = entry?.principal ?? key;
      const rank = entry === null ? 1 : entry.level === "own" ? RANK.change + 1 : RANK[entry.level];
      found.set(name, Math.max(rank, found.get(name) ?? 0));
    }
    return found;
  };
  const only = (keys: readonly string[], part: (key: string) => boolean): string => [...new Set(keys.filter(part))].sort().join();
  const differs = (part: (key: string) => boolean): boolean => only(before, part) !== only(after, part);
  const old = ranks(before);
  const now = ranks(after);
  return {
    wider: [...now].some(([name, rank]) => rank > (old.get(name) ?? 0)),
    narrower: [...old].some(([name, rank]) => rank > (now.get(name) ?? 0)),
    ownerChanged: differs((key) => key.endsWith("=own")),
    publicChanged: differs((key) => key.startsWith(`${P.public}=`)),
  };
}

/**
 * The organisation of a row whose type has no column for it: that of its container, else the one its own
 * list names, else the only one in these tables, because such a type lies in a schema of one organisation
 * (6.7). `null` when that names none or several: a hook with the wrong one would do harm somewhere else.
 */
async function organisationOfRow(
  tx: SqlExecutor,
  registry: AccessRegistry,
  declared: RegisteredType,
  parentId: string | null,
  listed: ReadonlySet<string>,
): Promise<string | null> {
  if (declared.parent !== undefined && parentId !== null) {
    const above = typeOf(registry, declared.parent.type);
    if (above.columns.organisationId !== null) {
      const rows = await tx.query<{ org: string | null }>(
        `SELECT ${quoteIdentifier(above.columns.organisationId)}::text AS org FROM ${quoteIdentifier(above.table)}
          WHERE ${quoteIdentifier(above.columns.id)} = ${idParam(above, "$1")}`,
        [parentId],
      );
      return rows[0]?.org ?? null;
    }
  }
  const [one, another] = listed;
  if (one !== undefined) return another === undefined ? one : null;
  const known = await tx.query<{ org: string }>(
    `SELECT organisation_id::text AS org FROM access_entries UNION SELECT organisation_id::text FROM access_consents
      UNION SELECT organisation_id::text FROM access_events LIMIT 2`,
    [],
  );
  return known.length === 1 ? (known[0] as { org: string }).org : null;
}

/** Runs `work` so that its failure takes back what it wrote and nothing else. Did it work? */
async function onItsOwn(tx: SqlExecutor, work: () => Promise<void>): Promise<boolean> {
  await tx.query("SAVEPOINT access_repair", []);
  let worked = true;
  try {
    await work();
  } catch {
    worked = false;
    await tx.query("ROLLBACK TO SAVEPOINT access_repair", []);
  }
  await tx.query("RELEASE SAVEPOINT access_repair", []);
  return worked;
}

async function reconcileBatch(
  tx: SqlExecutor,
  registry: AccessRegistry,
  declared: RegisteredType,
  after: string | null,
  size: number,
  result: Night,
): Promise<{ last: string | null; rows: number }> {
  const { columns } = declared;
  const id = quoteIdentifier(columns.id);
  const org = columns.organisationId === null ? "NULL" : `${quoteIdentifier(columns.organisationId)}::text`;
  const parent = declared.parent === undefined ? "NULL" : `${quoteIdentifier(declared.parent.column)}::text`;
  const rows = await tx.query<ReconcileRow>(
    `SELECT ${id}::text AS id, ${org} AS org, ${quoteIdentifier(columns.ownerUserId)}::text AS owner,
            ${quoteIdentifier(columns.managedBy)} AS managed, ${quoteIdentifier(columns.inherits)} AS inherits,
            ${parent} AS parent, ${quoteIdentifier(columns.accessKeys)} AS keys${
              declared.heldColumn === undefined ? "" : `, ${quoteIdentifier(declared.heldColumn)} IS NOT NULL AS held`
            }
       FROM ${quoteIdentifier(declared.table)}
      ${after === null ? "" : `WHERE ${id} > ${idParam(declared, "$1")}`}
      ORDER BY ${id} LIMIT ${size} FOR UPDATE SKIP LOCKED`,
    after === null ? [] : [after],
  );
  if (rows.length === 0) return { last: null, rows: 0 };
  // Asked only now that the rows are locked. A hold writes the container first and its parts after:
  // read together with the parts, the container could still look free, and they would be opened again.
  const parentIds = rows.map((row) => row.parent).filter((one): one is string => one !== null);
  const resting = declared.parent === undefined ? new Set<string>() : await heldAmong(tx, typeOf(registry, declared.parent.type), parentIds);
  const entries = await tx.query<{ org: string; id: string; principal: string; level: StoredLevel }>(
    `SELECT organisation_id::text AS org, object_id AS id, principal, level FROM access_entries
      WHERE object_type = $1 AND object_id = ANY($2::text[])`,
    [declared.name, rows.map((row) => row.id)],
  );
  const byThing = new Map<string, AccessEntry[]>();
  const orgOf = new Map(rows.map((row) => [row.id, row.org]));
  const listedOrgs = new Map<string, Set<string>>();
  for (const entry of entries) {
    const its = orgOf.get(entry.id) ?? null;
    if (its !== null && its !== entry.org) continue;
    const list = byThing.get(entry.id) ?? [];
    list.push({ principal: entry.principal, level: entry.level, grantedBy: null, grantedAt: new Date(0), origin: "person" });
    byThing.set(entry.id, list);
    listedOrgs.set(entry.id, (listedOrgs.get(entry.id) ?? new Set()).add(entry.org));
  }
  const tells = declared.hooks?.onNarrowed !== undefined || declared.hooks?.onAccessChanged !== undefined;
  for (const row of rows) {
    result.checked += 1;
    const its = byThing.get(row.id) ?? [];
    const owner = row.owner || null;
    const managedBy = row.managed || null;
    // Not a person: the clearing list of the migration. It has no key and gets none (19.1).
    if (owner !== null && !isPersonId(owner)) continue;
    if (isGroupWithoutPerson(registry, managedBy)) (result.machineManaged ??= []).push({ type: declared.name, id: row.id });
    if (owner === null && managedBy === null && its.length === 0 && row.keys.length === 0 && !row.inherits) continue;
    const inside = row.inherits && row.parent !== null && owner === null && managedBy === null;
    if ((owner !== null) === (managedBy !== null) && !inside) {
      // Two owners or none. Writing keys would break the database's own check; a person decides.
      result.ownerProblems.push({ type: declared.name, id: row.id });
      continue;
    }
    const held = row.held === true || (row.parent !== null && resting.has(row.parent));
    const keys = accessKeysOf({ ownerUserId: owner, managedBy, entries: its, held });
    if (keys.length === row.keys.length && keys.every((key, index) => key === row.keys[index])) continue;
    const thing = { type: declared.name, id: row.id };
    const write = async (): Promise<void> => {
      await tx.query(
        `UPDATE ${quoteIdentifier(declared.table)} SET ${quoteIdentifier(columns.accessKeys)} = $2::text[]
          WHERE ${id} = ${idParam(declared, "$1")} RETURNING 1`,
        [row.id, keys],
      );
    };
    if (!tells) {
      await write();
      result.repaired.push(thing);
      continue;
    }
    // With the column, a row that names no organisation belongs to a catalogue: no list knows it.
    const organisationId =
      columns.organisationId === null
        ? await organisationOfRow(tx, registry, declared, row.parent, listedOrgs.get(row.id) ?? new Set())
        : row.org;
    const repaired = await onItsOwn(tx, async () => {
      await write();
      if (organisationId !== null) await tellHooks({ tx, declared, ref: { ...thing, organisationId } }, changeOfKeys(row.keys, keys));
    });
    if (!repaired) {
      (result.notRepaired ??= []).push(thing);
      continue;
    }
    if (organisationId === null && columns.organisationId === null) result.untold.push(thing);
    result.repaired.push(thing);
  }
  return { last: (rows[rows.length - 1] as ReconcileRow).id, rows: rows.length };
}

/** Rows of the access tables whose thing was deleted past `purge`. */
async function deleteOrphans(tx: SqlExecutor, declared: RegisteredType): Promise<number> {
  const { columns } = declared;
  const thingId = `t.${quoteIdentifier(columns.id)}${declared.idType === "uuid" ? "::text" : ""}`;
  const sameOrg =
    columns.organisationId === null ? "" : ` AND t.${quoteIdentifier(columns.organisationId)} = a.organisation_id`;
  let deleted = 0;
  for (const table of ["access_entries", "access_pending_entries", "access_blocked", "access_consents"]) {
    const rows = await tx.query(
      `DELETE FROM ${table} AS a WHERE a.object_type = $1 AND NOT EXISTS (
         SELECT 1 FROM ${quoteIdentifier(declared.table)} AS t WHERE ${thingId} = a.object_id${sameOrg}
       ) RETURNING 1`,
      [declared.name],
    );
    deleted += rows.length;
  }
  return deleted;
}

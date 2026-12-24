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
  ENTRY_CONSENT,
  asLive,
  askConsent,
  circleOf,
  consentNeeded,
  endConsents,
  giveConsent,
  listedPrincipals,
  loadConsents,
  loadConsentsOf,
  needsEntryConsent,
  sortedCircle,
  usingPrincipal,
  type ConsentChange,
} from "./consents";
import {
  idParam,
  isPersonId,
  isUuid,
  loadEntries,
  loadThing,
  loadThings,
  loadWaiting,
  lockThing,
  type LoadedThing,
} from "./executor";
import { quoteIdentifier } from "./filters";
import { accessKeysOf, canPurge, canRestore, levelOf } from "./levels";
import {
  checkRefusal,
  circleForCreate,
  compareLists,
  consentRequired,
  entryEvents,
  gainedThroughParent,
  hasPeople,
  holdsBack,
  ownershipForCreate,
  packed,
  planAccessChange,
  unconfirmed,
  type EntryChange,
  type ListState,
  type PlannedEvent,
} from "./patch";
import { P, countingPrincipals, parsePrincipal } from "./principals";
import { placeOf, typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessChange,
  type AccessEntry,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type EntryInput,
  type EntryOrigin,
  type EventVia,
  type Ownership,
  type PrincipalKind,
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

interface Actor {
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

/** Who acted, for the protocol (6.2, columns `actor_user_id`, `via`, `key_id`). */
function actorOf(registry: AccessRegistry, caller: Caller | SystemCaller): Actor {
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
  /** Is the parent shared with anybody? For `firstSharedAt` of a thing that inherits (6.3). */
  parentShared?: boolean;
  /** The migration writes these itself and leaves the version at 1. */
  migrated?: { firstSharedAt: Date | null; privateHistory: "known" | "unknown" };
}

function placeholders(params: unknown[]): (value: unknown) => string {
  return (value) => `$${params.push(value)}`;
}

/** Steps 4 and 5 of 10.5: the difference of the entries, then the thing. Returns the version. */
async function store(at: Locked, change: Change): Promise<number> {
  const { tx, declared, ref, now, thing } = at;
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
  const keys = accessKeysOf({
    ...owner,
    entries: [...next.values()].map((entry) => ({ ...entry, grantedBy: null, grantedAt: now, origin: "person" })),
  });
  const version = change.migrated === undefined ? thing.accessVersion + 1 : thing.accessVersion;
  const shared = hasPeople([...next.values()]) || (inherits && change.parentShared === true);
  const firstSharedAt =
    change.migrated?.firstSharedAt ?? at.loaded.firstSharedAt ?? (shared ? now : null);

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
  return version;
}

async function tellHooks(at: Locked, change: AccessChange): Promise<void> {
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
  return entryEvents(changes);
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
        (service === "purge-job" || (service === "product-sync" && input.reason === "expired"))) ||
      (input.op === "system" && (service === "product-sync" || service === "consent")) ||
      (input.op === "offboard" &&
        (service === "offboarding" || (service === "person-deletion" && input.action === "drop-person"))) ||
      (input.op === "migrate" && service === "migration");
    if (!fits) throw notAllowed(`The service ${service} cannot do "${op}".`);
    if (caller.organisationId !== input.ref.organisationId) {
      throw notAllowed("The thing belongs to another organisation than the job.");
    }
    return null;
  }
  if (!CALLER_OPS.includes(op)) throw notAllowed(`"${op}" is an operation of the system.`);
  if (input.op === "purge" && input.reason !== undefined) {
    throw notAllowed("Only the system purges for a reason of its own.");
  }
  if (HUMAN_OPS.includes(op) && caller.humanPresent !== true) return refuse(403, "HUMAN_ONLY");
  return null;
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
  const save: Save = {
    tx,
    registry,
    declared: typeOf(registry, ref.type),
    ref: { type: ref.type, id: ref.id, organisationId: ref.organisationId },
    now: input.now ?? new Date(),
    actor: actorOf(registry, caller),
    batchId: crypto.randomUUID(),
    eventIds: [],
  };
  if (input.op === "emergency-unshare") return emergencyUnshare(save, caller as Caller);
  if (caller.organisationId !== ref.organisationId) return NOT_FOUND();
  if (input.op === "create" && countingPrincipals(caller as Caller).length === 0) {
    return refuse(403, "FORBIDDEN");
  }

  const toParentId = input.op === "move" ? input.toParentId : null;
  const locked = await lockThing(tx, registry, ref, toParentId);
  if (!locked.found) return locked.reason === "moved" ? CONFLICT() : NOT_FOUND();
  const { thing, parent } = locked.loaded;
  if (input.op !== "create" && input.op !== "migrate" && thing.ownerUserId !== null && !isPersonId(thing.ownerUserId)) {
    // The clearing list of the migration (19.1): nobody sees it, and it stays as it is.
    return isSystem(caller) ? refuse(409, "OWNER_INVALID") : NOT_FOUND();
  }
  const at: Locked = {
    ...save,
    loaded: locked.loaded,
    thing,
    parent,
    entries: await loadEntries(tx, ref),
  };

  switch (input.op) {
    case "create":
      return create(at, input, caller as Caller);
    case "patch":
      return applyPatch(at, input, caller as Caller);
    case "move":
      return move(at, input, caller as Caller, locked.target);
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

async function create(at: Locked, input: Op<"create">, caller: Caller): Promise<WriteAccessResult> {
  const { thing, parent, registry } = at;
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
  await insertEvents(at, at.ref, listEvents([], entries));
  await tellHooks(at, { wider: entries.size > 0, narrower: false, ownerChanged: false, publicChanged: false });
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
  const contained = Object.values(registry.types).filter(
    (type) => type.parent?.type === ref.type && type.usedThings !== undefined,
  );
  for (const type of contained) {
    const { columns } = type;
    const rows = await tx.query<{ id: string }>(
      `SELECT ${quoteIdentifier(columns.id)}::text AS id FROM ${quoteIdentifier(type.table)}
        WHERE ${quoteIdentifier(type.parent?.column as string)} = ${idParam(declared, "$1")}
          AND ${quoteIdentifier(columns.inherits)} ORDER BY 1`,
      [ref.id],
    );
    const things = await loadThings(tx, registry, type.name, ref.organisationId, rows.map((row) => row.id));
    for (const [id, { thing }] of things) {
      const used = [...((await type.usedThings?.(tx, { ...ref, type: type.name, id })) ?? [])];
      if (used.length > 0) {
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
      if (!answers.some((answer) => isAnswerFor(answer, item, by))) return null;
      continue;
    }
    const usedBy = usingPrincipal(at.registry, by?.type ?? at.ref.type, by?.id ?? at.ref.id);
    const ref: ThingRef = { type: item.type, id: item.id, organisationId: at.ref.organisationId };
    const found = await loadThing(at.tx, at.registry, ref);
    if (found === null) continue;
    const present = await loadConsents(at.tx, ref, { usedBy, slotOrKind: item.slot });
    const need = consentNeeded({
      used: asLive(found.thing),
      usedParent: asLive(found.parent),
      usedBy,
      actor: caller,
      circle: principals,
      live: present.find((consent) => consent.givenAt !== null) ?? null,
    });
    const mine = !need.needed && need.reason === "owner";
    if (!mine && !need.needed) continue;
    const missing = need.needed ? need.missing : [...principals];
    answers.push({
      ...(by === undefined ? {} : { by }),
      ref: { product: item.product, type: item.type, id: item.id },
      slot: item.slot,
      ownerName: null,
      actorIsOwner: mine,
      status: "missing",
      principals: missing,
    });
    local.push({ ref, usedBy, slot: item.slot, scope: item.scope, mine, missing, own });
  }
  return { answers, local };
}

interface LocalUse {
  ref: ThingRef;
  usedBy: string;
  slot: string;
  scope: Record<string, unknown> | undefined;
  mine: boolean;
  missing: string[];
  /** Whom a contained thing is for by itself. */
  own: string[];
}

/**
 * The consents of this product behind a wider list. Sharing his own is a person's consent, for
 * everybody the using thing is for now (12.1 rule 2). About the things of others he asks.
 */
async function settleLocal(at: Locked, local: readonly LocalUse[], circle: readonly string[]): Promise<void> {
  const person = at.actor.personUserId;
  for (const use of local) {
    const key = { ref: use.ref, usedBy: use.usedBy, slotOrKind: use.slot };
    if (use.mine) {
      const whole = sortedCircle([...circle, ...use.own]);
      const given = { circle: whole, scope: use.scope, givenBy: person, requestedBy: person, origin: "person" as const };
      await recordConsentChanges(at, await giveConsent(at.tx, key, { ...given, now: at.now }));
    } else {
      const asked = await askConsent(at.tx, key, {
        circle: use.missing,
        scope: use.scope,
        requestedLevel: null,
        requestedBy: person as string,
        now: at.now,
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
    planned = planAccessChange({ ...facts, used: used.answers });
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
      await recordConsentChanges(at, await giveConsent(tx, key, { ...given, now: at.now }));
    } else {
      const asked = await askConsent(tx, key, {
        circle: consent.circle,
        requestedLevel: consent.requestedLevel ?? null,
        requestedBy: person as string,
        now: at.now,
      });
      await recordConsentChanges(at, asked.changes);
    }
  }
  const owner = plan.owner ?? { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy };
  const inherited = plan.inherits ?? thing.inherits;
  const above = inherited && parent !== null ? [...listedPrincipals(parent, null).keys()] : [];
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
  const gained = gainedThroughParent(thing, { inherits: thing.inherits, parent }, { inherits, parent: target });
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
  const compared = compareLists(thing, before, { ...before, inherits }, parent, target);
  const version = await store(at, {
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
  ]);
  await settleLocal(at, local, [...circleOf({ ...thing, entries: at.entries }), ...gained]);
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
  if (!again) await declared.hooks?.onHidden?.(at.tx, ref);
  return { ...done(at, version, true), purgeAfter };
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
    }>(
      `SELECT ${quoteIdentifier(columns.id)}::text AS id, ${quoteIdentifier(columns.ownerUserId)}::text AS owner,
              ${quoteIdentifier(columns.managedBy)} AS managed, ${quoteIdentifier(columns.inherits)} AS inherits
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
      });
    }
  }
  return children;
}

async function purge(
  at: Locked,
  input: Op<"purge">,
  caller: Caller | SystemCaller,
): Promise<WriteAccessResult> {
  const { thing, ref, declared } = at;
  const byPerson = !isSystem(caller);
  const expired = input.reason === "expired";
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
  } else {
    if (thing.deletedAt === null && thing.lockedAt === null) return refuse(409, "NOT_IN_TRASH");
    if (thing.purgeAfter === null || thing.purgeAfter.getTime() >= at.now.getTime()) return refuse(409, "NOT_DUE");
    // Nothing offboarding locked is erased for a type that never said it may be (10.1).
    if (thing.lockedAt !== null && retention === undefined) return refuse(409, "MUST_KEEP");
  }

  const children = await childrenOf(at);
  if (retention === "keep" || children.some((child) => child.declared.retention === "keep")) {
    return refuse(409, "MUST_KEEP");
  }
  // Whose a contained thing is does not depend on whose list it takes over (10.3: the owner stays).
  // Only one that names nobody belongs to the container's owner.
  const others = children.filter(
    (child) =>
      (!child.inherits || child.ownerUserId !== null || child.managedBy !== null) &&
      (child.ownerUserId !== thing.ownerUserId || child.managedBy !== thing.managedBy),
  );
  if (others.length > 0) return refuse(409, "CONTAINS_OTHER_OWNERS", { count: others.length });
  const place = thing.managedBy === null ? null : parsePrincipal(thing.managedBy)?.group;
  if (byPerson && (place === "org-admins" || place === "product-admins") && input.confirm !== true) {
    return refuse(409, "CONFIRM_REQUIRED");
  }

  const after = expired ? { reason: "expired" } : byPerson ? { byOwner: true } : {};
  for (const child of children) {
    await erase(at, child.declared, { ...ref, type: child.declared.name, id: child.id }, after);
  }
  await erase(at, declared, ref, after);
  return done(at, thing.accessVersion, true);
}

/** Row, parts, entries, waiting entries, blocked marks and consents of one thing (14). */
async function erase(at: Save, declared: RegisteredType, ref: ThingRef, after: object): Promise<void> {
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
  await declared.hooks?.onPurge?.(at.tx, ref);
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
      // What a person decided about this principal stands: removed by hand, or set by hand.
      if (blocked.has(principal) || (has !== undefined && has.origin === "person" && has.level !== level)) {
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

  const events = listEvents(at.entries, next, input.reason === "product" ? undefined : input.reason);
  const publicChanged = current.get(P.public)?.level !== next.get(P.public)?.level;
  if (publicChanged) {
    events.push({
      action: "access.public_changed",
      before: { level: current.get(P.public)?.level ?? null },
      after: { level: next.get(P.public)?.level ?? null },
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
      { circle, givenBy: thing.ownerUserId, requestedBy: null, origin: "system", now: at.now },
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
      return replaceList(at, { without, owner, reason: "owner" });
    }
    case "lock": {
      if (thing.ownerUserId !== leaver) return CONFLICT();
      if (thing.lockedAt !== null) return done(at, thing.accessVersion, false);
      const erasable = declared.retention !== undefined && declared.retention !== "keep";
      const version = await store(at, {
        marks: {
          deletedAt: thing.deletedAt,
          deletedBy: thing.deletedBy,
          lockedAt: at.now,
          // A date its owner started himself stays: `unlock` has to find it again.
          purgeAfter: thing.purgeAfter ?? (erasable ? lockEnd(at.now) : null),
        },
      });
      await insertEvents(at, ref, [
        { action: "access.trashed", before: null, after: { byOwner: false, ...why } },
      ]);
      await declared.hooks?.onHidden?.(tx, ref);
      return done(at, version, true);
    }
    case "unlock": {
      if (thing.lockedAt === null) return done(at, thing.accessVersion, false);
      const marks = marksBeforeLock(thing);
      const inTrash = marks.deletedAt !== null;
      const version = await store(at, { marks });
      await insertEvents(at, ref, [
        { action: "access.restored", before: null, after: inTrash ? { ...why, inTrash } : why },
      ]);
      const stopped = inTrash ? [] : await declared.hooks?.onShown?.(tx, ref);
      return { ...done(at, version, true), stopped: [...(stopped ?? [])] };
    }
  }
}

const lockEnd = (lockedAt: Date): Date => new Date(lockedAt.getTime() + PURGE_AFTER_MS);

/**
 * The marks without what the lock set. The four columns are enough to tell: the lock leaves
 * `deletedAt` and `deletedBy` alone and sets `purgeAfter` only where there was none, always to the
 * end of its own 30 days. Any other date is the owner's.
 */
function marksBeforeLock(thing: AccessThing): Marks {
  if (thing.deletedAt === null) return NO_MARKS;
  const setByLock =
    thing.lockedAt !== null && thing.purgeAfter?.getTime() === lockEnd(thing.lockedAt).getTime();
  return {
    deletedAt: thing.deletedAt,
    deletedBy: thing.deletedBy,
    lockedAt: null,
    purgeAfter: setByLock ? null : thing.purgeAfter,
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
  events.push(...listEvents(at.entries, next, change.reason));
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
  if (entry === undefined || (thing.ownerUserId !== null && !isPersonId(thing.ownerUserId))) return nothing;
  const at: Locked = { ...save, loaded: locked.loaded, thing, parent, entries };
  const result = await replaceList(at, { without: [org], reason: "emergency" });
  if (entry.origin === "system") await block(at, [org]);
  return result;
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
      firstSharedAt: state.firstSharedAt ?? (hasPeople([...entries.values()]) ? at.now : null),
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

/**
 * The nightly check (11.2): `accessKeys` of every thing computed again from its owner and its
 * entries. A difference is always a bug somewhere, so it is repaired AND reported. It must not
 * run before the migration of an organisation is complete.
 */
export async function reconcileAccess(input: ReconcileAccessInput): Promise<ReconcileAccessResult> {
  const size = input.batch ?? 500;
  if (!Number.isInteger(size) || size < 1) {
    throw new AccessUsageError("FILTER_INVALID", "batch is a whole number from 1 on.");
  }
  const result: ReconcileAccessResult = { checked: 0, repaired: [], orphansDeleted: 0, ownerProblems: [] };
  for (const declared of Object.values(input.registry.types)) {
    let after: string | null = null;
    for (;;) {
      const batch: { last: string | null; rows: number } = await input.transaction((tx) =>
        reconcileBatch(tx, declared, after, size, result),
      );
      if (batch.last === null || batch.rows < size) break;
      after = batch.last;
    }
    result.orphansDeleted += await input.transaction((tx) => deleteOrphans(tx, declared));
  }
  if (result.repaired.length > 0 || result.ownerProblems.length > 0) {
    const log = input.log ?? ((entry) => console.error(`[access] ${entry.code} ${entry.message}`, entry.detail ?? {}));
    if (result.repaired.length > 0) {
      log({
        level: "error",
        code: "ACCESS_KEYS_DRIFT",
        message: `${result.repaired.length} things had wrong access keys. They were repaired.`,
        detail: { count: result.repaired.length, things: result.repaired },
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
}

async function reconcileBatch(
  tx: SqlExecutor,
  declared: RegisteredType,
  after: string | null,
  size: number,
  result: ReconcileAccessResult,
): Promise<{ last: string | null; rows: number }> {
  const { columns } = declared;
  const id = quoteIdentifier(columns.id);
  const org = columns.organisationId === null ? "NULL" : `${quoteIdentifier(columns.organisationId)}::text`;
  const parent = declared.parent === undefined ? "NULL" : `${quoteIdentifier(declared.parent.column)}::text`;
  const rows = await tx.query<ReconcileRow>(
    `SELECT ${id}::text AS id, ${org} AS org, ${quoteIdentifier(columns.ownerUserId)}::text AS owner,
            ${quoteIdentifier(columns.managedBy)} AS managed, ${quoteIdentifier(columns.inherits)} AS inherits,
            ${parent} AS parent, ${quoteIdentifier(columns.accessKeys)} AS keys
       FROM ${quoteIdentifier(declared.table)}
      ${after === null ? "" : `WHERE ${id} > ${idParam(declared, "$1")}`}
      ORDER BY ${id} LIMIT ${size} FOR UPDATE SKIP LOCKED`,
    after === null ? [] : [after],
  );
  if (rows.length === 0) return { last: null, rows: 0 };
  const entries = await tx.query<{ org: string; id: string; principal: string; level: StoredLevel }>(
    `SELECT organisation_id::text AS org, object_id AS id, principal, level FROM access_entries
      WHERE object_type = $1 AND object_id = ANY($2::text[])`,
    [declared.name, rows.map((row) => row.id)],
  );
  const byThing = new Map<string, AccessEntry[]>();
  const orgOf = new Map(rows.map((row) => [row.id, row.org]));
  for (const entry of entries) {
    const its = orgOf.get(entry.id) ?? null;
    if (its !== null && its !== entry.org) continue;
    const list = byThing.get(entry.id) ?? [];
    list.push({ principal: entry.principal, level: entry.level, grantedBy: null, grantedAt: new Date(0), origin: "person" });
    byThing.set(entry.id, list);
  }
  for (const row of rows) {
    result.checked += 1;
    const its = byThing.get(row.id) ?? [];
    const owner = row.owner || null;
    const managedBy = row.managed || null;
    // Not a person: the clearing list of the migration. It has no key and gets none (19.1).
    if (owner !== null && !isPersonId(owner)) continue;
    if (owner === null && managedBy === null && its.length === 0 && row.keys.length === 0 && !row.inherits) continue;
    const inside = row.inherits && row.parent !== null && owner === null && managedBy === null;
    if ((owner !== null) === (managedBy !== null) && !inside) {
      // Two owners or none. Writing keys would break the database's own check; a person decides.
      result.ownerProblems.push({ type: declared.name, id: row.id });
      continue;
    }
    const keys = accessKeysOf({ ownerUserId: owner, managedBy, entries: its });
    if (keys.length === row.keys.length && keys.every((key, index) => key === row.keys[index])) continue;
    await tx.query(
      `UPDATE ${quoteIdentifier(declared.table)} SET ${quoteIdentifier(columns.accessKeys)} = $2::text[]
        WHERE ${id} = ${idParam(declared, "$1")} RETURNING 1`,
      [row.id, keys],
    );
    result.repaired.push({ type: declared.name, id: row.id });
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

/**
 * Consents (SPEC-access-core section 12): the owner of a USED thing agrees that a using thing
 * works with it for a circle of principals. The rows live in the product of the used thing.
 *
 * The first half is pure. The second half reads and writes `access_consents` inside the
 * caller's transaction. No function here writes an entry: `cap:` and `thing:` entries and their
 * consent rows are brought together in `write.ts`.
 */
import { quoteIdentifier, sqlAccess } from "./filters";
import { can, decodeEntry, levelOf } from "./levels";
import { P, parsePrincipal } from "./principals";
import { typeOf } from "./registry";
import type {
  AccessConsent,
  AccessRegistry,
  AccessThing,
  Caller,
  ConsentCoversInput,
  ConsentEndReason,
  ConsentNeeded,
  ConsentNeededInput,
  EntryInput,
  EntryOrigin,
  LevelThroughSlotInput,
  Log,
  PrincipalKind,
  SqlExecutor,
  StoredLevel,
  ThingRef,
} from "./types";

/** `slot_or_kind` of the consent behind a `cap:` or `thing:` entry (12.3). Never the id of a slot. */
export const ENTRY_CONSENT = "entry";

/* --------------------------------------------------------------------------------- pure */

const RANK = { see: 1, use: 2, change: 3, own: 4 } as const;

/** Sorted and unique, by code point: the same order as in the database (`COLLATE "C"`). */
export function sortedCircle(principals: Iterable<string>): string[] {
  return [...new Set(principals)].sort();
}

/** Everybody a thing is for: its owner or its place, and every entry (12.1 rule 1, 22.2). */
export function circleOf(thing: {
  ownerUserId: string | null;
  managedBy: string | null;
  entries: ReadonlyArray<Pick<EntryInput, "principal">>;
}): string[] {
  const circle = thing.entries.map((entry) => entry.principal);
  if (thing.ownerUserId !== null) circle.push(P.user(thing.ownerUserId));
  if (thing.managedBy !== null) circle.push(thing.managedBy);
  return sortedCircle(circle);
}

/** The name under which a thing of this product uses others: `cap:<id>` for a capability, else `thing:…`. */
export function usingPrincipal(registry: Pick<AccessRegistry, "productKey">, type: string, id: string): string {
  return registry.productKey === "horaizon" && type === "capability"
    ? P.cap(id)
    : P.thing(registry.productKey, type, id);
}

/** Principal to rank: the thing's own keys, and the parent's while it inherits. */
export function listedPrincipals(thing: AccessThing, parent: AccessThing | null | undefined): Map<string, number> {
  const list = new Map<string, number>();
  const above = thing.inherits && parent ? parent.accessKeys : [];
  for (const key of [...thing.accessKeys, ...above]) {
    const entry = decodeEntry(key);
    if (entry === null) continue;
    const organisationId = parsePrincipal(entry.principal)?.organisationId ?? null;
    if (organisationId !== null && organisationId !== thing.organisationId) continue;
    list.set(entry.principal, Math.max(list.get(entry.principal) ?? 0, RANK[entry.level]));
  }
  return list;
}

/** Kinds that are part of "the whole company". A run, a capability or a job is not. */
const IN_COMPANY: readonly PrincipalKind[] = ["user", "team", "platform_group", "lab_group", "key"];

/**
 * Has everybody behind this principal at least `min` through the list, as far as the list alone
 * can tell? Compared principal by principal (12.1 rule 3): that Ben is in a listed team is not
 * known here, so Ben counts as missing. Asking once too often is the safe mistake.
 */
export function principalHas(
  list: ReadonlyMap<string, number>,
  principal: string,
  min: "see" | "use",
  orgId: string,
): boolean {
  const has = (name: string): boolean => (list.get(name) ?? 0) >= RANK[min];
  if (has(principal)) return true;
  const parsed = parsePrincipal(principal);
  if (parsed === null) return false;
  if (IN_COMPANY.includes(parsed.kind) && has(`org:${orgId}`)) return true;
  // The managers of a team are members of it.
  return parsed.group === "team-managers" && has(`team:${parsed.id}`);
}

function isLive(consent: AccessConsent | null): consent is AccessConsent {
  return consent !== null && consent.givenAt !== null && consent.endedAt === null;
}

function isFor(consent: AccessConsent, used: AccessThing): boolean {
  return (
    consent.ref.type === used.type &&
    consent.ref.id === used.id &&
    consent.ref.organisationId === used.organisationId
  );
}

function hidden(thing: AccessThing, parent: AccessThing | null | undefined): boolean {
  if (thing.deletedAt !== null || thing.lockedAt !== null) return true;
  return parent !== null && parent !== undefined && (parent.deletedAt !== null || parent.lockedAt !== null);
}

/**
 * Must the owner of the used thing be asked before `circle` may profit from it (12.1)? The
 * owner's own click is his consent; who may use the thing anyway is never missing.
 */
export function consentNeeded(input: ConsentNeededInput): ConsentNeeded {
  const { used, usedParent, circle, live } = input;
  if (levelOf(used, used.organisationId, input.actor, usedParent) === "owner") {
    return { needed: false, reason: "owner" };
  }
  const list = hidden(used, usedParent) ? new Map<string, number>() : listedPrincipals(used, usedParent);
  const min = input.min ?? "use";
  const without = circle.filter((principal) => !principalHas(list, principal, min, used.organisationId));
  if (without.length === 0) return { needed: false, reason: "everyone_may_use" };
  const given =
    isLive(live) && live.usedBy === input.usedBy && isFor(live, used) ? new Set(live.circle) : new Set<string>();
  const missing = sortedCircle(without.filter((principal) => !given.has(principal)));
  return missing.length === 0 ? { needed: false, reason: "covered" } : { needed: true, missing };
}

/**
 * The thing as if it lay in no trash and under no lock. A used thing that is hidden for a while
 * is judged like this, so that its owner can still be asked and nothing is uncovered when it
 * comes back. Never for an answer to a reader.
 */
export function asLive<T extends AccessThing | null>(thing: T): T {
  return (thing === null ? thing : { ...thing, deletedAt: null, lockedAt: null }) as T;
}

/** The starter as somebody the rule can judge: a person with all his groups. */
function starterCaller(organisationId: string, starter: readonly string[]): Caller {
  return {
    organisationId,
    principals: starter,
    callerKind: "human",
    personUserId: null,
    capabilityId: null,
    viaRef: null,
    keyId: null,
    scopes: null,
    humanPresent: false,
    reach: null,
    capabilityOwnerUserId: null,
    context: null,
  };
}

/**
 * May this person profit from the consent (12.4)? Somebody of his principals is in the circle,
 * or he may use the thing anyway. A missing, open or ended consent covers nobody by itself.
 */
export function consentCovers(input: ConsentCoversInput): boolean {
  const { consent, used, usedParent, starter } = input;
  if (isLive(consent) && isFor(consent, used)) {
    const circle = new Set(consent.circle);
    if (starter.some((principal) => circle.has(principal))) return true;
  }
  return can(used, used.organisationId, starterCaller(used.organisationId, starter), "use", usedParent);
}

/** The using thing a caller speaks for, from the verified token (12.4). */
function usingThingOf(caller: Caller): string | null {
  switch (caller.callerKind) {
    case "via":
      if (caller.viaRef === null) return null;
      return caller.viaRef.kind === "capability"
        ? `cap:${caller.viaRef.id}`
        : `thing:horaizon/agent/${caller.viaRef.id}`;
    case "run":
      return caller.capabilityId === null ? null : `cap:${caller.capabilityId}`;
    case "thing":
      return caller.principals.find((principal) => parsePrincipal(principal)?.kind === "thing") ?? null;
    default:
      return null;
  }
}

/**
 * The level on ONE used thing through a slot, `use` or nothing (12.4). Never for a list.
 *
 * For `via` the circle must cover the starter. A run has none. A thing that acts itself may
 * have one (a guest is `["public"]`, a reader brings his principals): whoever is named must be
 * covered. `scope` of the consent is for the product to read.
 */
export function levelThroughSlot(input: LevelThroughSlotInput): "use" | null {
  const { used, usedParent, caller, starter } = input;
  if (caller.organisationId !== used.organisationId || caller.principals.length === 0) return null;
  if (used.parentId !== null && (!usedParent || usedParent.id !== used.parentId)) return null;
  if (hidden(used, usedParent)) return null;
  const usedBy = usingThingOf(caller);
  if (usedBy === null) return null;
  const needsStarter = caller.callerKind === "via" || (caller.callerKind === "thing" && starter.length > 0);
  const found = input.consents.some(
    (consent) =>
      isLive(consent) &&
      isFor(consent, used) &&
      consent.usedBy === usedBy &&
      consent.slotOrKind !== ENTRY_CONSENT &&
      (!needsStarter || consentCovers({ consent, used, usedParent, starter })),
  );
  return found ? "use" : null;
}

/* ------------------------------------------------------------------------------- reading */

interface ConsentRow {
  id: string;
  organisation_id: string;
  object_type: string;
  object_id: string;
  used_by: string;
  slot_or_kind: string;
  scope: Record<string, unknown>;
  circle: string[];
  requested_level: StoredLevel | null;
  requested_by: string | null;
  given_by: string | null;
  given_at: Date | string | null;
  origin: EntryOrigin;
  ended_at: Date | string | null;
}

const COLUMNS =
  "id::text AS id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle," +
  " requested_level, requested_by, given_by, given_at, origin, ended_at";

function consentFromRow(row: ConsentRow): AccessConsent {
  return {
    id: row.id,
    ref: { type: row.object_type, id: row.object_id, organisationId: row.organisation_id },
    usedBy: row.used_by,
    slotOrKind: row.slot_or_kind,
    scope: row.scope,
    circle: row.circle,
    requestedLevel: row.requested_level,
    requestedBy: row.requested_by,
    givenBy: row.given_by,
    givenAt: row.given_at === null ? null : new Date(row.given_at),
    origin: row.origin,
    endedAt: row.ended_at === null ? null : new Date(row.ended_at),
  };
}

/** The open and live consents ON a thing, for the dialog and for a write. */
export async function loadConsents(
  tx: SqlExecutor,
  ref: ThingRef,
  only: { usedBy?: string; slotOrKind?: string } = {},
): Promise<AccessConsent[]> {
  const params: unknown[] = [ref.organisationId, ref.type, ref.id];
  let more = "";
  if (only.usedBy !== undefined) more += ` AND used_by = $${params.push(only.usedBy)}`;
  if (only.slotOrKind !== undefined) more += ` AND slot_or_kind = $${params.push(only.slotOrKind)}`;
  const rows = await tx.query<ConsentRow>(
    `SELECT ${COLUMNS} FROM access_consents
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND ended_at IS NULL${more}
      ORDER BY used_by, slot_or_kind, requested_at, id`,
    params,
  );
  return rows.map(consentFromRow);
}

/** The open and live consents a using thing has in this product. */
export async function loadConsentsOf(
  tx: SqlExecutor,
  orgId: string,
  usedBy: string,
): Promise<AccessConsent[]> {
  const rows = await tx.query<ConsentRow>(
    `SELECT ${COLUMNS} FROM access_consents
      WHERE organisation_id = $1 AND used_by = $2 AND ended_at IS NULL
      ORDER BY object_type, object_id, slot_or_kind, id`,
    [orgId, usedBy],
  );
  return rows.map(consentFromRow);
}

/** One consent by its id, ended ones included. `null` for an id that is none. */
export async function loadConsent(
  tx: SqlExecutor,
  orgId: string,
  id: string,
  lock = false,
): Promise<AccessConsent | null> {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  const rows = await tx.query<ConsentRow>(
    `SELECT ${COLUMNS} FROM access_consents WHERE id = $1::uuid AND organisation_id = $2${lock ? " FOR UPDATE" : ""}`,
    [id, orgId],
  );
  return rows[0] === undefined ? null : consentFromRow(rows[0]);
}

/* ------------------------------------------------------------------------------- writing */

/** What happened to one row, for the event and for `onConsentChanged`. */
export interface ConsentChange {
  kind: "asked" | "given" | "ended";
  consent: AccessConsent;
  /** The circle before, when the row was there already. */
  before: readonly string[] | null;
  reason?: ConsentEndReason;
}

export interface ConsentKey {
  ref: ThingRef;
  usedBy: string;
  slotOrKind: string;
}

const UNION =
  'ARRAY(SELECT DISTINCT p COLLATE "C" FROM unnest(access_consents.circle || EXCLUDED.circle) AS p ORDER BY 1)';

function within(circle: readonly string[], larger: readonly string[]): boolean {
  const names = new Set(larger);
  return circle.every((principal) => names.has(principal));
}

function sameScope(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const flat = (value: unknown): string =>
    JSON.stringify(value, (_key, part: unknown) =>
      typeof part === "object" && part !== null && !Array.isArray(part)
        ? Object.fromEntries(Object.entries(part).sort(([x], [y]) => (x < y ? -1 : 1)))
        : part,
    );
  return flat(a) === flat(b);
}

/**
 * Gives a consent, or adds to the circle of the live one. The same call twice changes nothing.
 * An open question that this answers completely is closed (`replaced`, or turned into the live row).
 */
export async function giveConsent(
  tx: SqlExecutor,
  key: ConsentKey,
  input: {
    circle: readonly string[];
    scope?: Record<string, unknown>;
    givenBy: string | null;
    requestedBy: string | null;
    origin: EntryOrigin;
    now: Date;
  },
): Promise<ConsentChange[]> {
  const present = await loadConsents(tx, key.ref, key);
  const live = present.find((consent) => consent.givenAt !== null) ?? null;
  const open = present.find((consent) => consent.givenAt === null) ?? null;
  const circle = sortedCircle(input.circle);
  const changes: ConsentChange[] = [];

  const scopeStays = input.scope === undefined || (live !== null && sameScope(live.scope, input.scope));
  const lives = live !== null && within(circle, live.circle) && scopeStays;
  if (live === null && open !== null && within(open.circle, circle)) {
    // The question itself becomes the consent: whoever asked finds the answer under its id.
    const rows = await tx.query<ConsentRow>(
      `UPDATE access_consents SET circle = $2::text[], scope = $3::text::jsonb, given_by = $4, given_at = $5, origin = $6
        WHERE id = $1::uuid RETURNING ${COLUMNS}`,
      [open.id, circle, JSON.stringify(input.scope ?? open.scope), input.givenBy, input.now, input.origin],
    );
    return [{ kind: "given", consent: consentFromRow(rows[0] as ConsentRow), before: null }];
  }
  if (!lives) {
    const rows = await tx.query<ConsentRow>(
      `INSERT INTO access_consents
         (id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle,
          requested_level, requested_by, requested_at, given_by, given_at, origin)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::text::jsonb, $8::text[], NULL, $9, $10, $11, $10, $12)
       ON CONFLICT (organisation_id, object_type, object_id, used_by, slot_or_kind)
         WHERE given_at IS NOT NULL AND ended_at IS NULL
       DO UPDATE SET circle = ${UNION}, given_by = EXCLUDED.given_by
                     ${input.scope === undefined ? "" : ", scope = EXCLUDED.scope"}
       RETURNING ${COLUMNS}`,
      [
        crypto.randomUUID(),
        key.ref.organisationId,
        key.ref.type,
        key.ref.id,
        key.usedBy,
        key.slotOrKind,
        JSON.stringify(input.scope ?? open?.scope ?? {}),
        circle,
        input.requestedBy ?? open?.requestedBy ?? null,
        input.now,
        input.givenBy,
        input.origin,
      ],
    );
    changes.push({ kind: "given", consent: consentFromRow(rows[0] as ConsentRow), before: live?.circle ?? null });
  }
  const now = changes[0]?.consent.circle ?? live?.circle ?? [];
  if (open !== null && within(open.circle, now)) {
    await endRows(tx, [open.id], "replaced", input.givenBy, input.now);
  }
  return changes;
}

/**
 * Asks the owner for these principals. Nothing happens when they are covered already, or when
 * the same question is open.
 */
export async function askConsent(
  tx: SqlExecutor,
  key: ConsentKey,
  input: {
    circle: readonly string[];
    scope?: Record<string, unknown>;
    requestedLevel: StoredLevel | null;
    requestedBy: string;
    now: Date;
  },
): Promise<{ state: "covered" | "open"; changes: ConsentChange[] }> {
  const present = await loadConsents(tx, key.ref, key);
  const live = present.find((consent) => consent.givenAt !== null) ?? null;
  const open = present.find((consent) => consent.givenAt === null) ?? null;
  const circle = sortedCircle(input.circle);
  if (live !== null && input.requestedLevel === null && within(circle, live.circle)) {
    return { state: "covered", changes: [] };
  }
  if (open !== null && within(circle, open.circle) && open.requestedLevel === input.requestedLevel) {
    return { state: "open", changes: [] };
  }
  const rows = await tx.query<ConsentRow>(
    `INSERT INTO access_consents
       (id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle,
        requested_level, requested_by, requested_at, origin)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::text::jsonb, $8::text[], $9, $10, $11, 'person')
     ON CONFLICT (organisation_id, object_type, object_id, used_by, slot_or_kind)
       WHERE given_at IS NULL AND ended_at IS NULL
     DO UPDATE SET circle = ${UNION}, scope = EXCLUDED.scope, requested_level = EXCLUDED.requested_level,
                   requested_by = EXCLUDED.requested_by, requested_at = EXCLUDED.requested_at
     RETURNING ${COLUMNS}`,
    [
      crypto.randomUUID(),
      key.ref.organisationId,
      key.ref.type,
      key.ref.id,
      key.usedBy,
      key.slotOrKind,
      JSON.stringify(input.scope ?? open?.scope ?? live?.scope ?? {}),
      circle,
      input.requestedLevel,
      input.requestedBy,
      input.now,
    ],
  );
  const consent = consentFromRow(rows[0] as ConsentRow);
  return { state: "open", changes: [{ kind: "asked", consent, before: open?.circle ?? null }] };
}

async function endRows(
  tx: SqlExecutor,
  ids: readonly string[],
  reason: ConsentEndReason,
  endedBy: string | null,
  now: Date,
): Promise<AccessConsent[]> {
  if (ids.length === 0) return [];
  const rows = await tx.query<ConsentRow>(
    `UPDATE access_consents SET ended_at = $2, ended_by = $3, end_reason = $4
      WHERE id = ANY($1::text[]::uuid[]) AND ended_at IS NULL RETURNING ${COLUMNS}`,
    [[...ids], now, endedBy, reason],
  );
  return rows.map(consentFromRow);
}

/** Ends consents by id. An `entry` consent must go together with its entry: see `consent-service.ts`. */
export async function endConsents(
  tx: SqlExecutor,
  consents: readonly AccessConsent[],
  reason: ConsentEndReason,
  endedBy: string | null,
  now: Date,
): Promise<ConsentChange[]> {
  const ended = await endRows(
    tx,
    consents.map((consent) => consent.id),
    reason,
    endedBy,
    now,
  );
  return ended.map((consent) => ({ kind: "ended", consent, before: consent.circle, reason }));
}

/* --------------------------------------------------------------------------- second gate */

const DAY = 86_400_000;
/** What was already reported: capability to the time. Decides nothing. */
const reported = new Map<string, number>();

/**
 * The second gate for a run a human started (12.4): do ALL live `entry` consents of this
 * capability in this product cover the starter? One that does not makes it `false`, and then
 * `cap:<id>` is not carried in this request at all. Bind it into the options of
 * `runPrincipals`. Never cache the answer: an ended consent works at the next access.
 */
export async function coveredCapability(
  tx: SqlExecutor,
  registry: AccessRegistry,
  orgId: string,
  capabilityId: string,
  starter: readonly string[],
  log?: Log,
): Promise<boolean> {
  const usedBy = P.cap(capabilityId);
  const rows = await tx.query<{ object_type: string; object_id: string }>(
    `SELECT object_type, object_id FROM access_consents
      WHERE organisation_id = $1 AND used_by = $2 AND slot_or_kind = '${ENTRY_CONSENT}'
        AND given_at IS NOT NULL AND ended_at IS NULL AND NOT (circle && $3::text[])`,
    [orgId, usedBy, [...starter]],
  );
  const byType = new Map<string, string[]>();
  for (const row of rows) byType.set(row.object_type, [...(byType.get(row.object_type) ?? []), row.object_id]);

  let covered = true;
  for (const [type, ids] of byType) {
    if (await mayUseAll(tx, registry, type, orgId, starter, ids)) continue;
    covered = false;
    break;
  }
  if (!covered && log !== undefined) {
    const key = `${orgId}|${usedBy}`;
    const now = Date.now();
    if (now - (reported.get(key) ?? 0) >= DAY) {
      if (reported.size >= 1_000) reported.clear();
      reported.set(key, now);
      log({
        level: "warn",
        code: "CAP_NOT_COVERED",
        message: "A consent of this capability does not cover the person who started it.",
        detail: { capabilityId: usedBy.slice("cap:".length), organisationId: orgId },
      });
    }
  }
  return covered;
}

async function mayUseAll(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  starter: readonly string[],
  ids: readonly string[],
): Promise<boolean> {
  // A type this build does not know cannot be judged, so it is not covered.
  if (!Object.prototype.hasOwnProperty.call(registry.types, type)) return false;
  const declared = typeOf(registry, type);
  const above = declared.parent === undefined ? null : typeOf(registry, declared.parent.type);
  const filter = sqlAccess(orgId, starterCaller(orgId, starter), "use", {
    alias: "t",
    columns: declared.columns,
    firstParam: 2,
    ...(above === null || declared.parent === undefined
      ? {}
      : { parent: { alias: "p", columns: above.columns, required: declared.parent.required } }),
  });
  const id = `"t".${quoteIdentifier(declared.columns.id)}`;
  const join =
    above === null || declared.parent === undefined
      ? ""
      : ` LEFT JOIN ${quoteIdentifier(above.table)} AS "p" ON "p".${quoteIdentifier(above.columns.id)} = "t".${quoteIdentifier(declared.parent.column)}`;
  const cast = declared.idType === "uuid" ? "$1::text[]::uuid[]" : "$1::text[]";
  const wanted = [...new Set(ids)];
  const rows = await tx.query<{ found: number }>(
    `SELECT count(*)::int AS found FROM ${quoteIdentifier(declared.table)} AS "t"${join}
      WHERE ${id} = ANY(${cast}) AND ${filter.text}`,
    [wanted, ...filter.params],
  );
  return Number(rows[0]?.found) === wanted.length;
}

/** The entries a consent row must exist for (12.3). */
export function needsEntryConsent(principal: string): boolean {
  const kind = parsePrincipal(principal)?.kind;
  return kind === "cap" || kind === "thing";
}

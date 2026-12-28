/**
 * Consents (SPEC-access-core section 12): the owner of a USED thing agrees that a using thing
 * works with it for a circle of principals. The rows live in the product of the used thing.
 *
 * The first half is pure. The second half reads and writes `access_consents` inside the
 * caller's transaction. No function here writes an entry: `cap:` and `thing:` entries and their
 * consent rows are brought together in `write.ts`.
 */
import { loadThings } from "./executor";
import { quoteIdentifier, sqlAccess } from "./filters";
import { atRest, can, countingKeys, decodeParsed, levelJudge, levelOf, reaches, type LevelJudge } from "./levels";
import { P, parsePrincipal } from "./principals";
import { typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessConsent,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type ConsentCoversInput,
  type ConsentEndReason,
  type ConsentGapsInput,
  type ConsentNeeded,
  type ConsentNeededInput,
  type EntryInput,
  type EntryOrigin,
  type GrantThroughSlotInput,
  type JudgedThing,
  type LevelThroughSlotInput,
  type Log,
  type PrincipalKind,
  type SlotGrant,
  type SqlExecutor,
  type StoredLevel,
  type ThingRef,
} from "./types";

/** `slot_or_kind` of the consent behind a `cap:` or `thing:` entry (12.3). Never the id of a slot. */
export const ENTRY_CONSENT = "entry";
/** `origin` of the row that says "nobody had to be asked" (24k.5). It is no consent of anybody. */
export const NOBODY_ASKED = "nobody_asked";
/** In `scope` of an open question: asked because something else is made from this thing (24k.7). Never handed out. */
export const AS_SOURCE = "$asSource";
/** In `scope` of an ended row: its thing was taken out of the slot afterwards (24l.4). Never handed out. */
export const LEFT_SLOT = "$left";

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

/** Principal to rank: the thing's own keys, and the parent's while it inherits. At rest only who owns or manages it. */
export function listedPrincipals(thing: AccessThing, parent: AccessThing | null | undefined): Map<string, number> {
  const list = new Map<string, number>();
  const above = thing.inherits && parent ? parent.accessKeys : [];
  for (const key of countingKeys([...thing.accessKeys, ...above], atRest(thing, parent))) {
    const entry = decodeParsed(key);
    if (entry === null) continue;
    const { principal, organisationId } = entry.parsed;
    if (organisationId !== null && organisationId !== thing.organisationId) continue;
    list.set(principal, Math.max(list.get(principal) ?? 0, RANK[entry.level]));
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

/** The row that says nobody had to be asked: no consent, and no question either. */
export function isNobodyAsked(consent: Pick<AccessConsent, "origin">): boolean {
  return consent.origin === NOBODY_ASKED;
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

/** The sources of a thing, `undefined` for one that is made from none. Not loaded is a mistake. */
function sourcesOf(thing: AccessThing): ReadonlyArray<JudgedThing | null> | undefined {
  if (thing.sources === null) {
    throw new AccessUsageError(
      "SOURCES_NOT_LOADED",
      `The ${thing.type} is made from other things. Load it through the package before asking about a consent.`,
    );
  }
  return thing.sources;
}

/** A question about one thing, answered once per thing: a source may be shared by several. */
function remembered(answer: (one: JudgedThing) => boolean): (one: JudgedThing) => boolean {
  const known = new Map<AccessThing, { parent: AccessThing | null | undefined; yes: boolean }>();
  return (one) => {
    const before = known.get(one.thing);
    if (before !== undefined && before.parent === one.parent) return before.yes;
    const yes = answer(one);
    known.set(one.thing, { parent: one.parent, yes });
    return yes;
  };
}

/** Is it true of every source? A thing made from none has nothing to ask; an empty list is a no. */
function onEverySource(thing: AccessThing, answer: (source: JudgedThing) => boolean): boolean {
  const sources = sourcesOf(thing);
  if (sources === undefined) return true;
  return sources.length > 0 && sources.every((source) => source !== null && answer(source));
}

/** Is the thing, or anything it is made from, at rest (24m.6)? Then no consent and no circle opens it. */
function restsAnywhere(one: JudgedThing): boolean {
  // Each once: a source several things share is reached on many ways.
  const looked = new Set<AccessThing>([one.thing]);
  const open = [one];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (atRest(next.thing, next.parent)) return true;
    for (const source of next.thing.sources ?? []) {
      if (source === null || looked.has(source.thing)) continue;
      looked.add(source.thing);
      open.push(source);
    }
  }
  return false;
}

/** A live consent for a slot of this using thing. The one behind an entry is none (12.3). */
function isSlotConsent(consent: AccessConsent, used: AccessThing, usedBy: string): boolean {
  return isLive(consent) && isFor(consent, used) && consent.usedBy === usedBy && consent.slotOrKind !== ENTRY_CONSENT;
}

/** Who may use a thing by the lists alone: the one of the thing, and the one of every source. */
function listJudge(orgId: string, min: "see" | "use"): (principal: string) => (one: JudgedThing) => boolean {
  const lists = new Map<AccessThing, ReadonlyMap<string, number>>();
  const known = new Map<string, (one: JudgedThing) => boolean>();
  return (principal) => {
    const before = known.get(principal);
    if (before !== undefined) return before;
    const has = remembered(({ thing, parent }) => {
      if (thing.organisationId !== orgId || hidden(thing, parent)) return false;
      const list = lists.get(thing) ?? listedPrincipals(thing, parent);
      lists.set(thing, list);
      return principalHas(list, principal, min, orgId) && onEverySource(thing, has);
    });
    known.set(principal, has);
    return has;
  };
}

/**
 * May everybody of this circle use the thing by the lists, and all it is made from? Then nobody has
 * to be asked (12.1 rule 3). An empty circle is nobody, and lets nobody in.
 */
export function wholeCircleMayUse(one: JudgedThing, circle: readonly string[]): boolean {
  const listed = listJudge(one.thing.organisationId, "use");
  return circle.length > 0 && circle.every((principal) => listed(principal)(one));
}

/** The rows of a using thing that say so about this thing, whether it is still true or not. */
function nobodyAskedFor(consents: readonly AccessConsent[], used: AccessThing, usedBy: string): AccessConsent[] {
  return consents.filter((one) => isNobodyAsked(one) && one.endedAt === null && one.usedBy === usedBy && isFor(one, used));
}

/** One place where a yes, or the thing itself, is missing. */
export interface ConsentGap extends JudgedThing {
  /** `false` = the used thing, `true` = something it is made from. */
  source: boolean;
  /** For whom the owner of THIS thing has to be asked. Empty when he agreed, or cannot help. */
  ask: string[];
  /** Whom this thing keeps out. More than `ask` when it is hidden, or when a source of it is gone. */
  kept: string[];
  /**
   * A run without a starter gets nothing here, and nobody of the circle has to wait for that
   * (12.1 rule 3). A source: it has no live consent for the using thing, and its owner has to be
   * asked also when `ask` is empty (24j.4). The used thing: nobody had to be asked for it, and
   * somebody of the circle of that time may not use it any more (24k.5). The next register settles it.
   */
  run: boolean;
}

/** Can it work without a person who started it? An agent acts for the person who talks to it (12.4). */
export function worksAlone(usedBy: string): boolean {
  const using = parsePrincipal(usedBy);
  return using?.kind === "cap" || (using?.kind === "thing" && !(using.productKey === "horaizon" && using.type === "agent"));
}

/**
 * Whose yes is missing, thing by thing (12.1, 24j.4). The owner of the used thing answers for that
 * thing, the owner of each source for his own: nobody can agree for somebody else. A thing whose
 * owner agreed is not in the answer, even when one of its sources still keeps somebody out.
 *
 * A source that keeps nobody out is a gap as well while a run needs its yes (`run`), once the owner
 * of the used thing agreed or is asked: before that there is nothing a run could work with.
 *
 * Nobody is left out because of who asks: an owner finds his own things here as well.
 */
export function consentGaps(input: ConsentGapsInput): ConsentGap[] {
  const { used, usedParent, usedBy, live } = input;
  const orgId = used.organisationId;
  const listed = listJudge(orgId, input.min ?? "use");
  const agreed = isLive(live) && live.usedBy === usedBy && isFor(live, used) ? live : null;
  // An entry is capped by the sources in `levelOf`. Its consent is about this thing alone.
  const entry = input.entry === true || agreed?.slotOrKind === ENTRY_CONSENT;
  const rows = input.consents ?? [];
  const consents = rows.filter((one) => !isNobodyAsked(one));
  const unasked = nobodyAskedFor(rows, used, usedBy);
  interface GapPlace { one: JudgedThing; source: boolean; seen: Set<string>; ask: Set<string>; kept: Set<string>; run: boolean }
  const places = new Map<string, GapPlace>();
  const placeOf = (one: JudgedThing, source: boolean): GapPlace => {
    const key = `${one.thing.type}\n${one.thing.id}`;
    const place = places.get(key) ?? { one, source, seen: new Set(), ask: new Set(), kept: new Set(), run: false };
    places.set(key, place);
    return place;
  };

  const visit = (one: JudgedThing, source: boolean, principals: readonly string[]): void => {
    const { thing, parent } = one;
    const place = placeOf(one, source);
    const out = principals.filter((principal) => !place.seen.has(principal) && !listed(principal)(one));
    if (out.length === 0) return;
    const given = new Set(
      source
        ? consents.filter((consent) => isSlotConsent(consent, thing, usedBy)).flatMap((consent) => consent.circle)
        : agreed?.circle,
    );
    // Whoever has `use` on it is not asked for only because the source is in the trash for a while.
    const away = source && hidden(thing, parent);
    const back: JudgedThing = away ? { thing: asLive(thing), parent: asLive(parent ?? null) } : one;
    const from = entry && !source ? undefined : sourcesOf(thing);
    const there = (from ?? []).filter((below) => below !== null && below.thing.organisationId === orgId) as JudgedThing[];
    const broken = away || (from !== undefined && (from.length === 0 || there.length < from.length));
    for (const principal of out) {
      place.seen.add(principal);
      const asks = !given.has(principal) && !(away && listed(principal)(back));
      if (asks) place.ask.add(principal);
      if (asks || broken) place.kept.add(principal);
    }
    for (const below of there) visit(below, true, out);
  };
  visit({ thing: used, parent: usedParent }, false, input.circle);

  // Given, asked for before, or asked for now: `consents` holds the open questions as well.
  const agreeing =
    input.given === true ||
    agreed !== null ||
    placeOf({ thing: used, parent: usedParent }, false).ask.size > 0 ||
    consents.some((one) => one.endedAt === null && one.usedBy === usedBy && one.slotOrKind !== ENTRY_CONSENT && isFor(one, used));
  // Nobody had to be asked, and that is still so: a run has all it needs, the sources included.
  const runs = unasked.some((one) => wholeCircleMayUse({ thing: used, parent: usedParent }, one.circle));
  if (!entry && unasked.length > 0 && !runs && !consents.some((consent) => isSlotConsent(consent, used, usedBy))) {
    placeOf({ thing: used, parent: usedParent }, false).run = true;
  }
  if (!entry && !runs && agreeing && worksAlone(usedBy)) {
    const looked = new Set<GapPlace>();
    const down = (thing: AccessThing): void => {
      for (const source of sourcesOf(thing) ?? []) {
        // What is gone, or belongs to nobody here, has no owner who could agree.
        if (source === null || source.thing.organisationId !== orgId) continue;
        const place = placeOf(source, true);
        if (looked.has(place)) continue;
        looked.add(place);
        place.run = !consents.some((consent) => isSlotConsent(consent, source.thing, usedBy));
        down(source.thing);
      }
    };
    down(used);
  }

  return [...places.values()]
    .filter(({ kept, run }) => kept.size > 0 || run)
    .map(({ one, source, ask, kept, run }) => ({ ...one, source, ask: sortedCircle(ask), kept: sortedCircle(kept), run }));
}

/**
 * Is a yes missing before `circle` may profit from the used thing (12.1)? The owner's own click is
 * his consent; who may use the thing anyway is never missing.
 *
 * A thing made from sources is judged by them, like the second gate does (24j.4): somebody a
 * source keeps out is missing, also when the owner of the used thing agreed already. WHOSE yes is
 * missing is what `consentGaps` says: ask those, never simply the owner of the used thing.
 */
export function consentNeeded(input: ConsentNeededInput): ConsentNeeded {
  const { used, usedParent, circle } = input;
  if (levelOf(used, used.organisationId, input.actor, usedParent) === "owner") {
    return { needed: false, reason: "owner" };
  }
  const listed = listJudge(used.organisationId, input.min ?? "use");
  if (circle.every((principal) => listed(principal)({ thing: used, parent: usedParent }))) {
    return { needed: false, reason: "everyone_may_use" };
  }
  const missing = sortedCircle(consentGaps(input).flatMap((gap) => gap.kept));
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
 * or he may use the thing anyway. A missing, open or ended consent covers nobody by itself, and
 * neither does one for a thing at rest (24m.6).
 */
export function consentCovers(input: ConsentCoversInput): boolean {
  const { consent, used, usedParent, starter } = input;
  if (!restsAnywhere({ thing: used, parent: usedParent }) && inCircle(consent, used, starter)) return true;
  return can(used, used.organisationId, starterCaller(used.organisationId, starter), "use", usedParent);
}

function inCircle(consent: AccessConsent | null, used: AccessThing, starter: readonly string[]): boolean {
  if (!isLive(consent) || !isFor(consent, used)) return false;
  const circle = new Set(consent.circle);
  return starter.some((principal) => circle.has(principal));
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
 * covered. `use` is meant within the `scope` of the slot: `grantThroughSlot` says both.
 *
 * A used thing made from sources gives at most what EVERY source gives to the same question
 * (24j.4): the starter has `use` on it himself, or it has a live consent of its own for the same
 * using thing that covers him. Without a starter only that consent counts. The owner of the used
 * thing does not own its sources, so his consent says nothing about them; it stays stored and
 * works again as soon as the sources allow it.
 *
 * Where nobody had to be asked (24k.5) there is no consent, and a call without a starter gets `use`
 * while everybody of the circle of that time may use the thing, and all it is made from, by the
 * lists as they are now, within the `scope` of that row like within the one of a consent (24l.2).
 * A starter gets nothing from that: what he may use, his own list says.
 *
 * A used thing at rest, or one made from such a thing, gives nothing through a slot unless the
 * starter owns or manages it (24m.6). The consents stay stored and work again after the release. The
 * same holds for a USING thing at rest, as far as the caller hands it in as `using`.
 */
export function levelThroughSlot(input: LevelThroughSlotInput): "use" | null {
  return givingRows(input).length > 0 ? "use" : null;
}

/**
 * The same question, answered with the limits: `use` within `scope`, or nothing (12.4, 24l.2). Take
 * the scope from here and never from a row: it is the one of the live consent of that slot, whoever
 * is asked about in an open question beside it, and only for a slot nobody agreed to the one of the row that
 * says nobody had to be asked.
 *
 * `slot` says which slot the call works through. One thing can be in two slots of the same using
 * thing, each with limits of its own. Without `slot` that throws `SLOT_NOT_NAMED` when both give
 * something and their limits differ: whichever were taken, it could be the wrong one.
 */
export function grantThroughSlot(input: GrantThroughSlotInput): SlotGrant | null {
  const { slot } = input;
  const [first, ...more] = givingRows(input).filter((row) => slot === undefined || row.slotOrKind === slot);
  if (first === undefined) return null;
  if (more.some((row) => !sameScope(row.scope, first.scope))) {
    throw new AccessUsageError("SLOT_NOT_NAMED", `The ${input.used.type} is in several slots with different limits. Say which slot is meant.`);
  }
  return { level: "use", scope: first.scope };
}

/** The rows on the used thing `use` comes from, one per slot: they carry the scope that counts. */
function givingRows(input: LevelThroughSlotInput): AccessConsent[] {
  const { used, usedParent, caller, starter } = input;
  sourcesOf(used);
  if (caller.organisationId !== used.organisationId || caller.principals.length === 0) return [];
  const usedBy = usingThingOf(caller);
  if (usedBy === null) return [];
  const needsStarter = caller.callerKind === "via" || (caller.callerKind === "thing" && starter.length > 0);
  const orgId = used.organisationId;
  /** Judges the starter himself, once per thing. `null` without one. */
  const own: LevelJudge | null = needsStarter ? levelJudge(orgId, starterCaller(orgId, starter)) : null;
  const mayUse = ({ thing, parent }: JudgedThing): boolean => own !== null && reaches(own(thing, parent), "use");
  const lost = ({ thing, parent }: JudgedThing): boolean => thing.parentId !== null && (!parent || parent.id !== thing.parentId);
  const given = remembered((one) => {
    const { thing, parent } = one;
    if (thing.organisationId !== orgId || hidden(thing, parent)) return false;
    if (lost(one) || (atRest(thing, parent) && !mayUse(one))) return false;
    const consents = input.consents.filter((consent) => isSlotConsent(consent, thing, usedBy));
    if (consents.length === 0) return false;
    if (own !== null && !consents.some((consent) => inCircle(consent, thing, starter)) && !mayUse(one)) return false;
    return onEverySource(thing, (source) => mayUse(source) || given(source));
  });
  const { using } = input;
  // Whom the using thing is for now: at rest its owner and the managers of its place alone.
  if (using !== undefined && atRest(using.thing, using.parent) && (own === null || own(using.thing, using.parent) === null)) return [];
  const itself = { thing: used, parent: usedParent };
  const agreed = input.consents.filter((consent) => isSlotConsent(consent, used, usedBy));
  const gives = given(itself);
  if (own !== null) {
    if (!gives) return [];
    // Who may use the thing himself needs no circle, in any slot. The limits of each slot stay.
    return mayUse(itself) ? agreed : agreed.filter((consent) => inCircle(consent, used, starter));
  }
  if (lost(itself) || restsAnywhere(itself)) return [];
  // Each slot for itself: a consent for one says nothing about another where nobody had to be asked.
  const unasked = nobodyAskedFor(input.consents, used, usedBy).filter((one) => wholeCircleMayUse(itself, one.circle));
  const slots = new Set(unasked.map((one) => one.slotOrKind));
  return [
    ...agreed.filter((consent) => gives || slots.has(consent.slotOrKind)),
    ...unasked.filter((one) => !agreed.some((consent) => consent.slotOrKind === one.slotOrKind)),
  ];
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
  requested_at: Date | string;
  origin: AccessConsent["origin"];
  ended_at: Date | string | null;
}

const COLUMNS =
  "id::text AS id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle," +
  " requested_level, requested_by, given_by, given_at, requested_at, origin, ended_at";

function consentFromRow(row: ConsentRow): AccessConsent {
  const { [AS_SOURCE]: asSource, [LEFT_SLOT]: _left, ...scope } = row.scope;
  return {
    id: row.id,
    ref: { type: row.object_type, id: row.object_id, organisationId: row.organisation_id },
    usedBy: row.used_by,
    slotOrKind: row.slot_or_kind,
    scope,
    circle: row.circle,
    requestedLevel: row.requested_level,
    requestedBy: row.requested_by,
    givenBy: row.given_by,
    givenAt: row.given_at === null ? null : new Date(row.given_at),
    requestedAt: new Date(row.requested_at),
    origin: row.origin,
    endedAt: row.ended_at === null ? null : new Date(row.ended_at),
    ...(asSource === true && row.given_at === null ? { asSource } : {}),
  };
}

/** The open and live consents ON a thing, for the dialog and for a write. Never a row of 24k.5. */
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
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND ended_at IS NULL
        AND origin <> '${NOBODY_ASKED}'${more}
      ORDER BY used_by, slot_or_kind, requested_at, id`,
    params,
  );
  return rows.map(consentFromRow);
}

/**
 * The open and live consents a using thing has in this product, and beside them the rows that say
 * nobody had to be asked (`origin`, 24k.5): `levelThroughSlot` needs all of them.
 */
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

/** One consent by its id, ended ones included. `null` for an id that is none, a row of 24k.5 too. */
export async function loadConsent(
  tx: SqlExecutor,
  orgId: string,
  id: string,
  lock = false,
): Promise<AccessConsent | null> {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  const rows = await tx.query<ConsentRow>(
    `SELECT ${COLUMNS} FROM access_consents WHERE id = $1::uuid AND organisation_id = $2 AND origin <> '${NOBODY_ASKED}'${lock ? " FOR UPDATE" : ""}`,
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

/** One text for one scope, whatever the order of its members. */
function flatScope(scope: Record<string, unknown>): string {
  return JSON.stringify(scope, (_key, part: unknown) =>
    typeof part === "object" && part !== null && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([x], [y]) => (x < y ? -1 : 1)))
      : part,
  );
}

function sameScope(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return flatScope(a) === flatScope(b);
}

/** Does `after` allow nothing that `before` does not (24z.22 q)? Only the product knows its words; without it only the same is within. */
function scopeWithin(
  registry: AccessRegistry | undefined,
  type: string,
  after: Record<string, unknown>,
  before: Record<string, unknown>,
): boolean {
  if (sameScope(after, before)) return true;
  if (registry === undefined || !Object.prototype.hasOwnProperty.call(registry.types, type)) return false;
  try {
    return registry.types[type]?.consentScope?.within(after, before) === true;
  } catch {
    // Nobody knows, so the owner is asked. His dialog has to open for that.
    return false;
  }
}

/** Would these limits widen a consent that lives? Then its owner is asked, also for the people who are in it. */
export function widensScope(registry: AccessRegistry, live: AccessConsent | null, scope: Record<string, unknown> | undefined): boolean {
  return live !== null && scope !== undefined && !scopeWithin(registry, live.ref.type, scope, live.scope);
}

/** What the owner is really asked: exactly what his yes gives. */
export interface ConsentQuestion {
  /** `people`: for more people, or a higher level. `limits`: other limits for everybody who is in the consent already. */
  about: "people" | "limits";
  circle: readonly string[];
  level: StoredLevel;
  scope: Record<string, unknown>;
}

/**
 * Reads an open question beside the consent that lives at the same place (24z.22 q). There is one open row
 * for each place, so when more people and wider limits are both wanted, the people come first and get the
 * limits that live. The wider ones wait in the row, and the yes makes a question of its own out of them.
 */
export function questionOf(registry: AccessRegistry | undefined, open: AccessConsent, live: AccessConsent | null): ConsentQuestion {
  const level = open.slotOrKind === ENTRY_CONSENT ? (open.requestedLevel ?? "see") : "use";
  if (live === null) return { about: "people", circle: open.circle, level, scope: open.scope };
  const limits = within(open.circle, live.circle) && !scopeWithin(registry, open.ref.type, open.scope, live.scope);
  return limits
    ? { about: "limits", circle: live.circle, level, scope: open.scope }
    : { about: "people", circle: open.circle, level, scope: live.scope };
}

/**
 * The mark of the question somebody read (24z.22 p). A hash and never the plain words: the circle can hold
 * teams the reader does not see.
 */
export async function questionFingerprint(open: AccessConsent, question: ConsentQuestion): Promise<string> {
  const { about, circle, level, scope } = question;
  const text = JSON.stringify([open.id, about, sortedCircle(circle), level, flatScope(scope), open.requestedAt?.toISOString() ?? null]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Gives a consent, or adds to the circle of the live one. The same call twice changes nothing.
 * An open question that this answers completely is closed (`replaced`, or turned into the live row).
 *
 * Without `scope` the limits that live stay. When wider ones waited behind the people, they become an open
 * question of their own now, for the whole circle (24z.22 q).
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
    /** For the words of the scope. Without it only the same scope is within another. */
    registry?: AccessRegistry;
  },
): Promise<ConsentChange[]> {
  const present = await loadConsents(tx, key.ref, key);
  const live = present.find((consent) => consent.givenAt !== null) ?? null;
  const open = present.find((consent) => consent.givenAt === null) ?? null;
  const circle = sortedCircle(input.circle);
  const scope = input.scope ?? open?.scope ?? (live === null ? await unaskedScope(tx, key) : undefined);
  const changes: ConsentChange[] = [];

  const scopeStays = input.scope === undefined || (live !== null && sameScope(live.scope, input.scope));
  const lives = live !== null && within(circle, live.circle) && scopeStays;
  if (live === null && open !== null && within(open.circle, circle)) {
    // The question itself becomes the consent: whoever asked finds the answer under its id.
    const rows = await tx.query<ConsentRow>(
      `UPDATE access_consents SET circle = $2::text[], scope = $3::text::jsonb, given_by = $4, given_at = $5, origin = $6
        WHERE id = $1::uuid RETURNING ${COLUMNS}`,
      [open.id, circle, JSON.stringify(scope), input.givenBy, input.now, input.origin],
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
        JSON.stringify(scope ?? {}),
        circle,
        input.requestedBy ?? open?.requestedBy ?? null,
        input.now,
        input.givenBy,
        input.origin,
      ],
    );
    changes.push({ kind: "given", consent: consentFromRow(rows[0] as ConsentRow), before: live?.circle ?? null });
  }
  const now = changes[0]?.consent ?? live;
  if (open === null || now === null || !within(open.circle, now.circle)) return changes;
  const waits = live !== null && input.scope === undefined && !scopeWithin(input.registry, key.ref.type, open.scope, now.scope);
  // It was about the limits before, and nobody said a word about them now.
  if (waits && live !== null && within(open.circle, live.circle)) return changes;
  await endRows(tx, [open.id], "replaced", input.givenBy, input.now);
  if (waits) {
    const consent = await writeQuestion(tx, key, {
      circle: now.circle,
      scope: open.scope,
      asSource: open.asSource === true,
      requestedLevel: open.requestedLevel,
      requestedBy: open.requestedBy ?? input.requestedBy,
      now: input.now,
    });
    changes.push({ kind: "asked", consent, before: null });
  }
  return changes;
}

/** The one open row of a place, new or with another content. `replace`: its circle is the new one, else both together. */
async function writeQuestion(
  tx: SqlExecutor,
  key: ConsentKey,
  question: {
    circle: readonly string[];
    scope: Record<string, unknown> | undefined;
    asSource: boolean;
    requestedLevel: StoredLevel | null;
    requestedBy: string | null;
    now: Date;
    replace?: boolean;
  },
): Promise<AccessConsent> {
  const rows = await tx.query<ConsentRow>(
    `INSERT INTO access_consents
       (id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle,
        requested_level, requested_by, requested_at, origin)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::text::jsonb, $8::text[], $9, $10, $11, 'person')
     ON CONFLICT (organisation_id, object_type, object_id, used_by, slot_or_kind)
       WHERE given_at IS NULL AND ended_at IS NULL AND origin <> '${NOBODY_ASKED}'
     DO UPDATE SET circle = ${question.replace === true ? "EXCLUDED.circle" : UNION}, scope = EXCLUDED.scope,
                   requested_level = EXCLUDED.requested_level,
                   requested_by = EXCLUDED.requested_by, requested_at = EXCLUDED.requested_at
     RETURNING ${COLUMNS}`,
    [
      crypto.randomUUID(),
      key.ref.organisationId,
      key.ref.type,
      key.ref.id,
      key.usedBy,
      key.slotOrKind,
      JSON.stringify({ ...question.scope, ...(question.asSource ? { [AS_SOURCE]: true } : {}) }),
      sortedCircle(question.circle),
      question.requestedLevel,
      question.requestedBy,
      question.now,
    ],
  );
  return consentFromRow(rows[0] as ConsentRow);
}

/**
 * Asks the owner for these principals. Nothing happens when they are covered already, or when
 * the same question is open.
 *
 * Limits wider than those that live are a question too, for everybody who is in the consent (24z.22 q).
 * Until the yes the old ones hold. The limits of the last call are the ones that count: when they lie within
 * those that live, a question about wider ones is taken back (`ended` among the changes).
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
    /** Asked only because something else is made from this thing (24k.7). */
    asSource?: boolean;
    /** For the words of the scope. Without it every other scope counts as wider. */
    registry?: AccessRegistry;
  },
): Promise<{ state: "covered" | "open"; changes: ConsentChange[] }> {
  const present = await loadConsents(tx, key.ref, key);
  const live = present.find((consent) => consent.givenAt !== null) ?? null;
  const open = present.find((consent) => consent.givenAt === null) ?? null;
  const circle = sortedCircle(input.circle);
  if (open?.asSource === true && input.asSource !== true) {
    // Now it is asked for its own sake, and stays when what is made from it goes.
    await tx.query(`UPDATE access_consents SET scope = scope - '${AS_SOURCE}' WHERE id = $1::uuid RETURNING 1`, [open.id]);
  }
  const asSource = input.asSource === true && (open === null || open.asSource === true);
  const { scope: wanted, requestedLevel, requestedBy, now } = input;
  const wider = live !== null && wanted !== undefined && !scopeWithin(input.registry, key.ref.type, wanted, live.scope);
  const covered = live !== null && requestedLevel === null && within(circle, live.circle);
  /** The open question is about the limits alone: everybody in it is in the consent. */
  const limitsOpen = live !== null && open !== null && questionOf(input.registry, open, live).about === "limits";
  /** What waits behind the people changes nothing the owner reads, so nobody is told. */
  const wait = async (scope: Record<string, unknown>): Promise<void> => {
    await tx.query(`UPDATE access_consents SET scope = $2::text::jsonb WHERE id = $1::uuid RETURNING 1`, [
      open?.id,
      JSON.stringify({ ...scope, ...(open?.asSource === true && asSource ? { [AS_SOURCE]: true } : {}) }),
    ]);
  };

  if (covered && !wider) {
    if (open === null || wanted === undefined) return { state: "covered", changes: [] };
    if (limitsOpen && open.requestedLevel === null) {
      return { state: "covered", changes: await endConsents(tx, [open], "unused", requestedBy, now) };
    }
    if (!sameScope(open.scope, wanted)) await wait(wanted);
    return { state: "covered", changes: [] };
  }
  if (covered && open !== null && !limitsOpen) {
    // The people come first. The wider limits wait behind them.
    if (!sameScope(open.scope, wanted ?? open.scope)) await wait(wanted as Record<string, unknown>);
    return { state: "open", changes: [] };
  }
  if (open !== null && open.requestedLevel === requestedLevel && (covered || within(circle, open.circle))) {
    const same = wanted === undefined || sameScope(open.scope, wanted);
    if (same && (covered || !limitsOpen || requestedLevel !== null)) return { state: "open", changes: [] };
    if (live !== null && !limitsOpen) {
      await wait(wanted as Record<string, unknown>);
      return { state: "open", changes: [] };
    }
  }
  const consent = await writeQuestion(tx, key, {
    circle: covered ? (live as AccessConsent).circle : circle,
    scope: wanted ?? open?.scope ?? live?.scope ?? (await unaskedScope(tx, key)),
    asSource,
    requestedLevel,
    requestedBy,
    now,
    // Who is in the consent already is not asked for again beside the new people.
    replace: covered || (limitsOpen && requestedLevel === null),
  });
  return { state: "open", changes: [{ kind: "asked", consent, before: open?.circle ?? null }] };
}

/** Is a question open at this place, for whomever? */
export function isAsked(consents: readonly AccessConsent[], { ref, usedBy, slotOrKind }: ConsentKey): boolean {
  return consents.some(
    (one) =>
      one.givenAt === null && one.endedAt === null && !isNobodyAsked(one) && one.usedBy === usedBy && one.slotOrKind === slotOrKind &&
      one.ref.type === ref.type && one.ref.id === ref.id,
  );
}

/**
 * Stores that nobody had to be asked for this slot, and for whom (24k.5). `circle` is everybody the
 * using thing is for now, so it replaces the one before. No event and no message: nobody did anything.
 *
 * `scope` is the one of the slot, and a run gets `use` within it only (24l.2). Not given, it stays what
 * it was, like in a consent. `circle: null` = the old circle stands, because somebody new is asked
 * for: then only the scope of a row that is there already follows the slot. A caller hands over a
 * `scope` for a row that is there only when the person may use the thing himself, or the whole circle
 * of a save may: nobody widens a run about a thing he has no right to.
 */
export async function noteNobodyAsked(
  tx: SqlExecutor,
  key: ConsentKey,
  circle: readonly string[] | null,
  scope: Record<string, unknown> | undefined,
  now: Date,
): Promise<void> {
  const place = [key.ref.organisationId, key.ref.type, key.ref.id, key.usedBy, key.slotOrKind];
  if (circle === null) {
    if (scope === undefined) return;
    await tx.query(
      `UPDATE access_consents SET scope = $6::text::jsonb
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND used_by = $4 AND slot_or_kind = $5
          AND origin = '${NOBODY_ASKED}' AND ended_at IS NULL RETURNING 1`,
      [...place, JSON.stringify(scope)],
    );
    return;
  }
  // The owner may have been asked about this slot before: then the consent knows its scope, or the question.
  const before = scope === undefined ? await loadConsents(tx, key.ref, key) : [];
  const first = scope ?? (before.find((one) => one.givenAt !== null) ?? before[0])?.scope ?? {};
  await tx.query(
    `INSERT INTO access_consents
       (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_at, scope, origin)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::text[], $8, $9::text::jsonb, '${NOBODY_ASKED}')
     ON CONFLICT (organisation_id, object_type, object_id, used_by, slot_or_kind)
       WHERE origin = '${NOBODY_ASKED}' AND ended_at IS NULL
     DO UPDATE SET circle = EXCLUDED.circle, requested_at = EXCLUDED.requested_at${scope === undefined ? "" : ", scope = EXCLUDED.scope"}
       WHERE access_consents.circle IS DISTINCT FROM EXCLUDED.circle${scope === undefined ? "" : " OR access_consents.scope IS DISTINCT FROM EXCLUDED.scope"}
     RETURNING 1`,
    [crypto.randomUUID(), ...place, sortedCircle(circle), now, JSON.stringify(first)],
  );
}

/** The scope of a slot nobody had to be asked for, for the consent or the question that comes later without one. */
async function unaskedScope(tx: SqlExecutor, { ref, usedBy, slotOrKind }: ConsentKey): Promise<Record<string, unknown> | undefined> {
  if (slotOrKind === ENTRY_CONSENT) return undefined;
  const rows = await tx.query<{ scope: Record<string, unknown> }>(
    `SELECT scope FROM access_consents
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND used_by = $4 AND slot_or_kind = $5
        AND origin = '${NOBODY_ASKED}' AND ended_at IS NULL`,
    [ref.organisationId, ref.type, ref.id, usedBy, slotOrKind],
  );
  return rows[0]?.scope;
}

/** Ends the rows of 24k.5 on a thing: at one place, or all of them. */
export async function endNobodyAsked(
  tx: SqlExecutor,
  ref: ThingRef,
  place: Pick<ConsentKey, "usedBy" | "slotOrKind"> | null,
  reason: ConsentEndReason,
  now: Date,
): Promise<void> {
  await tx.query(
    `UPDATE access_consents SET ended_at = $4, end_reason = $5
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND origin = '${NOBODY_ASKED}' AND ended_at IS NULL
        ${place === null ? "" : "AND used_by = $6 AND slot_or_kind = $7"} RETURNING 1`,
    [ref.organisationId, ref.type, ref.id, now, reason, ...(place === null ? [] : [place.usedBy, place.slotOrKind])],
  );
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

/* ------------------------------------------------------------------------------- sources */

/** A used thing in a slot. */
export interface Place {
  type: string;
  id: string;
  slot: string;
}
/** How a place is named in `sourceOf`. */
export const consentPlace = ({ type, id, slot }: Place): string => `${type}\n${id}\n${slot}`;
export const placeOfRow = ({ ref, slotOrKind }: AccessConsent): Place => ({ type: ref.type, id: ref.id, slot: slotOrKind });

/** The places of everything the things of these slots are made from, down to the ground. */
export async function sourcePlaces(
  tx: SqlExecutor,
  registry: AccessRegistry,
  organisationId: string,
  places: readonly Place[],
): Promise<Set<string>> {
  const found = new Set<string>();
  const add = (thing: AccessThing, slot: string): void => {
    for (const source of thing.sources ?? []) {
      if (source === null) continue;
      const key = consentPlace({ type: source.thing.type, id: source.thing.id, slot });
      if (found.has(key)) continue;
      found.add(key);
      add(source.thing, slot);
    }
  };
  const slots = places.filter(({ type, slot }) => slot !== ENTRY_CONSENT && Object.prototype.hasOwnProperty.call(registry.types, type));
  for (const type of new Set(slots.map((place) => place.type))) {
    if (typeOf(registry, type).sources === undefined) continue;
    const its = slots.filter((place) => place.type === type);
    const things = await loadThings(tx, registry, type, organisationId, [...new Set(its.map(({ id }) => id))]);
    for (const { id, slot } of its) {
      const loaded = things.get(id);
      if (loaded !== undefined) add(loaded.thing, slot);
    }
  }
  return found;
}

/**
 * Places of a using thing without an open or live row that are in its slot all the same, as far as
 * an open question about a source depends on it: the owner said no, or took his yes back, after the
 * question was asked, and nobody took the thing out of the slot (24l.4). An older no is about another time.
 */
export async function placesStillFilled(tx: SqlExecutor, organisationId: string, usedBy: string): Promise<Place[]> {
  return tx.query<Place & Record<string, unknown>>(
    `SELECT DISTINCT gone.object_type AS type, gone.object_id AS id, gone.slot_or_kind AS slot
       FROM access_consents AS gone
       JOIN access_consents AS asked
         ON asked.organisation_id = gone.organisation_id AND asked.used_by = gone.used_by
        AND asked.slot_or_kind = gone.slot_or_kind AND asked.requested_at <= gone.ended_at
      WHERE gone.organisation_id = $1 AND gone.used_by = $2
        AND gone.end_reason <> 'unused' AND gone.scope ->> '${LEFT_SLOT}' IS NULL
        AND asked.given_at IS NULL AND asked.ended_at IS NULL AND asked.origin <> '${NOBODY_ASKED}'
        AND asked.scope ->> '${AS_SOURCE}' = 'true'`,
    [organisationId, usedBy],
  );
}

/** Remembers in the ended rows that these things were taken out of the slot: a no of before keeps nothing any more. */
export async function markLeft(
  tx: SqlExecutor,
  organisationId: string,
  usedBy: string,
  { slot, ref }: { slot?: string | undefined; ref?: { type: string; id: string } | undefined },
): Promise<void> {
  const params: unknown[] = [organisationId, usedBy];
  let more = "";
  if (slot !== undefined) more += ` AND slot_or_kind = $${params.push(slot)}`;
  if (ref !== undefined) more += ` AND object_type = $${params.push(ref.type)} AND object_id = $${params.push(ref.id)}`;
  await tx.query(
    `UPDATE access_consents SET scope = scope || '{"${LEFT_SLOT}": true}'::jsonb
      WHERE organisation_id = $1 AND used_by = $2 AND ended_at IS NOT NULL AND end_reason <> 'unused'
        AND scope ->> '${LEFT_SLOT}' IS NULL${more} RETURNING 1`,
    params,
  );
}

/**
 * The open questions about a source whose reason is gone (24k.7): no thing in the slot is made from
 * it any more. `named` are places that are asked about for their own sake, `still` are places that
 * are in use although they have no row. A question that was
 * asked about the thing itself is never among them, and neither is a consent.
 */
export async function formerSources(
  tx: SqlExecutor,
  registry: AccessRegistry,
  organisationId: string,
  consents: readonly AccessConsent[],
  named: readonly Place[] = [],
  still: readonly Place[] = [],
): Promise<AccessConsent[]> {
  const direct = new Set(named.map(consentPlace));
  const asked = consents.filter((one) => one.asSource === true && one.endedAt === null && !direct.has(consentPlace(placeOfRow(one))));
  if (asked.length === 0) return [];
  const reasons = [...named, ...still, ...consents.filter((one) => !asked.includes(one)).map(placeOfRow)];
  const needed = await sourcePlaces(tx, registry, organisationId, reasons);
  return asked.filter((one) => !needed.has(consentPlace(placeOfRow(one))));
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
  const wanted = [...new Set(ids)];
  const asked = starterCaller(orgId, starter);
  const container = declared.parent === undefined ? null : typeOf(registry, declared.parent.type);
  if (declared.sources !== undefined || declared.heldColumn !== undefined || container?.heldColumn !== undefined) {
    // The filter below knows the lists only, and a type with sources is capped by them (5.4). On a
    // thing at rest the entry of the capability gives nothing (24m.6), so it takes nothing either:
    // otherwise one stopped thing would switch the capability off on all the others.
    const things = await loadThings(tx, registry, type, orgId, wanted);
    return wanted.every((one) => {
      const loaded = things.get(one);
      if (loaded === undefined) return false;
      return restsAnywhere(loaded) || can(loaded.thing, orgId, asked, "use", loaded.parent);
    });
  }
  const above = declared.parent === undefined ? null : typeOf(registry, declared.parent.type);
  const filter = sqlAccess(orgId, asked, "use", {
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

/**
 * What a change of a list may do, and what it does (SPEC-access-core 10.2 to 10.4, 16.5).
 * Pure: `write.ts` loads and locks the rows, asks this file, and writes the answer.
 *
 *  - `parseAccessPatch`: the body, strict.
 *  - `planAccessChange`: every check in the order of 10.3, then the effect. The preview (13.8)
 *    is the same call without a write.
 *  - `ownershipForCreate`: the table of section 4, who owns what is created.
 */
import {
  ENTRY_CONSENT,
  circleOf,
  consentNeeded,
  listedPrincipals,
  needsEntryConsent,
  sortedCircle,
} from "./consents";
import { accessKeysOf, asReleased, atRest, levelOf } from "./levels";
import { P, parsePrincipal } from "./principals";
import { allowedLevel, levelsOffered, placeAtCreateOf, placeOf, typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessConsent,
  type AccessEventAction,
  type AccessPatch,
  type AccessPlan,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type EntryInput,
  type Level,
  type Ownership,
  type OwnershipInput,
  type ParsedAccessPatch,
  type ParsedPrincipal,
  type PendingConsent,
  type PlanAccessChangeInput,
  type PlanAccessChangeResult,
  type PreviewWarning,
  type SlotChoice,
  type StoredLevel,
  type ThingType,
  type UsedByAnswer,
} from "./types";

/** 10.2 */
export const PATCH_PRINCIPALS_MAX = 100;
/** 10.3 step 7 */
export const ENTRIES_MAX = 5_000;

const LEVELS: readonly string[] = ["see", "use", "change"];
const RANK: Readonly<Record<StoredLevel, number>> = { see: 1, use: 2, change: 3 };

/* ------------------------------------------------------------------------------- parsing */

const MEMBERS: readonly string[] = [
  "expectedVersion",
  "set",
  "remove",
  "inherits",
  "keep",
  "public",
  "transferTo",
  "confirm",
  "slotChoices",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 300;
}

class Invalid extends Error {}

function names(value: unknown, member: string): string[] {
  if (!Array.isArray(value) || value.length > PATCH_PRINCIPALS_MAX || !value.every(isName)) {
    throw new Invalid(`"${member}" is a list of at most ${PATCH_PRINCIPALS_MAX} texts.`);
  }
  return value as string[];
}

function read(body: unknown): AccessPatch {
  if (!isRecord(body)) throw new Invalid("The body is an object.");
  const unknown = Object.keys(body).find((member) => !MEMBERS.includes(member));
  if (unknown !== undefined) throw new Invalid("The body has a member that is not known.");
  const version = body.expectedVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
    throw new Invalid('"expectedVersion" is the version the change was made on.');
  }
  const patch: AccessPatch = { expectedVersion: version };

  if (body.set !== undefined) {
    if (!Array.isArray(body.set) || body.set.length > PATCH_PRINCIPALS_MAX) {
      throw new Invalid(`"set" is a list of at most ${PATCH_PRINCIPALS_MAX} entries.`);
    }
    patch.set = body.set.map((entry: unknown) => {
      const fits =
        isRecord(entry) &&
        Object.keys(entry).length === 2 &&
        isName(entry.principal) &&
        typeof entry.level === "string" &&
        LEVELS.includes(entry.level);
      if (!fits) throw new Invalid('An entry of "set" is exactly { principal, level }.');
      return { principal: entry.principal as string, level: entry.level as StoredLevel };
    });
  }
  if (body.remove !== undefined) patch.remove = names(body.remove, "remove");
  if (body.inherits !== undefined) {
    if (typeof body.inherits !== "boolean") throw new Invalid('"inherits" is true or false.');
    patch.inherits = body.inherits;
  }
  if (body.keep !== undefined) {
    if (patch.inherits !== true) throw new Invalid('"keep" goes only with "inherits": true.');
    patch.keep = names(body.keep, "keep");
  }
  if (body.public !== undefined) {
    if (body.public !== null && body.public !== "see" && body.public !== "use") {
      throw new Invalid('"public" is "see", "use" or null.');
    }
    patch.public = body.public;
  }
  if (body.transferTo !== undefined) {
    if (!isName(body.transferTo)) throw new Invalid('"transferTo" is a principal.');
    // `confirm` and `slotChoices` are answers about this very change (13.8), not a second change.
    if (Object.keys(patch).length > 1) {
      throw new Invalid('"transferTo" changes nothing else: it goes with "expectedVersion" and the answers to its warnings.');
    }
    patch.transferTo = body.transferTo;
  }
  if (body.confirm !== undefined) patch.confirm = names(body.confirm, "confirm");
  if (body.slotChoices !== undefined) {
    const choices = isRecord(body.slotChoices) ? Object.entries(body.slotChoices) : null;
    const fits =
      choices !== null &&
      choices.length <= PATCH_PRINCIPALS_MAX &&
      choices.every(([slot, choice]) => isName(slot) && (choice === "fixed" || choice === "starter"));
    if (!fits) throw new Invalid('"slotChoices" names "fixed" or "starter" per slot.');
    patch.slotChoices = Object.fromEntries(choices) as Record<string, SlotChoice>;
  }

  const set = (patch.set ?? []).map((entry) => entry.principal);
  const all = [...set, ...(patch.remove ?? []), ...(patch.keep ?? [])];
  if (all.length > PATCH_PRINCIPALS_MAX) {
    throw new Invalid(`At most ${PATCH_PRINCIPALS_MAX} principals in one call.`);
  }
  if (new Set(set).size !== set.length || new Set(patch.keep).size !== (patch.keep ?? []).length) {
    throw new Invalid("A principal is named twice.");
  }
  const removed = new Set(patch.remove);
  if (removed.size !== (patch.remove ?? []).length) throw new Invalid("A principal is named twice.");
  if ([...set, ...(patch.keep ?? [])].some((principal) => removed.has(principal))) {
    throw new Invalid("A principal cannot be removed and kept or set at once.");
  }
  if (all.includes(P.public)) throw new Invalid('"public" has a member of its own.');
  return patch;
}

/** The body of `PUT` and `preview`. Strict: what is not understood is refused, never ignored. */
export function parseAccessPatch(body: unknown): ParsedAccessPatch {
  try {
    return { ok: true, patch: read(body) };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, code: "VALIDATION", message: error.message };
    throw error;
  }
}

/* -------------------------------------------------------------------------------- events */

export type PlannedEvent = AccessPlan["events"][number];

/** 16.4: `before` and `after` of one event together, as JSON. */
export const EVENT_BYTES_MAX = 4_096;
/** 16.5: from this many changed entries on, entries with the same action share events. */
export const PACK_FROM = 20;

/** One changed entry. `before` or `after` missing: it was not there, or is gone. */
export interface EntryChange {
  principal: string;
  before: StoredLevel | null;
  after: StoredLevel | null;
  /** Why, when it was no click on this very entry: `inherited`, `owner`, `emergency`, … */
  reason?: string;
}

/**
 * 24m.6, in `after` of every event about a list. `held`: written while the thing was at rest, so it
 * gave nobody anything and nobody hears of it. `first`: the list as the first release opened it.
 * `waiting`: the entry was only waiting for a yes (12.2) and never on the list.
 */
export type EventMark = { held?: true; first?: true; waiting?: true };

function bytes(value: unknown): number {
  return value === null ? 0 : new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Fills events one after another, as long as an item still fits. Nothing is ever left out. */
export function packed<T>(items: readonly T[], build: (part: T[]) => PlannedEvent): PlannedEvent[] {
  const events: PlannedEvent[] = [];
  const empty = build([]);
  const base = bytes(empty.before) + bytes(empty.after);
  let part: T[] = [];
  let size = base;
  for (const item of items) {
    const more = bytes(item) + 1;
    if (part.length > 0 && size + more > EVENT_BYTES_MAX) {
      events.push(build(part));
      part = [];
      size = base;
    }
    part.push(item);
    size += more;
  }
  if (part.length > 0) events.push(build(part));
  return events;
}

/**
 * The events of the changed entries of one save (16.5): one per entry, from 20 entries on
 * packed by action into events of at most 4 KB. Every principal is named in both forms.
 */
export function entryEvents(changes: readonly EntryChange[], mark: EventMark = {}): PlannedEvent[] {
  const groups = new Map<string, { action: AccessEventAction; reason?: string; changes: EntryChange[] }>();
  for (const change of changes) {
    if (change.before === change.after) continue;
    const action =
      change.after === null
        ? "access.revoked"
        : change.before === null
          ? "access.granted"
          : "access.level_changed";
    const key = `${action}|${change.reason ?? ""}`;
    const group = groups.get(key) ?? {
      action,
      ...(change.reason === undefined ? {} : { reason: change.reason }),
      changes: [],
    };
    group.changes.push(change);
    groups.set(key, group);
  }
  const pack = changes.length >= PACK_FROM;
  return [...groups.values()].flatMap(({ action, reason, changes: group }): PlannedEvent[] => {
    const why = { ...mark, ...(reason === undefined ? {} : { reason }) };
    if (pack) {
      const items = group.map((change) => ({
        principal: change.principal,
        level: change.after ?? change.before,
        ...(change.before !== null && change.after !== null ? { before: change.before } : {}),
      }));
      return packed(items, (entries) => ({ action, before: null, after: { ...why, entries } }));
    }
    return group.map(({ principal, before, after }) => ({
      action,
      before: before === null ? null : { principal, level: before },
      after: after === null ? why : { principal, level: after, ...why },
    }));
  });
}

/** Reads `access.granted`, `level_changed` and `revoked` entry by entry, packed or not. */
export function entriesOfEvent(event: {
  action: string;
  before?: unknown;
  after?: unknown;
}): EntryChange[] {
  const actions = ["access.granted", "access.level_changed", "access.revoked"];
  if (!actions.includes(event.action)) return [];
  const gone = event.action === "access.revoked";
  const after = isRecord(event.after) ? event.after : {};
  const before = isRecord(event.before) ? event.before : {};
  const why = typeof after.reason === "string" ? { reason: after.reason } : {};
  const level = (value: unknown): StoredLevel | null =>
    typeof value === "string" && LEVELS.includes(value) ? (value as StoredLevel) : null;
  if (Array.isArray(after.entries)) {
    return after.entries.filter(isRecord).map((entry) => ({
      principal: String(entry.principal),
      before: gone ? level(entry.level) : level(entry.before),
      after: gone ? null : level(entry.level),
      ...why,
    }));
  }
  const principal = gone ? before.principal : after.principal;
  if (typeof principal !== "string") return [];
  return [
    { principal, before: level(before.level), after: gone ? null : level(after.level), ...why },
  ];
}

/* -------------------------------------------------------------------------- effective list */

/** A list as it is or would be, `public` included in `entries`. */
export interface ListState {
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  entries: ReadonlyArray<EntryInput>;
}

/** The thing with another list, for the rule. */
export function withList(thing: AccessThing, state: ListState): AccessThing {
  const entries = state.entries.map((entry) => ({
    ...entry,
    grantedBy: null,
    grantedAt: new Date(0),
    origin: "person" as const,
  }));
  return {
    ...thing,
    ownerUserId: state.ownerUserId,
    managedBy: state.managedBy,
    inherits: state.inherits,
    accessKeys: accessKeysOf({ ownerUserId: state.ownerUserId, managedBy: state.managedBy, entries }),
  };
}

/** Who gained and who lost something, inherited entries and `public` included. `changed`: the thing with the list `after`, when it is there already. */
export function compareLists(
  thing: AccessThing,
  before: ListState,
  after: ListState,
  parentBefore: AccessThing | null,
  parentAfter: AccessThing | null = parentBefore,
  changed: AccessThing = withList(thing, after),
): { widened: boolean; narrowed: boolean } {
  const ranks = (state: ListState, parent: AccessThing | null, listed: AccessThing): Map<string, number> => {
    const list = listedPrincipals(listed, parent);
    // At rest it is not on the internet either (24m.6).
    if (atRest(listed, parent)) return list;
    for (const entry of state.entries) if (entry.principal === P.public) list.set(P.public, RANK[entry.level]);
    return list;
  };
  const old = ranks(before, parentBefore, withList(thing, before));
  const now = ranks(after, parentAfter, changed);
  let widened = false;
  let narrowed = false;
  for (const principal of new Set([...old.keys(), ...now.keys()])) {
    const was = old.get(principal) ?? 0;
    const is = now.get(principal) ?? 0;
    if (is > was) widened = true;
    if (is < was) narrowed = true;
  }
  return { widened, narrowed };
}

/**
 * Who gets in, or gets more, because the thing takes over the list of a parent (5.3): by a switch
 * of `inherits` or by a move. They were never named in the patch, and they open the thing all the
 * same. `public` is never inherited (5.5).
 */
export function gainedThroughParent(
  thing: AccessThing,
  before: { inherits: boolean; parent: AccessThing | null },
  after: { inherits: boolean; parent: AccessThing | null },
): string[] {
  if (!after.inherits || after.parent === null) return [];
  const had = listedPrincipals({ ...thing, inherits: before.inherits }, before.parent);
  return [...listedPrincipals(after.parent, null)]
    .filter(([principal, rank]) => principal !== P.public && rank > (had.get(principal) ?? 0))
    .map(([principal]) => principal);
}

/** Does this used thing still hold one of these back? The actor's own things never do (12.1 rule 2). */
export function holdsBack(item: UsedByAnswer, principals: ReadonlySet<string>): boolean {
  return item.status !== "covered" && !item.actorIsOwner && item.principals.some((name) => principals.has(name));
}

/** The things whose owners have to agree, each once: one source may stand behind several slots. */
function waitingOn(items: readonly UsedByAnswer[]): PendingConsent["waitingFor"] {
  const things = new Map(
    items.map((item) => [`${item.ref.product}/${item.ref.type}/${item.ref.id}`, { ref: item.ref, ownerName: item.ownerName }]),
  );
  return [...things.values()];
}

/** `details` of `409 CONSENT_REQUIRED`: whose yes is missing, never for whom. */
export function consentRequired(items: readonly UsedByAnswer[]): Record<string, unknown> {
  return { waitingFor: waitingOn(items) };
}

/** The warnings of 13.8 the person has not confirmed. */
export function unconfirmed(
  warnings: readonly PreviewWarning[],
  answer: Pick<AccessPatch, "confirm" | "slotChoices">,
): PreviewWarning[] {
  const confirmed = new Set(answer.confirm);
  return warnings.filter(
    (warning) =>
      warning.needsConfirm &&
      !confirmed.has(warningName(warning)) &&
      !(warning.slot !== undefined && answer.slotChoices?.[warning.slot] === "starter"),
  );
}

/** What the platform says about one principal, as a refusal of 10.3 step 6, or `null`. */
export function checkRefusal(
  checked: PlanAccessChangeInput["checked"],
  principal: string,
): { status: number; code: string; details?: Record<string, unknown> } | null {
  const answer = checked.get(principal);
  if (answer === undefined || (!answer.ok && answer.code === "UNAVAILABLE")) {
    return { status: 503, code: "PRINCIPAL_CHECK_UNAVAILABLE" };
  }
  if (!answer.ok && answer.code === "ORG_SHARING_OFF") return { status: 403, code: "ORG_SHARING_OFF" };
  if (!answer.ok || answer.archived === true) {
    return { status: 400, code: "PRINCIPAL_UNKNOWN", details: { principal } };
  }
  return null;
}

/** The thing and its parent as they are once nothing is at rest any more (24m.6). Otherwise as they came. */
export function releasedPair({ thing, entries, parent }: Pick<PlanAccessChangeInput, "thing" | "entries" | "parent">): {
  thing: AccessThing;
  parent: AccessThing | null;
} {
  const above = parent?.thing ?? null;
  if (!atRest(thing, above)) return { thing, parent: above };
  return {
    thing: asReleased(thing, entries),
    parent: parent !== null && parent.thing.held === true ? asReleased(parent.thing, parent.entries) : above,
  };
}

/* ------------------------------------------------------------------------------ the plan */

function refuse(status: number, code: string, details?: Record<string, unknown>): PlanAccessChangeResult {
  return { ok: false, status, code, ...(details === undefined ? {} : { details }) };
}

/** How a warning is named in `confirm`: `<product>/<type>/<id>`, or its kind (13.8). */
export function warningName(warning: Pick<PreviewWarning, "kind" | "ref">): string {
  const { ref } = warning;
  return ref === undefined ? warning.kind : `${ref.product}/${ref.type}/${ref.id}`;
}

/** Who may change the list: whoever may edit, or, where the type says so, only the owner (`listChangedBy`). */
export function mayChangeList(declared: Pick<ThingType, "listChangedBy">, level: Level | null): boolean {
  return level === "owner" || (level === "change" && declared.listChangedBy !== "owner");
}

/**
 * The one `thing:` a person may put on this list, and up to which level: what the thing lies in, where
 * its type says so (`containerEntry`). Read from the loaded parent, never from what was sent.
 */
export function containerOf(
  registry: AccessRegistry,
  thing: Pick<AccessThing, "type">,
  parent: Pick<AccessThing, "type" | "id"> | null,
): EntryInput | null {
  const level = typeOf(registry, thing.type).containerEntry;
  if (level === undefined || parent === null) return null;
  const parsed = parsePrincipal(`thing:${registry.productKey}/${parent.type}/${parent.id}`);
  return parsed === null ? null : { principal: parsed.principal, level };
}

/**
 * The checks of 10.3 in their order, first failure wins, then the effect. Reads nothing: what
 * it needs comes in, and what is missing never reads as a yes.
 */
export function planAccessChange(input: PlanAccessChangeInput): PlanAccessChangeResult {
  const { registry, thing, caller, patch, checked } = input;
  const declared = typeOf(registry, thing.type);
  const parent = input.parent?.thing ?? null;

  // 1. A person at the screen.
  if (caller.humanPresent !== true) return refuse(403, "HUMAN_ONLY");
  // 2. Who sees nothing learns nothing.
  const level = levelOf(thing, thing.organisationId, caller, parent);
  if (level === null) return refuse(404, "NOT_FOUND");
  // 3. The level.
  const container = containerOf(registry, thing, parent);
  const isContainer = ({ principal }: Pick<EntryInput, "principal">): boolean => principal === container?.principal;
  // Setting or raising it is the owner's consent (12.3), so nobody else can.
  const agrees = (patch.set ?? []).some((entry) => {
    const has = input.entries.find(isContainer);
    return isContainer(entry) && (has === undefined || RANK[entry.level] > RANK[has.level]);
  });
  const forOwner =
    patch.inherits !== undefined || patch.public !== undefined || patch.transferTo !== undefined || agrees;
  if (forOwner && level !== "owner") return refuse(403, "FORBIDDEN", { needs: "owner" });
  if (!mayChangeList(declared, level)) {
    return refuse(403, "FORBIDDEN", { needs: declared.listChangedBy === "owner" ? "owner" : "change" });
  }
  // Before the version: no newer one would change this answer (24x.13).
  if (patch.transferTo !== undefined && declared.transferable === false) return refuse(409, "NOT_TRANSFERABLE");
  // 4. The version.
  if (patch.expectedVersion !== thing.accessVersion) return refuse(409, "VERSION_CONFLICT");

  if (patch.inherits !== undefined && (declared.parent === undefined || parent === null)) {
    return refuse(400, "VALIDATION", { member: "inherits" });
  }
  if (Object.keys(patch.slotChoices ?? {}).length > 0 && declared.hooks?.onSlotChoices === undefined) {
    return refuse(400, "VALIDATION", { member: "slotChoices" });
  }

  // At rest the list is stored and gives nobody anything (24m.6). Everything is checked for the day
  // it is released: whoever comes in then was checked and agreed to like anybody else.
  const mark: EventMark = atRest(thing, parent) ? { held: true } : {};
  const { thing: free, parent: freeParent } = releasedPair(input);

  const current = new Map(input.entries.map((entry) => [entry.principal, entry]));
  const next = new Map<string, EntryInput>(
    input.entries.map(({ principal, level: has }) => [principal, { principal, level: has }]),
  );
  /** Why an entry changed, when it was no click on this very entry. */
  const reasons = new Map<string, string>();
  const consents: AccessPlan["consents"] = [];
  const before: ListState = { ...thing, entries: input.entries };
  let owner = { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy };
  let inherits = thing.inherits;
  /** The owner of the thing agrees to its container: for everybody that one is for now (12.1 rule 2). */
  const agree = (): void => {
    if (container === null || input.parent === null) return;
    const circle = circleOf({ ...input.parent.thing, entries: input.parent.entries });
    consents.push({ kind: "give", usedBy: container.principal, slotOrKind: ENTRY_CONSENT, circle });
  };
  /** Effects that are refused at step 9, found on the way. */
  let refusedEffect: PlanAccessChangeResult | null = null;

  // The switch comes first: "own list, but without this team" is one save.
  if (patch.inherits === false && thing.inherits && input.parent !== null) {
    inherits = false;
    const above = input.parent;
    const copies: EntryInput[] = above.entries.filter((entry) => entry.principal !== P.public);
    if (above.thing.ownerUserId !== null) {
      copies.push({ principal: P.user(above.thing.ownerUserId), level: "change" });
    }
    if (above.thing.managedBy !== null) copies.push({ principal: above.thing.managedBy, level: "change" });
    for (const copy of copies) {
      const has = next.get(copy.principal);
      if (has !== undefined && RANK[has.level] >= RANK[copy.level]) continue;
      next.set(copy.principal, { principal: copy.principal, level: copy.level });
      reasons.set(copy.principal, "inherited");
      if (needsEntryConsent(copy.principal)) {
        // The circle the parent's owner agreed to. Nobody gains anything by this click.
        const given = liveEntryConsent(input.parentConsents, copy.principal);
        const circle = given?.circle ?? circleOf({ ...above.thing, entries: [] });
        consents.push({ kind: "give", usedBy: copy.principal, slotOrKind: ENTRY_CONSENT, circle: [...circle] });
      }
    }
    // The container as well, where the type names one. No person gains anything. A level the owner chose stays.
    if (container !== null && !next.has(container.principal)) {
      next.set(container.principal, container);
      reasons.set(container.principal, "inherited");
      agree();
    }
    if (owner.ownerUserId === null && owner.managedBy === null) {
      if (caller.personUserId === null) refusedEffect = refuse(409, "NO_OWNER");
      else owner = { ownerUserId: caller.personUserId, managedBy: null };
    }
  }
  if (patch.inherits === true && !thing.inherits && parent !== null) {
    inherits = true;
    const keep = new Set(patch.keep);
    const above = listedPrincipals(freeParent as AccessThing, null);
    for (const principal of [...next.keys()]) {
      if (principal === P.public || keep.has(principal)) continue;
      next.delete(principal);
      // What the parent gives as well is no loss, only no longer written down twice: otherwise a
      // team taken off the parent would stay on the thing.
      const has = current.get(principal);
      const stays = has !== undefined && (above.get(principal) ?? 0) >= RANK[has.level];
      if (stays) reasons.set(principal, "inherited");
    }
  }
  const ownerPrincipal = owner.ownerUserId === null ? null : P.user(owner.ownerUserId);
  // The owner needs no entry beside his ownership, also not as the owner of the parent (24u.2).
  const ownEntry = owner.ownerUserId !== thing.ownerUserId || !current.has(ownerPrincipal ?? "");
  if (ownerPrincipal !== null && ownEntry && next.delete(ownerPrincipal)) {
    reasons.set(ownerPrincipal, "owner");
  }

  const removed = patch.remove ?? [];
  for (const principal of removed) next.delete(principal);
  // Copied above and taken off in the same save: there was never an entry to agree to.
  const agreed = consents.filter((consent) => next.has(consent.usedBy));
  consents.splice(0, consents.length, ...agreed);

  const publicBefore = (current.get(P.public)?.level ?? null) as "see" | "use" | null;
  const publicAfter = patch.public === undefined ? publicBefore : patch.public;
  const publicRaised =
    publicAfter !== null && (publicBefore === null || RANK[publicAfter] > RANK[publicBefore]);

  // 5. Every new or raised principal, and every level that is written.
  const wanted = (patch.set ?? []).filter((entry) => entry.principal !== ownerPrincipal);
  const changing = wanted.filter((entry) => next.get(entry.principal)?.level !== entry.level);
  const raised = changing.filter((entry) => {
    const has = next.get(entry.principal);
    return has === undefined || RANK[entry.level] > RANK[has.level];
  });
  const offered = levelsOffered(registry, thing.type);
  for (const entry of changing) {
    const details = { principal: entry.principal };
    if (raised.includes(entry)) {
      const parsed = parsePrincipal(entry.principal);
      const foreign =
        parsed !== null &&
        ((parsed.organisationId !== null && parsed.organisationId !== thing.organisationId) ||
          (parsed.kind === "lab_group" && parsed.productKey !== registry.productKey));
      const most = isContainer(entry)
        ? (container as EntryInput).level
        : parsed === null || foreign
          ? null
          : allowedLevel(registry, thing.type, parsed.kind);
      if (most === null) return refuse(400, "PRINCIPAL_NOT_ALLOWED", details);
      if (RANK[entry.level] > RANK[most]) return refuse(400, "LEVEL_NOT_OFFERED", details);
    }
    if (!offered.includes(entry.level)) return refuse(400, "LEVEL_NOT_OFFERED", details);
  }
  if (publicRaised && publicAfter !== null) {
    const most = allowedLevel(registry, thing.type, "public");
    const details = { principal: P.public };
    if (most === null) return refuse(400, "PRINCIPAL_NOT_ALLOWED", details);
    if (RANK[publicAfter] > RANK[most] || !offered.includes(publicAfter)) {
      return refuse(400, "LEVEL_NOT_OFFERED", details);
    }
  }
  const target = patch.transferTo === undefined ? null : parsePrincipal(patch.transferTo);
  if (patch.transferTo !== undefined && target?.kind !== "user") {
    return refuse(400, "TARGET_NOT_ELIGIBLE");
  }

  // 6. The platform knows them. Lowering and removing never asks.
  const inherited = gainedThroughParent(free, { inherits: thing.inherits, parent: freeParent }, { inherits, parent: freeParent });
  // Whoever stands on the parent was checked there. Only the setting of the company is about THIS
  // thing: who may not share with the whole company may not do it by a switch either.
  const company = inherited.filter((principal) => principal === P.org(thing.organisationId));
  // Its container is here, loaded with it. The platform knows no things.
  const asked = raised.filter((entry) => !isContainer(entry)).map((entry) => entry.principal);
  for (const principal of [...asked, ...company]) {
    const refusal = checkRefusal(checked, principal);
    if (refusal !== null) return refuse(refusal.status, refusal.code, refusal.details);
    // Without the circle nobody can say who would get in through the capability.
    const answer = checked.get(principal);
    if (parsePrincipal(principal)?.kind === "cap" && answer?.ok === true && answer.circle === undefined) {
      return refuse(503, "PRINCIPAL_CHECK_UNAVAILABLE");
    }
  }
  if (target !== null && target.id !== thing.ownerUserId) {
    const answer = checked.get(target.principal);
    if (answer === undefined || (!answer.ok && answer.code === "UNAVAILABLE")) {
      return refuse(503, "PRINCIPAL_CHECK_UNAVAILABLE");
    }
    if (!answer.ok || answer.hasProduct !== true) return refuse(400, "TARGET_NOT_ELIGIBLE");
  }

  // The effect of the entries, so that 7 can count and 8 can see who loses his access.
  const pendingEntries: EntryInput[] = [];
  const pending: PendingConsent[] = [];
  const waitsFor = (principal: string): PendingConsent["waitingFor"] =>
    waitingOn((input.used ?? []).filter((item) => item.by === undefined && holdsBack(item, new Set([principal]))));
  const waits = (entry: EntryInput): boolean => {
    const waitingFor = waitsFor(entry.principal);
    if (waitingFor.length === 0) return false;
    pendingEntries.push({ principal: entry.principal, level: entry.level });
    pending.push({ principal: entry.principal, level: entry.level, waitingFor });
    return true;
  };
  const isCapability = (entry: EntryInput): boolean => parsePrincipal(entry.principal)?.kind === "cap";
  for (const entry of changing) {
    if (raised.includes(entry) && (isCapability(entry) || waits(entry))) continue;
    next.set(entry.principal, { principal: entry.principal, level: entry.level });
    if (raised.includes(entry) && isContainer(entry)) agree();
  }
  if (publicAfter === null) next.delete(P.public);
  else if (!publicRaised || !waits({ principal: P.public, level: publicAfter })) {
    next.set(P.public, { principal: P.public, level: publicAfter });
  }
  // Capabilities last: whether their circle is wider is asked of the list as it will be.
  for (const entry of raised.filter(isCapability)) {
    if (waits(entry)) continue;
    const answer = checked.get(entry.principal);
    const known = answer?.ok === true ? answer : null;
    const circle = sortedCircle([
      ...(known?.circle ?? []),
      ...(known?.ownerUserId ? [P.user(known.ownerUserId)] : []),
    ]);
    const now = withList(free, { ...owner, inherits, entries: [...next.values()] });
    const need = consentNeeded({
      used: now,
      usedParent: freeParent,
      usedBy: entry.principal,
      actor: caller,
      circle,
      live: liveEntryConsent(input.consents, entry.principal),
      min: "see",
    });
    if (need.needed) {
      consents.push({
        kind: "ask",
        usedBy: entry.principal,
        slotOrKind: ENTRY_CONSENT,
        circle,
        requestedLevel: entry.level,
      });
      const ref = { product: registry.productKey, type: thing.type, id: thing.id };
      pending.push({ principal: entry.principal, level: entry.level, waitingFor: [{ ref, ownerName: null }] });
    } else {
      consents.push({ kind: "give", usedBy: entry.principal, slotOrKind: ENTRY_CONSENT, circle });
      next.set(entry.principal, { principal: entry.principal, level: entry.level });
    }
  }
  const newInCircle = [
    ...new Set([...raised.map((entry) => entry.principal), ...(publicRaised ? [P.public] : []), ...inherited]),
  ];
  // Only an entry of this very thing can wait. What comes through a parent is there at once, so the
  // yes has to be there before: for the list this thing takes over, and for what this one contains.
  const through = new Set(inherited);
  const opened = new Set(newInCircle);
  const missing = (input.used ?? []).filter((item) => holdsBack(item, item.by === undefined ? through : opened));
  if (missing.length > 0) refusedEffect ??= refuse(409, "CONSENT_REQUIRED", consentRequired(missing));

  if (target !== null && target.id !== thing.ownerUserId) {
    if (thing.ownerUserId === null && thing.managedBy === null) {
      refusedEffect = refuse(409, "INHERITS_OWNER");
    } else {
      const old = thing.ownerUserId === null ? (thing.managedBy as string) : P.user(thing.ownerUserId);
      owner = { ownerUserId: target.id, managedBy: null };
      next.set(old, { principal: old, level: "change" });
      reasons.set(old, "owner");
      if (next.delete(target.principal)) reasons.set(target.principal, "owner");
      newInCircle.push(target.principal);
      const its = (input.used ?? []).filter((item) => holdsBack(item, new Set([target.principal])));
      const waitingFor = waitingOn(its);
      // An owner cannot wait. Until the answer the second gate refuses him the used thing (12.4).
      if (waitingFor.length > 0) pending.push({ principal: target.principal, level: "change", waitingFor });
    }
  }

  // 7. Taking away is never refused for being too many.
  if (next.size > ENTRIES_MAX && next.size > current.size) return refuse(400, "TOO_MANY_ENTRIES");

  // 8. What the person has to confirm.
  const after: ListState = { ...owner, inherits, entries: [...next.values()] };
  const warnings: PreviewWarning[] = [...(input.warnings ?? [])];
  const changed = withList(thing, after);
  if (levelOf(changed, thing.organisationId, caller, parent) === null) {
    warnings.push({ kind: "loses_access", needsConfirm: true });
  }
  // A new owner gets in like a new entry, with everything the thing works with.
  const handsOver = target !== null && target.id !== thing.ownerUserId;
  const adds = raised.length > 0 || publicRaised || inherited.length > 0 || handsOver;
  if (adds && unconfirmed(warnings, patch).length > 0) return refuse(409, "CONFIRM_REQUIRED", { warnings });

  // 9. The effect.
  if (refusedEffect !== null) return refusedEffect;

  const dropped = [...current.values()].filter((entry) => !next.has(entry.principal));
  const upsert = [...next.values()].filter(
    (entry) => entry.principal !== P.public && current.get(entry.principal)?.level !== entry.level,
  );
  for (const entry of dropped) {
    if (needsEntryConsent(entry.principal)) {
      const endReason = level === "owner" ? "owner" : "unused";
      consents.push({ kind: "end", usedBy: entry.principal, slotOrKind: ENTRY_CONSENT, circle: [], endReason });
    }
  }
  // Taking a request back: the principal was named, and he does not wait after this save.
  const waitingNow = new Set(pendingEntries.map((entry) => entry.principal));
  const named = [...wanted.map((entry) => entry.principal), ...removed];
  if (patch.public !== undefined) named.push(P.public);
  const dropPending = named.filter(
    (principal) =>
      !waitingNow.has(principal) && (input.waiting ?? []).some((entry) => entry.principal === principal),
  );
  for (const principal of named) {
    const asks = (input.consents ?? []).some(
      (consent) =>
        consent.usedBy === principal &&
        consent.slotOrKind === ENTRY_CONSENT &&
        consent.givenAt === null &&
        consent.endedAt === null,
    );
    if (asks && !consents.some((consent) => consent.usedBy === principal)) {
      // Only the open question. A live consent stays with its entry.
      consents.push({
        kind: "end",
        usedBy: principal,
        slotOrKind: ENTRY_CONSENT,
        circle: [],
        openOnly: true,
        endReason: "unused",
      });
    }
  }

  const ownerChanged = owner.ownerUserId !== thing.ownerUserId || owner.managedBy !== thing.managedBy;
  const { widened, narrowed } = compareLists(thing, before, after, parent, parent, changed);
  const events: PlannedEvent[] = [];
  if (inherits !== thing.inherits) {
    events.push({
      action: "access.inheritance_changed",
      before: { inherits: thing.inherits },
      after: { inherits },
    });
  }
  if (ownerChanged) {
    events.push({
      action: "access.owner_changed",
      before: { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy },
      after: { ...owner },
    });
  }
  const publicNow = (next.get(P.public)?.level ?? null) as "see" | "use" | null;
  if (publicNow !== publicBefore) {
    events.push({ action: "access.public_changed", before: { level: publicBefore }, after: { level: publicNow, ...mark } });
  }
  const principals = [...new Set([...current.keys(), ...next.keys()])].filter((name) => name !== P.public);
  events.push(
    ...entryEvents(
      principals
        .map((principal): EntryChange => ({
          principal,
          before: current.get(principal)?.level ?? null,
          after: next.get(principal)?.level ?? null,
          ...(reasons.has(principal) ? { reason: reasons.get(principal) as string } : {}),
        }))
        .filter((change) => change.before !== change.after),
      mark,
    ),
  );

  return {
    ok: true,
    plan: {
      upsert: upsert.map((entry) => ({ ...entry, origin: "person" })),
      remove: dropped.filter((entry) => entry.principal !== P.public).map((entry) => entry.principal),
      block: dropped
        .filter((entry) => entry.origin === "system" && !reasons.has(entry.principal))
        .map((entry) => entry.principal),
      unblock: wanted.map((entry) => entry.principal),
      ...(ownerChanged ? { owner } : {}),
      ...(inherits === thing.inherits ? {} : { inherits }),
      ...(publicNow === publicBefore ? {} : { publicLevel: publicNow }),
      consents,
      pendingEntries,
      dropPending,
      newInCircle,
      warnings,
      pending,
      events,
      narrowed,
      widened,
    },
  };
}

function liveEntryConsent(
  consents: readonly AccessConsent[] | undefined,
  usedBy: string,
): AccessConsent | null {
  return (
    (consents ?? []).find(
      (consent) =>
        consent.usedBy === usedBy &&
        consent.slotOrKind === ENTRY_CONSENT &&
        consent.givenAt !== null &&
        consent.endedAt === null,
    ) ?? null
  );
}

/* ----------------------------------------------------------------------------- ownership */

function noRule(why: string): AccessUsageError {
  return new AccessUsageError("NO_CREATE_RULE", why);
}

/**
 * Who owns what this caller creates, and which entries it gets: the table at the end of
 * section 4. Reach, capability and its owner come from the verified caller only.
 */
export function ownershipForCreate(
  registry: AccessRegistry,
  caller: Caller,
  input: OwnershipInput,
): Ownership {
  const declared = typeOf(registry, input.type);
  const basis = Object.freeze({ ...input });
  const org = caller.organisationId;
  const place = placeOf(registry, org);
  const createdBy = caller.personUserId;
  const make: Make = (who, entries) => {
    const ownerUserId = "person" in who ? who.person : null;
    if (ownerUserId !== null) P.user(ownerUserId);
    return {
      ownerUserId,
      managedBy: "group" in who ? who.group : null,
      createdBy,
      inherits: false,
      // An owner needs no entry beside his ownership.
      entries: entries.filter((entry) => ownerUserId === null || entry.principal !== P.user(ownerUserId)),
      basis,
    };
  };

  const jobs = caller.callerKind === "service" ? caller.principals.map(parsePrincipal) : [];
  const job = jobs.find((principal) => principal?.kind === "svc") ?? null;
  if (input.askedBy !== undefined) {
    // Everybody else would write a foreign name into the protocol with it.
    if (job === null || job.productKey !== registry.productKey) throw noRule("Only the product's own service says for whom it acts.");
    if (typeof input.askedBy !== "string" || parsePrincipal(`user:${input.askedBy.toLowerCase()}`) === null) {
      throw noRule("askedBy is the id of a person.");
    }
    if (input.forPersonUserId !== undefined) throw noRule("A thing for a named person belongs to him, not to the place.");
    if (input.insideParent) throw noRule("A contained thing has no place of its own, so there is nothing to note.");
  }

  if (input.insideParent) {
    if (declared.parent === undefined) throw noRule(`The type ${input.type} has no parent.`);
    return { ownerUserId: null, managedBy: null, createdBy, inherits: true, entries: [], basis };
  }
  if (input.forPersonUserId !== undefined && caller.callerKind !== "service") {
    throw noRule("Only a job of a product creates something for a named person.");
  }

  const ofType = placeAtCreateOf(registry, input.type, org);
  if (ofType !== null) {
    if (input.forPersonUserId !== undefined) throw noRule(`A thing of the type ${input.type} belongs to the place.`);
    const itself = mayCreateForPlace(registry, caller, input, job, make);
    const more = itself === null || input.askedBy !== undefined ? [] : [itself];
    return make({ group: ofType.managedBy }, [...more, ...ofType.entries]);
  }

  const everybody: EntryInput = { principal: P.org(org), level: declared.companyLevelAtCreate ?? "change" };
  const company: EntryInput[] = input.companyWideToday === true ? [everybody] : [];
  switch (caller.callerKind) {
    case "human":
    case "via":
      if (caller.personUserId === null) throw noRule("There is no person behind this caller.");
      if (declared.noteCallingProduct === true && caller.callerKind === "human" && caller.callingProduct !== undefined) {
        return make({ person: caller.personUserId }, [{ principal: P.svc(caller.callingProduct, org), level: "change" }]);
      }
      return make({ person: caller.personUserId }, []);

    case "run":
      return forRun(caller, input, place, everybody, make);

    case "service": {
      if (job === null) throw noRule("This job has no name.");
      const entry: EntryInput = { principal: job.principal, level: "change" };
      if (input.forPersonUserId !== undefined) return make({ person: input.forPersonUserId }, [entry]);
      if (job.productKey !== registry.productKey) {
        throw noRule("A job of another product creates things for a named person only.");
      }
      // Where a person's click is behind it, no entry for the product stays (24z.2).
      return make({ group: place }, input.askedBy === undefined ? [entry, ...company] : company);
    }

    case "key":
      if (caller.keyId === null) throw noRule("This key has no id.");
      return make({ group: place }, [{ principal: P.key(caller.keyId), level: "change" }, ...company]);

    case "thing": {
      const self = caller.principals.map(parsePrincipal).find((principal) => principal?.kind === "thing");
      const acting = input.acting;
      if (!self || acting === undefined) throw noRule("The acting thing and its owner are needed.");
      const entry: EntryInput = { principal: self.principal, level: "change" };
      if (acting.ownerUserId !== null) return make({ person: acting.ownerUserId }, [entry]);
      if (acting.managedBy !== null) return make({ group: acting.managedBy }, [entry]);
      throw noRule("The acting thing has neither an owner nor a place.");
    }

    default:
      throw noRule("This kind of caller creates nothing.");
  }
}

type Make = (who: { person: string | null } | { group: string }, entries: EntryInput[]) => Ownership;

/**
 * The type has said who holds the thing. Whoever creates nothing elsewhere creates nothing here either
 * (4), and neither does another product or a thing that acts. Answers the entry of the product's own job.
 */
function mayCreateForPlace(
  registry: AccessRegistry,
  caller: Caller,
  input: OwnershipInput,
  job: ParsedPrincipal | null,
  make: Make,
): EntryInput | null {
  switch (caller.callerKind) {
    case "human":
    case "via":
      if (caller.personUserId === null) throw noRule("There is no person behind this caller.");
      return null;
    case "run": {
      const org = caller.organisationId;
      // For its refusals only. The circle of the capability plays no part, so no answer about it is fine.
      forRun(caller, { ...input, circle: null }, placeOf(registry, org), { principal: P.org(org), level: "change" }, make);
      return null;
    }
    case "key":
      if (caller.keyId === null) throw noRule("This key has no id.");
      return null;
    case "service":
      if (job === null) throw noRule("This job has no name.");
      if (job.productKey !== registry.productKey) throw noRule("Another product puts nothing into the place of this one.");
      return { principal: job.principal, level: "change" };
    default:
      throw noRule("This kind of caller puts nothing into the place.");
  }
}

function forRun(
  caller: Caller,
  input: OwnershipInput,
  place: string,
  everybody: EntryInput,
  make: Make,
): Ownership {
  const org = caller.organisationId;
  const reach = caller.reach ?? "";

  // The three forms of an old token. It has no capability, so it writes no `cap:` entry.
  if (reach === "agt:private") {
    if (caller.capabilityOwnerUserId === null) throw noRule("This old agent has no owner.");
    return make({ person: caller.capabilityOwnerUserId }, []);
  }
  if (reach === "agt:collection") {
    const team = caller.principals.map(parsePrincipal).find((principal) => principal?.kind === "team");
    if (!team || team.id === null) throw noRule("This old agent has no team.");
    return make({ group: P.teamManagers(team.id) }, [{ principal: team.principal, level: "change" }]);
  }
  if (reach === "agt:organisation") return make({ group: place }, [everybody]);

  if (caller.capabilityId === null) throw noRule("This run has no capability.");
  const capability: EntryInput = { principal: P.cap(caller.capabilityId), level: "change" };
  const owner = caller.capabilityOwnerUserId;
  const who = owner === null ? { group: place } : { person: owner };
  const parsed = parsePrincipal(reach);

  if (parsed?.kind === "team") {
    return make(who, [capability, { principal: parsed.principal, level: "change" }]);
  }
  if (reach.startsWith("person:")) {
    if (owner === null || reach !== `person:${owner}`) throw noRule("The reach names no owner.");
    return make(who, [capability]);
  }
  if (reach !== "org") throw noRule("This run has no reach.");

  if (input.circle === undefined) {
    throw new AccessUsageError(
      "CIRCLE_MISSING",
      "Ask the platform for the circle of the capability first. No answer is `null`, not a missing argument.",
    );
  }
  if (input.circle === null) return make(who, [capability]);
  if (owner === null || input.circle.companyShare === true) {
    return make(who, [capability, everybody]);
  }
  // Results are never visible to more people than the capability itself.
  const own = input.circle.entries.filter((entry) => {
    const principal = parsePrincipal(entry.principal);
    const kinds = ["user", "team", "platform_group"];
    return (
      principal !== null &&
      kinds.includes(principal.kind) &&
      (principal.organisationId === null || principal.organisationId === org) &&
      LEVELS.includes(entry.level)
    );
  });
  const seen = new Set<string>();
  const unique = own.filter((entry) => !seen.has(entry.principal) && Boolean(seen.add(entry.principal)));
  return make(who, [capability, ...unique.map(({ principal, level }) => ({ principal, level }))]);
}

/**
 * Whom the consent of an entry covers that creation wrote by itself (12.3): the capability's
 * circle of this moment, and with reach `person:` its owner alone. Without an answer from the
 * platform it is the owner as well, which is narrower and can be widened by asking.
 */
export function circleForCreate(caller: Caller, ownership: Ownership): string[] {
  const circle: string[] = [];
  if (ownership.ownerUserId !== null) circle.push(P.user(ownership.ownerUserId));
  if (ownership.managedBy !== null && caller.callerKind !== "run") circle.push(ownership.managedBy);
  if (caller.callerKind === "run") {
    const reach = caller.reach === null ? null : parsePrincipal(caller.reach);
    if (reach?.kind === "team") circle.push(reach.principal);
    if (caller.reach === "org") {
      for (const entry of ownership.basis?.circle?.entries ?? []) {
        if (parsePrincipal(entry.principal) !== null) circle.push(entry.principal);
      }
      // `companyShare` is no member of the circle: it can follow from a setting alone. While the
      // thing holds its `org:` entry the whole company may use it anyway.
    }
  }
  return sortedCircle(circle);
}

/** Is anybody but the owner behind this principal, a person that is? For `firstSharedAt` (6.3). */
export function namesPeople(principal: string): boolean {
  const kind = parsePrincipal(principal)?.kind;
  return kind !== undefined && !["cap", "svc", "key", "runs", "thing"].includes(kind);
}

export function hasPeople(entries: ReadonlyArray<Pick<EntryInput, "principal">>): boolean {
  return entries.some((entry) => namesPeople(entry.principal));
}

/**
 * The rule: which level a caller has on a thing (SPEC-access-core sections 5, 9.1, 9.7, 10.6).
 *
 * It reads `accessKeys` of the thing and of its parent, the same field every filter reads
 * (`filters.ts`, `search-keys.ts`). That is why a list, a search, a count and a single view
 * cannot disagree. Nothing here answers "yes" on missing data: an empty list, an unknown
 * string, another organisation, a trashed or locked thing give nothing, and a contained thing
 * without its parent throws.
 *
 * Organisation admins and product admins get nothing through their role. There is no branch
 * for them; where they see something, an entry says so.
 */
import { countingPrincipals, parsePrincipal } from "./principals";
import {
  AccessRefusedError,
  AccessUsageError,
  type AccessEntry,
  type AccessThing,
  type Caller,
  type CallerKind,
  type JudgedThing,
  type Level,
  type MinLevel,
  type ParsedPrincipal,
  type PrincipalKind,
  type StoredLevel,
} from "./types";

/* ------------------------------------------------------------------------ key strings */

const STORED: readonly string[] = ["see", "use", "change"];

/** Who can stand behind `=own`: the owner, or the group that manages a place (6.4). */
export const OWNING_KINDS: readonly PrincipalKind[] = ["user", "platform_group", "lab_group"];

/** `team:<id>` and `use` become `team:<id>=use` (10.6). Throws on what must never be stored. */
export function encodeEntry(principal: string, level: StoredLevel | "own"): string {
  const parsed = parsePrincipal(principal);
  // `public` is never in `accessKeys`: a signed-in caller must not match it (5.5).
  if (parsed === null || parsed.kind === "public") {
    throw new AccessUsageError("PRINCIPAL_INVALID", "This principal cannot stand in accessKeys.");
  }
  if (level === "own" ? !OWNING_KINDS.includes(parsed.kind) : !STORED.includes(level)) {
    throw new AccessUsageError("LEVEL_INVALID", "This principal cannot have this level.");
  }
  return `${principal}=${level}`;
}

/** The reverse, or `null` when the string is not one `encodeEntry` makes. */
export function decodeEntry(key: string): { principal: string; level: StoredLevel | "own" } | null {
  const entry = decodeParsed(key);
  return entry === null ? null : { principal: entry.parsed.principal, level: entry.level };
}

/** The same with the principal taken apart, for lists of thousands: parsing is most of the work. */
export function decodeParsed(key: string): { parsed: ParsedPrincipal; level: StoredLevel | "own" } | null {
  if (typeof key !== "string") return null;
  const at = key.lastIndexOf("=");
  if (at < 0) return null;
  const level = key.slice(at + 1);
  const parsed = parsePrincipal(key.slice(0, at));
  if (parsed === null || parsed.kind === "public") return null;
  if (level === "own") return OWNING_KINDS.includes(parsed.kind) ? { parsed, level } : null;
  return STORED.includes(level) ? { parsed, level: level as StoredLevel } : null;
}

/**
 * The derived field `accessKeys` (6.4): own entries only, never what is inherited. `held` = the
 * thing or what contains it is at rest (24m.6): then nobody's entry counts, and every filter that
 * reads this field finds the owner and the managers of the place alone.
 */
export function accessKeysOf(input: {
  ownerUserId: string | null;
  managedBy: string | null;
  entries: readonly AccessEntry[];
  held?: boolean;
}): string[] {
  const keys = new Set<string>();
  for (const entry of input.held === true ? [] : input.entries) {
    if (entry.principal !== "public") keys.add(encodeEntry(entry.principal, entry.level));
  }
  // An old row may hold an empty string for "nobody" (6.3). It names no owner.
  if (input.ownerUserId) keys.add(encodeEntry(`user:${input.ownerUserId}`, "own"));
  if (input.managedBy) {
    if (parsePrincipal(input.managedBy)?.kind === "user") {
      throw new AccessUsageError("PRINCIPAL_INVALID", "A place is managed by a group, not by a person.");
    }
    keys.add(encodeEntry(input.managedBy, "own"));
  }
  return [...keys].sort();
}

/**
 * Is the thing at rest (24m.6), by itself or because its container is? `accessKeys` say so already.
 * The rule asks all the same: a copy of a row can be older than the hold.
 */
export function atRest(thing: Pick<AccessThing, "held">, parent?: Pick<AccessThing, "held"> | null): boolean {
  return thing.held === true || parent?.held === true;
}

/** The keys that count: all of them, or at rest those of the owner and the managers of the place. */
export function countingKeys(keys: readonly string[], resting: boolean): readonly string[] {
  return resting ? keys.filter((key) => key.endsWith("=own")) : keys;
}

/** The thing as it is after its release, for the checks of who will get in then. */
export function asReleased(thing: AccessThing, entries: readonly AccessEntry[]): AccessThing {
  const { held: _held, ...rest } = thing;
  // The clearing list of the migration (19.1): an owner who is no person. It has no keys and gets none.
  if (thing.ownerUserId && parsePrincipal(`user:${thing.ownerUserId}`) === null) return { ...rest, accessKeys: [] };
  return { ...rest, accessKeys: accessKeysOf({ ownerUserId: thing.ownerUserId, managedBy: thing.managedBy, entries }) };
}

/* --------------------------------------------------------------------------- the rule */

const RANK: Readonly<Record<Level, number>> = { see: 1, use: 2, change: 3, owner: 4 };
const NEEDED: Readonly<Record<MinLevel, number>> = { see: 1, use: 2, change: 3, own: 4 };

/** The rank a minimum asks for. An unknown word throws: it must not read as "no minimum". */
function neededRank(min: MinLevel): number {
  if (!Object.prototype.hasOwnProperty.call(NEEDED, min)) {
    throw new AccessUsageError("LEVEL_INVALID", `"${String(min)}" is no minimum level.`);
  }
  return NEEDED[min];
}

function higher(a: Level | null, b: Level | null): Level | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/** What `=own` means for this kind of caller: only a human is ever an owner (5.2). */
export function levelOfOwn(callerKind: CallerKind): Level | null {
  if (callerKind === "human") return "owner";
  return callerKind === "via" || callerKind === "run" ? "change" : null;
}

/** What of a caller says how he holds an own thing. */
type Holder = Pick<Caller, "callerKind"> & Partial<Pick<Caller, "reach" | "personUserId">>;

/**
 * What `=own` of one principal he carries gives this caller; `null` = nothing. The one place that
 * decides it, for the rule, the filters, the dialog and the search store.
 *
 * A run holds a group of the product in one of two ways. With the reach of a person (or as an old
 * private agent) the product put that person into it, and the run has it from him. Every other run
 * has it only because the registry names it in `groupsWithoutPerson`: nobody stands behind it, so it
 * owns nothing (24z.22 r). Entries of the group count for both. A run that does not say whom it acts
 * for is of the second kind.
 */
export function levelThroughOwn(caller: Holder, kind: PrincipalKind): Level | null {
  if (!OWNING_KINDS.includes(kind)) return null;
  const forPerson = typeof caller.personUserId === "string" || caller.reach === "agt:private";
  if (caller.callerKind === "run" && kind === "lab_group" && !forPerson) return null;
  return levelOfOwn(caller.callerKind);
}

type Carried = ReadonlyMap<string, PrincipalKind>;

/** Principal to kind, remembered per caller list by `countingPrincipals`' own array. */
const carriedByList = new WeakMap<object, Carried>();

function carriedBy(caller: Caller): Carried {
  const counting = countingPrincipals(caller);
  let carried = carriedByList.get(counting);
  if (carried === undefined) {
    carried = new Map(counting.map((principal) => [principal.principal, principal.kind]));
    carriedByList.set(counting, carried);
  }
  return carried;
}

function rawLevel(keys: readonly string[], caller: Caller, carried: Carried): Level | null {
  let best: Level | null = null;
  for (const key of keys) {
    const at = key.lastIndexOf("=");
    if (at < 0) continue;
    const kind = carried.get(key.slice(0, at));
    if (kind === undefined) continue;
    const level = key.slice(at + 1);
    if (level === "own") {
      best = higher(best, levelThroughOwn(caller, kind));
    } else if (STORED.includes(level)) {
      best = higher(best, level as StoredLevel);
    }
    if (best === "owner") break;
  }
  return best;
}

/** The level of ONE caller on one thing after the other. See `levelJudge`. */
export type LevelJudge = (thing: AccessThing, parent?: AccessThing | null) => Level | null;

/**
 * Judges for one caller and remembers what it found, so that a source several things share is
 * judged once and not once per way to it (their number doubles with every step). Made for ONE
 * evaluation and thrown away with it: it belongs to one caller, and a list that changes afterwards
 * is not seen. Never keep one, and never hand one from one caller to another.
 */
export function levelJudge(orgId: string, caller: Caller): LevelJudge {
  const found = new Map<AccessThing, { parent: AccessThing | null | undefined; level: Level | null }>();
  const judge: LevelJudge = (thing, parent) => {
    const before = found.get(thing);
    if (before !== undefined && before.parent === parent) return before.level;
    const level = evaluate(thing, orgId, caller, parent, "nothing", judge);
    found.set(thing, { parent, level });
    return level;
  };
  return judge;
}

/** Is this level at least the minimum? */
export function reaches(level: Level | null, min: MinLevel): boolean {
  const needed = neededRank(min);
  return level !== null && RANK[level] >= needed;
}

/**
 * Steps 1 to 7 of 5.2. `ignore` looks below the trash marks for the functions of 9.7: `trash`
 * below the thing's own mark, `trash-and-parent-trash` below the parent's as well. A lock and
 * another organisation are never ignored.
 */
function evaluate(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent: AccessThing | null | undefined,
  ignore: "nothing" | "trash" | "trash-and-parent-trash",
  judge: LevelJudge = levelJudge(orgId, caller),
): Level | null {
  const { sources } = thing;
  if (sources === null) {
    throw new AccessUsageError(
      "SOURCES_NOT_LOADED",
      `The ${thing.type} is made from other things. Load it through the package, or ask levelOfDerived.`,
    );
  }
  const level = evaluateOwn(thing, orgId, caller, parent, ignore);
  if (sources === undefined || level === null) return level;
  // The sources are judged as they stand, also for a thing in the trash (5.4, 24h.3).
  const cap = lowestOf(sources, judge);
  return cap === null || cap === "see" ? cap : level;
}

/** The same without the sources: what the lists of the thing and its parent give. */
function evaluateOwn(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent: AccessThing | null | undefined,
  ignore: "nothing" | "trash" | "trash-and-parent-trash",
): Level | null {
  if (thing.organisationId !== orgId || caller.organisationId !== orgId) return null;
  const carried = carriedBy(caller);
  if (carried.size === 0) return null;
  if (thing.lockedAt !== null) return null;
  if (ignore === "nothing" && thing.deletedAt !== null) return null;

  let above: AccessThing | null = null;
  if (thing.parentId !== null) {
    // `null` throws as well: "there is no parent" cannot be true of a thing that names one.
    if (parent === undefined || parent === null) {
      throw new AccessUsageError(
        "PARENT_NOT_LOADED",
        `The ${thing.type} is contained in another thing. Load its parent before asking for a level.`,
      );
    }
    if (parent.id !== thing.parentId || parent.organisationId !== orgId) return null;
    if (parent.lockedAt !== null) return null;
    if (ignore !== "trash-and-parent-trash" && parent.deletedAt !== null) return null;
    if (thing.inherits) above = parent;
  }
  const resting = atRest(thing, parent);
  const own = rawLevel(countingKeys(thing.accessKeys, resting), caller, carried);
  return above === null ? own : higher(own, rawLevel(countingKeys(above.accessKeys, resting), caller, carried));
}

/**
 * The level of this caller on this thing, or `null` (5.2). The highest one wins. A thing that
 * brings its sources along is capped by them (5.4).
 */
export function levelOf(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): Level | null {
  return levelJudge(orgId, caller)(thing, parent);
}

/** `can(…, "own")` is "is the owner". */
export function can(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  min: MinLevel,
  parent?: AccessThing | null,
): boolean {
  // The word first: an unknown minimum throws, whatever the thing says.
  neededRank(min);
  return reaches(levelOf(thing, orgId, caller, parent), min);
}

/**
 * The lowest level over all sources of a derived thing (5.4). One source that is gone or not
 * visible makes it `null`, and so does an empty list: "no sources" is no permission.
 *
 * It is the cap and not yet the level on the derived thing: that is `levelOfDerived`.
 */
export function levelOnAll(
  sources: ReadonlyArray<JudgedThing | null>,
  orgId: string,
  caller: Caller,
): Level | null {
  return lowestOf(sources, levelJudge(orgId, caller));
}

function lowestOf(sources: ReadonlyArray<JudgedThing | null>, judge: LevelJudge): Level | null {
  let lowest: Level | null = null;
  for (const source of sources) {
    const level = source === null ? null : judge(source.thing, source.parent);
    if (level === null) return null;
    if (lowest === null || RANK[level] < RANK[lowest]) lowest = level;
  }
  return lowest;
}

/**
 * The level on a thing made from several sources (5.4, 24h.3). The sources cap what a person gets
 * out of it: no level on one of them is none here, only `see` on one is at most `see` here. With
 * `use` or more on every source it is the person's own level, `change` and owner included: to
 * correct or share the thing gives nobody a source, because every reader is capped by his own
 * levels on them.
 *
 * `null` in the list is a source that does not exist any more. One that the derived thing records
 * as purged is left out by the product, where its section of the contract says so.
 *
 * For a row the product loaded itself. What the package loads of a type that declares `sources`
 * brings them along, and `levelOf` says the same.
 */
export function levelOfDerived(
  derived: JudgedThing,
  sources: ReadonlyArray<JudgedThing | null>,
  orgId: string,
  caller: Caller,
): Level | null {
  return levelOf({ ...derived.thing, sources }, orgId, caller, derived.parent);
}

/** `can` for a thing made from several sources. */
export function canDerived(
  derived: JudgedThing,
  sources: ReadonlyArray<JudgedThing | null>,
  orgId: string,
  caller: Caller,
  min: MinLevel,
): boolean {
  neededRank(min);
  return reaches(levelOfDerived(derived, sources, orgId, caller), min);
}

/**
 * What a filter asks of EVERY source when it asks for `min` on the derived thing. Enough only when
 * no source is made from others itself, and with the `parent` option for a contained source; the
 * lists of `ids.ts` hold for every shape.
 */
export function sourceMinimum(min: MinLevel): "see" | "use" {
  return neededRank(min) === NEEDED.see ? "see" : "use";
}

/* ---------------------------------------------------------------------- trash, public */

/** `change` is enough to put a thing into the trash (14). */
export function canTrash(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): boolean {
  return can(thing, orgId, caller, "change", parent);
}

/** Did the owner trash it, in the screen (`purgeAfter`) or through a chat (`deletedBy`)? */
function trashedByOwner(thing: AccessThing): boolean {
  if (thing.purgeAfter !== null) return true;
  return thing.ownerUserId !== null && thing.deletedBy === thing.ownerUserId;
}

/** What the owner put away only the owner brings back; everything else needs `change` (9.7). */
export function canRestore(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): boolean {
  if (thing.deletedAt === null) return false;
  const level = evaluate(thing, orgId, caller, parent, "trash");
  if (level === null) return false;
  return trashedByOwner(thing) ? level === "owner" : RANK[level] >= RANK.change;
}

/** Only the owner, at the screen, and only out of the trash (9.7). */
export function canPurge(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): boolean {
  if (thing.deletedAt === null || caller.humanPresent !== true) return false;
  return evaluate(thing, orgId, caller, parent, "trash") === "owner";
}

/**
 * Does the trash view of this person show the thing: what is mine, and what I trashed and may
 * still change. The same truth as `whereAccess(…, { trash: "only" })`, so a trashed parent does
 * not hide it here.
 */
export function inTrashView(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): boolean {
  if (caller.callerKind !== "human" || thing.deletedAt === null) return false;
  const level = evaluate(thing, orgId, caller, parent, "trash-and-parent-trash");
  if (level === "owner") return true;
  return (
    level === "change" && caller.personUserId !== null && thing.deletedBy === caller.personUserId
  );
}

/**
 * May anybody on the internet see (or use) the thing (5.5)? For the one public route that loads
 * exactly one thing by its address. Never inherited, and never counted anywhere else.
 *
 * A thing made from sources never is: nobody on the internet has a level on them (24h.3). Neither
 * is one at rest, whatever stands on its list (24m.6).
 */
export function isPublic(
  thing: AccessThing,
  entries: readonly AccessEntry[],
  min: "see" | "use",
  parent?: AccessThing | null,
): boolean {
  const accepted: readonly string[] = min === "see" ? ["see", "use"] : min === "use" ? ["use"] : [];
  if (thing.sources !== undefined || atRest(thing, parent)) return false;
  if (thing.deletedAt !== null || thing.lockedAt !== null) return false;
  if (thing.parentId !== null) {
    if (parent === undefined || parent === null) {
      throw new AccessUsageError("PARENT_NOT_LOADED", "Load the parent before asking for public.");
    }
    if (parent.id !== thing.parentId || parent.organisationId !== thing.organisationId) return false;
    if (parent.deletedAt !== null || parent.lockedAt !== null) return false;
  }
  return entries.some((entry) => entry.principal === "public" && accepted.includes(entry.level));
}

/** The guard of every action of 3.3. Throws `403 HUMAN_ONLY` for everybody but a present human. */
export function requireHuman(caller: Pick<Caller, "humanPresent">): void {
  if (caller.humanPresent !== true) throw new AccessRefusedError("HUMAN_ONLY");
}

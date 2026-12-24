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
  type Level,
  type MinLevel,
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
  if (typeof key !== "string") return null;
  const at = key.lastIndexOf("=");
  if (at < 0) return null;
  const principal = key.slice(0, at);
  const level = key.slice(at + 1);
  const parsed = parsePrincipal(principal);
  if (parsed === null || parsed.kind === "public") return null;
  if (level === "own") return OWNING_KINDS.includes(parsed.kind) ? { principal, level } : null;
  return STORED.includes(level) ? { principal, level: level as StoredLevel } : null;
}

/** The derived field `accessKeys` (6.4): own entries only, never what is inherited. */
export function accessKeysOf(input: {
  ownerUserId: string | null;
  managedBy: string | null;
  entries: readonly AccessEntry[];
}): string[] {
  const keys = new Set<string>();
  for (const entry of input.entries) {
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

function rawLevel(thing: AccessThing, callerKind: CallerKind, carried: Carried): Level | null {
  let best: Level | null = null;
  for (const key of thing.accessKeys) {
    const at = key.lastIndexOf("=");
    if (at < 0) continue;
    const kind = carried.get(key.slice(0, at));
    if (kind === undefined) continue;
    const level = key.slice(at + 1);
    if (level === "own") {
      if (OWNING_KINDS.includes(kind)) best = higher(best, levelOfOwn(callerKind));
    } else if (STORED.includes(level)) {
      best = higher(best, level as StoredLevel);
    }
    if (best === "owner") break;
  }
  return best;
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
  const own = rawLevel(thing, caller.callerKind, carried);
  return above === null ? own : higher(own, rawLevel(above, caller.callerKind, carried));
}

/** The level of this caller on this thing, or `null` (5.2). The highest one wins. */
export function levelOf(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  parent?: AccessThing | null,
): Level | null {
  return evaluate(thing, orgId, caller, parent, "nothing");
}

/** `can(…, "own")` is "is the owner". */
export function can(
  thing: AccessThing,
  orgId: string,
  caller: Caller,
  min: MinLevel,
  parent?: AccessThing | null,
): boolean {
  const needed = neededRank(min);
  const level = levelOf(thing, orgId, caller, parent);
  return level !== null && RANK[level] >= needed;
}

/**
 * The lowest level over all sources of a derived thing (5.4). One source that is gone or not
 * visible makes it `null`, and so does an empty list: "no sources" is no permission.
 */
export function levelOnAll(
  sources: ReadonlyArray<{ thing: AccessThing; parent?: AccessThing | null } | null>,
  orgId: string,
  caller: Caller,
): Level | null {
  let lowest: Level | null = null;
  for (const source of sources) {
    const level = source === null ? null : levelOf(source.thing, orgId, caller, source.parent);
    if (level === null) return null;
    if (lowest === null || RANK[level] < RANK[lowest]) lowest = level;
  }
  return lowest;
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
 */
export function isPublic(
  thing: AccessThing,
  entries: readonly AccessEntry[],
  min: "see" | "use",
  parent?: AccessThing | null,
): boolean {
  const accepted: readonly string[] = min === "see" ? ["see", "use"] : min === "use" ? ["use"] : [];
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

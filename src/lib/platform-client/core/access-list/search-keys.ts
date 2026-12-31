/**
 * The rule for a search store that is not the database (SPEC-access-core 9.6): which keys a
 * stored piece carries, and which keys an asker brings.
 *
 * Only `see` is answered here. `use` and `change` are always checked after loading, with
 * `levelOf`. "No key" never means "no filter": every list these functions return has at least
 * one entry, and a store query without a key list must throw.
 */
import { OWNING_KINDS, atRest, countingKeys, decodeEntry, levelThroughOwn } from "./levels";
import { countingPrincipals, parsePrincipal } from "./principals";
import { AccessUsageError, type AccessThing, type Caller } from "./types";

/** On a stored piece: nobody. No asker ever brings it. */
export const ACCESS_NONE = "none";
/** On a stored piece: this group puts no condition. Every asker with principals brings it. */
export const ACCESS_ANY = "any";
/** What an asker without principals brings. Stands on no stored piece. */
const NO_ASKER = "none-asker";

/** Everybody with at least `see`, without the levels: own plus inherited, owners included. */
export function seeKeys(thing: AccessThing, parent?: AccessThing | null): string[] {
  if (thing.deletedAt !== null || thing.lockedAt !== null) return [ACCESS_NONE];
  let above: readonly string[] = [];
  if (thing.parentId !== null) {
    if (parent === undefined || parent === null) {
      throw new AccessUsageError("PARENT_NOT_LOADED", "Load the parent before writing search keys.");
    }
    if (parent.id !== thing.parentId || parent.organisationId !== thing.organisationId) {
      return [ACCESS_NONE];
    }
    if (parent.deletedAt !== null || parent.lockedAt !== null) return [ACCESS_NONE];
    if (thing.inherits) above = parent.accessKeys;
  }
  const principals = new Set<string>();
  for (const key of countingKeys([...thing.accessKeys, ...above], atRest(thing, parent))) {
    const principal = decodeEntry(key)?.principal;
    if (principal === undefined) continue;
    const organisationId = parsePrincipal(principal)?.organisationId ?? null;
    // Names another organisation: nobody, exactly as in the rule (2.1).
    if (organisationId !== null && organisationId !== thing.organisationId) continue;
    principals.add(principal);
  }
  return principals.size === 0 ? [ACCESS_NONE] : [...principals].sort();
}

/**
 * For a piece made from several sources (5.4): the asker must match EVERY group, so one group
 * per source. That is all `see` needs; `use` and more is `levelOfDerived` after loading. More distinct sources than groups cannot be expressed: then nobody finds it.
 */
export function seeKeyGroups(sources: ReadonlyArray<string[]>, groups: number): string[][] {
  if (!Number.isInteger(groups) || groups < 1) {
    throw new AccessUsageError("FILTER_INVALID", "The store needs at least one group of keys.");
  }
  const distinct = new Map<string, string[]>();
  for (const source of sources) {
    // Only principals count: an `any` inside a source would open it to everybody.
    const keys = [...new Set(source)].filter((key) => {
      const kind = parsePrincipal(key)?.kind;
      return kind !== undefined && kind !== "public";
    });
    const list = keys.length === 0 ? [ACCESS_NONE] : keys.sort();
    distinct.set(list.join(" "), list);
  }
  if (distinct.size === 0 || distinct.size > groups) {
    return Array.from({ length: groups }, () => [ACCESS_NONE]);
  }
  const lists = [...distinct.values()];
  return Array.from({ length: groups }, (_, index) => lists[index] ?? [ACCESS_ANY]);
}

/**
 * What an asker brings. Without principals it is a word that matches nothing, not even `any`.
 *
 * A stored piece does not say whether a group owns it or has an entry. So a machine leaves out a group
 * through which it owns nothing (24z.22 r). The price: it does not find here what an entry of that
 * group lets it see. That is closed and never open, and a list from the database has it.
 */
export function askerKeys(caller: Caller): string[] {
  const principals = countingPrincipals(caller)
    .filter(({ kind }) => !OWNING_KINDS.includes(kind) || levelThroughOwn(caller, kind) !== null)
    .map((principal) => principal.principal);
  return principals.length === 0 ? [NO_ASKER] : [...principals, ACCESS_ANY];
}

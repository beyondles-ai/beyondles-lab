/**
 * Which brain a thing is written into (SPEC-access-core 24y.1). The one place that decides it: no
 * product has a rule of its own.
 *
 * The law above the rule: The Brain never gets a thing for a circle that cannot see the thing. So
 * only what stands on the list opens the brain of the company or of a team. The owner and the place
 * are no entries: the managers of a place see the thing, the team or the company behind them does not.
 *
 * Pure functions. When the answer changes, the product forgets first and then writes.
 */
import { atRest, decodeParsed } from "./levels";
import { parsePrincipal } from "./principals";
import { AccessUsageError, type AccessThing, type EntryInput } from "./types";

export type BrainOfList =
  | { kind: "company" }
  | { kind: "team"; teamId: string }
  | { kind: "owner"; userId: string }
  /** Nothing is written, and what lies there is forgotten. */
  | { kind: "none" };

/**
 * The company when it stands on the list, at any level. Else the one team on the list, whatever else
 * stands there. Else, with two teams or none, the person who owns the thing. Else nothing.
 *
 * For a list that is in force: an entry that waits for a consent does not belong into it. An entry of
 * another organisation, and one nobody can read, decides nothing. Neither does `managedBy`: it is asked
 * for so that nobody puts the place among the entries.
 */
export function brainOfList(list: {
  organisationId: string;
  ownerUserId: string | null;
  managedBy: string | null;
  entries: readonly EntryInput[];
}): BrainOfList {
  const teams = new Set<string>();
  for (const { principal, level } of list.entries) {
    const entry = decodeParsed(`${principal}=${level}`);
    if (entry === null || entry.level === "own") continue;
    const { kind, organisationId, id } = entry.parsed;
    if (kind === "org" && organisationId === list.organisationId) return { kind: "company" };
    if (kind === "team" && id !== null) teams.add(id);
  }
  const [teamId] = teams;
  if (teams.size === 1 && teamId !== undefined) return { kind: "team", teamId };
  // An old row may hold a word or a key id where a person belongs (6.3). It has no brain.
  const owner = parsePrincipal(`user:${list.ownerUserId}`);
  return owner?.id ? { kind: "owner", userId: owner.id } : { kind: "none" };
}

/**
 * The same for a loaded row, with the list of its container while it inherits. In the trash, locked
 * or at rest, by itself or because its container is, it belongs into no brain.
 *
 * Throws for a contained thing without its container: the answer would be wrong without a sign. Throws
 * for a thing made from others as well, because its own list alone says too much. Ask for the thing
 * without its `sources` and for each source, and write only when all name the same brain.
 */
export function brainOfThing(thing: AccessThing, parent?: AccessThing | null): BrainOfList {
  if (thing.sources !== undefined) {
    throw new AccessUsageError(
      "OPERATION_NOT_ALLOWED",
      `The ${thing.type} is made from other things. Ask for the brain of each of them.`,
    );
  }
  const container = thing.parentId === null ? null : (parent ?? null);
  if (thing.parentId !== null) {
    if (container === null) {
      throw new AccessUsageError(
        "PARENT_NOT_LOADED",
        `The ${thing.type} is contained in another thing. Load its parent before asking for a brain.`,
      );
    }
    if (container.id !== thing.parentId || container.organisationId !== thing.organisationId) return { kind: "none" };
  }
  const gone = [thing, container].some((one) => one !== null && (one.deletedAt !== null || one.lockedAt !== null));
  if (gone || atRest(thing, container)) return { kind: "none" };

  const above = thing.inherits ? container : null;
  // `accessKeys` also hold the owner and the place, with the level `own`. They are no entries.
  const entries = [...thing.accessKeys, ...(above?.accessKeys ?? [])].flatMap((key): EntryInput[] => {
    const entry = decodeParsed(key);
    return entry === null || entry.level === "own" ? [] : [{ principal: entry.parsed.principal, level: entry.level }];
  });
  const namesNobody = thing.ownerUserId === null && thing.managedBy === null;
  const { ownerUserId, managedBy } = namesNobody && above !== null ? above : thing;
  return brainOfList({ organisationId: thing.organisationId, ownerUserId, managedBy, entries });
}

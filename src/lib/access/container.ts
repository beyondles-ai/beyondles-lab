import {
  decodeEntry,
  parsePrincipal,
  type AccessThing,
  type PrincipalKind,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

/**
 * The two container fields from before the access lists (Dev #453), read out of
 * a list. Answers keep them until the last step of the move, so that programs
 * go on reading what they know:
 *
 *   PRIVATE       nobody but the owner or the managers of the place
 *   COLLECTION    exactly one team, nobody else (`collectionId` = the team)
 *   ORGANISATION  everybody in the organisation
 *   CUSTOM        anything the three cannot say, also "everybody with the link"
 *
 * Pure. Never the other way round: nothing is decided by these two values.
 */
export interface Container {
  visibility: "PRIVATE" | "COLLECTION" | "ORGANISATION" | "CUSTOM";
  collectionId: string | null;
}

/** Entries of machines name nobody who looks at anything. */
const MACHINES: readonly PrincipalKind[] = [
  "cap",
  "svc",
  "key",
  "runs",
  "thing",
];

export function containerOf(principals: readonly string[]): Container {
  const people = principals
    .map(parsePrincipal)
    .filter(
      (parsed): parsed is NonNullable<typeof parsed> =>
        parsed !== null && !MACHINES.includes(parsed.kind),
    );
  if (people.some((one) => one.kind === "public"))
    return { visibility: "CUSTOM", collectionId: null };
  if (people.some((one) => one.kind === "org"))
    return { visibility: "ORGANISATION", collectionId: null };
  if (people.length === 0) return { visibility: "PRIVATE", collectionId: null };
  const [only] = people;
  if (people.length === 1 && only.kind === "team" && only.id !== null) {
    return { visibility: "COLLECTION", collectionId: only.id };
  }
  return { visibility: "CUSTOM", collectionId: null };
}

/** The same for a loaded thing. Owners are no entries. `isPublic` stands on the list, not in the derived keys. */
export function containerOfThing(
  thing: Pick<AccessThing, "accessKeys">,
  isPublic: boolean,
): Container {
  const principals = thing.accessKeys.flatMap((key) => {
    const entry = decodeEntry(key);
    return entry === null || entry.level === "own" ? [] : [entry.principal];
  });
  return containerOf(isPublic ? [...principals, "public"] : principals);
}

/**
 * A program may send the two values back as it was given them. Everything else
 * would be a change of who sees the thing, and that is no field any more.
 */
export function assertSameContainer(
  sent: { visibility?: string; collectionId?: string | null },
  current: Container,
): void {
  const same =
    (sent.visibility === undefined ||
      sent.visibility.toUpperCase() === current.visibility) &&
    (sent.collectionId === undefined ||
      sent.collectionId === current.collectionId);
  if (same) return;
  throw new ServiceError(
    "invalid_request",
    "Who sees this is not changed with visibility or collectionId any more.",
    undefined,
    "Leave both out. A person changes who sees it in the share dialog of this Lab.",
  );
}

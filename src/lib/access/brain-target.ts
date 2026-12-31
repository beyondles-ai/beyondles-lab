import type { MemoryObject } from "@/lib/brain-client";
import {
  AccessUsageError,
  brainOfThing,
  type AccessThing,
  type BrainOfList,
  type JudgedThing,
} from "@/lib/platform-client/core/access-list";

/**
 * The brain a thing is written into, in the words of the brain client (Dev #453,
 * contract 24y.1). The rule itself is `brainOfThing` of the shared package; this
 * file adds the things that are made from others, and nothing else. No database,
 * no network.
 *
 * The law: The Brain never gets a thing for a circle that cannot see the thing.
 * `null` = nothing is written, and what lies there is forgotten.
 */

const NONE: BrainOfList = { kind: "none" };

const nameOf = (brain: BrainOfList, organisationId: string): string =>
  brain.kind === "company"
    ? `company:${organisationId}`
    : brain.kind === "team"
      ? `team:${brain.teamId}`
      : brain.kind === "owner"
        ? `owner:${brain.userId}`
        : "none";

/** Judged once each, however many ways lead to a source. A circle of things names no brain. */
type Judged = Map<AccessThing, BrainOfList>;

function brainOfOne(
  { thing, parent }: JudgedThing,
  judged: Judged,
): BrainOfList {
  const before = judged.get(thing);
  if (before !== undefined) return before;
  judged.set(thing, NONE);
  const { sources, ...itself } = thing;
  if (sources === null)
    throw new AccessUsageError(
      "SOURCES_NOT_LOADED",
      `The ${thing.type} is made from other things. Load it through the package before asking for a brain.`,
    );
  // Its own list counts too: a private report over two things of the company stays private.
  const own = brainOfThing(itself, parent);
  const brain =
    sources === undefined
      ? own
      : oneBrain(sources, judged, { brain: own, of: thing.organisationId });
  judged.set(thing, brain);
  return brain;
}

function oneBrain(
  things: ReadonlyArray<JudgedThing | null>,
  judged: Judged,
  first?: { brain: BrainOfList; of: string },
): BrainOfList {
  if (things.length === 0) return NONE;
  let common = first;
  for (const one of things) {
    if (one === null) return NONE;
    const brain = brainOfOne(one, judged);
    const of = one.thing.organisationId;
    common ??= { brain, of };
    if (of !== common.of || nameOf(brain, of) !== nameOf(common.brain, of))
      return NONE;
  }
  return common?.brain ?? NONE;
}

function asObject(brain: BrainOfList): MemoryObject | null {
  switch (brain.kind) {
    case "company":
      return { visibility: "organisation" };
    case "team":
      return { visibility: "collection", collectionId: brain.teamId };
    case "owner":
      return { visibility: "private", ownerUserId: brain.userId };
    case "none":
      return null;
  }
}

/**
 * For a thing as the package loaded it, with the thing it lies in. One that
 * brings `sources` along is judged by its OWN list and by every source, also the
 * sources of a source: all must name one brain. Throws when the parent of a
 * contained thing, or the sources, were not loaded.
 */
export function brainTargetOf(
  thing: AccessThing,
  parent?: AccessThing | null,
): MemoryObject | null {
  return asObject(brainOfOne({ thing, parent }, new Map()));
}

/**
 * For something that has no list of its own and is made from things (`madeFrom`).
 * Nothing at all, or one source that is gone (`null`): no brain.
 */
export function brainTargetOfAll(
  sources: ReadonlyArray<JudgedThing | null>,
): MemoryObject | null {
  return asObject(oneBrain(sources, new Map()));
}

import type { Followers } from "@/lib/access/brain-marks";
import { accessRegistry } from "@/lib/access/registry";
import {
  loadThing,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";

/**
 * Something a Lab made from things and wrote into The Brain has to go when ONE
 * of them is narrowed (Dev #453). Only the follower of that source can say so,
 * in `alsoMark`, and no text shows whether it names the right thing. So this asks
 * the followers about one made thing on real rows. A Lab with such a thing calls
 * it in a test under `tests/db`; `tests/unit/access-wiring.test.ts` is red without it.
 *
 * `ref`: a made thing with a source of every type it can have. Each source is
 * judged by its own follower: that a part of it names the made thing counts for
 * the part only. Each problem names types, never an id. A frame file, the same in
 * every Lab.
 */
export async function madeFromGaps(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
): Promise<string[]> {
  const { type, id, organisationId } = ref;
  const sourcesOf = Object.hasOwn(accessRegistry.types, type)
    ? accessRegistry.types[type as keyof typeof accessRegistry.types].sources
    : undefined;
  const named =
    sourcesOf === undefined
      ? await followers[type]?.madeFrom?.(sql, ref)
      : (await sourcesOf(sql, [id])).get(id);

  const living: ThingRef[] = [];
  for (const one of named ?? []) {
    if (one === null) continue;
    const source = { type: one.type, id: one.id, organisationId };
    if ((await loadThing(sql, accessRegistry, source)) !== null)
      living.push(source);
  }
  if (living.length === 0)
    return [
      `this ${type} has no source that is there, so it proves nothing: take one with a source of every type it can have`,
    ];

  const problems = new Set<string>();
  for (const source of living) {
    if (!Object.hasOwn(followers, source.type)) {
      problems.add(
        `${source.type} has no follower, so a change of it never reaches the ${type} made from it`,
      );
      continue;
    }
    // The follower of this source itself. Not what lies inside it or what it names: another source of
    // the same type may hold none of that, and then nothing would mark the made thing.
    const own = (await followers[source.type]?.alsoMark?.(sql, source)) ?? [];
    if (!own.some((one) => one.type === type && one.id === id))
      problems.add(
        `${source.type} does not name ${type} in alsoMark itself: it would stay in The Brain when this source is narrowed`,
      );
  }
  return [...problems];
}

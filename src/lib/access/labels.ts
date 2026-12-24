import "server-only";

import { badgeOf, type BadgeState } from "@/components/share/access/badge";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import {
  levelOf,
  thingFromRow,
  type Caller,
} from "@/lib/platform-client/core/access-list";

/**
 * How far each note of a page reaches, for `AccessBadge` in the list, by note
 * id. Lab-owned: a Lab writes one function per type it lists.
 *
 * Only the word goes to the browser, never who is on the list. A note the
 * caller does not see is missing in the answer, never marked.
 */
export async function noteBadges(
  caller: Caller,
  noteIds: readonly string[],
): Promise<ReadonlyMap<string, BadgeState>> {
  if (noteIds.length === 0) return new Map();
  const ids = [...new Set(noteIds)];
  const [rows, open] = await Promise.all([
    // `body` can be long and says nothing about access.
    db.note.findMany({
      where: { id: { in: ids }, organisationId: caller.organisationId },
      omit: { body: true },
    }),
    db.accessEntry.findMany({
      where: {
        organisationId: caller.organisationId,
        objectType: "note",
        objectId: { in: ids },
        principal: "public",
      },
      select: { objectId: true, level: true },
    }),
  ]);
  const publicLevel = new Map(
    open.map((entry) => [
      entry.objectId,
      entry.level === "use" ? ("use" as const) : ("see" as const),
    ]),
  );

  const badges = new Map<string, BadgeState>();
  for (const row of rows) {
    const thing = thingFromRow(
      accessRegistry,
      "note",
      row,
      caller.organisationId,
    );
    if (levelOf(thing, caller.organisationId, caller) === null) continue;
    badges.set(row.id, badgeOf(thing, publicLevel.get(row.id) ?? null));
  }
  return badges;
}

import { readFile } from "node:fs/promises";

import type { MemoryObject } from "@/lib/brain-client";
import {
  markForBrain,
  mayHaveWritten,
  withAddresses,
} from "@/lib/access/brain-marks";
import { brainTargetOf, brainTargetOfAll } from "@/lib/access/brain-target";
import { brainFollowers } from "@/lib/access/hooks";
import {
  loadThing,
  type AccessRegistry,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";

import {
  brainFile,
  type AccessKitConfig,
  type BrainAfterMove,
  type BrainOfList,
  type OwnerBefore,
  type TodayThing,
} from "../access-kit";

/**
 * The Brain after the move of an organisation (Dev #453, contract 24y.6). What
 * the old code wrote there it wrote for the circle of the old columns. The kit
 * names every thing the list now sends elsewhere; here each of them gets its mark,
 * in one transaction, BEFORE the writes open. The runner leaves a closed
 * organisation alone, so nothing is sent before that.
 *
 * Part of the frame. `tests/access-migration/open-writes.ts` calls it. A Lab
 * with a delivery table of its own hands the ids of the file to that table.
 */
export interface Marked {
  ok: boolean;
  /** For the operator: numbers by type, or why not. Never an id. */
  says: string;
}

/**
 * Something that is no type of the registry and writes into The Brain (a report
 * over things): all of them of one organisation, each with the place the old
 * code wrote it to, `none` for one it never wrote. The kit knows the types of the
 * registry only, so nobody else could find these. `before` gives a thing as it
 * was before the final run, with the owner it had then: the columns read here
 * are those of after the run.
 */
export type MadeToday = (
  sql: SqlExecutor,
  organisationId: string,
  before: (type: string, id: string) => TodayThing | null,
) => Promise<{ id: string; brain: BrainOfList }[]>;

/** The settings of the kit, and by name of its follower what the Lab made from its things. */
export interface MoveConfig extends AccessKitConfig {
  madeToday?: Readonly<Record<string, MadeToday>>;
}

class Refused extends Error {}

/** Does the map say, without a look at any row, that the old code wrote none of this type? */
function saysNone(
  config: Pick<MoveConfig, "map" | "registry" | "madeToday">,
  name: string,
): boolean {
  if (!Object.hasOwn(config.registry.types, name))
    return config.madeToday?.[name] === undefined;
  const declared = config.map[name];
  const brainToday = declared?.brainToday;
  // One that asks for the thing says by that alone: it depends.
  if (brainToday === undefined || brainToday.length > 0) return false;
  try {
    const place = Reflect.apply(brainToday, declared, []) as
      | BrainOfList
      | undefined;
    return nameOf(place) === "none";
  } catch {
    return false;
  }
}

/**
 * `neverWrote` lets a missing setting count as "nothing there", so it must not
 * stand where the map of the move says anything else (contract 24z.24 c). Read
 * from the map alone, so it is refused before the first run touches a row, and
 * for every organisation the same.
 */
function neverWroteProblem(
  config: Pick<MoveConfig, "map" | "registry" | "madeToday">,
): string | null {
  const wrong = Object.keys(brainFollowers).filter(
    (name) =>
      brainFollowers[name].neverWrote !== undefined &&
      (mayHaveWritten(brainFollowers[name]) || !saysNone(config, name)),
  );
  return wrong.length === 0
    ? null
    : `These say in src/lib/access/hooks.ts that they never wrote into The Brain (neverWrote): ${wrong.join(", ")}. That needs a reason in words, no entriesOf, and a migration map that agrees for every thing of the type: brainToday: () => ({ kind: "none" }), and no madeToday. Where the old code wrote only one, take neverWrote away. Nothing was changed.`;
}

/**
 * A type that writes into The Brain has to say in the migration map where the
 * old code wrote. Without it the old, wide entries would stay for ever and
 * nobody would hear of it. One that says it never wrote is held to its word.
 * Asked before every run of the migration as well.
 */
export function brainMapProblem(
  config: Pick<MoveConfig, "map" | "registry" | "madeToday">,
): string | null {
  const unsaid = Object.keys(brainFollowers).filter(
    (name) =>
      brainFollowers[name].entriesOf !== undefined &&
      !Object.hasOwn(config.registry.types, name) &&
      config.madeToday?.[name] === undefined,
  );
  if (unsaid.length > 0)
    return `These write into The Brain and are no type of the registry, and tests/access-migration/migration-map.ts does not say where the old code wrote them (madeToday): ${unsaid.join(", ")}. Nothing was changed.`;
  const silent = Object.keys(config.registry.types).filter(
    (type) =>
      brainFollowers[type]?.entriesOf !== undefined &&
      config.map[type]?.brainToday === undefined,
  );
  return silent.length === 0
    ? neverWroteProblem(config)
    : `These types write into The Brain, and tests/access-migration/migration-map.ts does not say where the old code wrote them (brainToday): ${silent.join(", ")}. Nothing was changed.`;
}

export async function markAfterMove(
  config: MoveConfig,
  organisationId: string,
): Promise<Marked> {
  const org = organisationId.toLowerCase();
  try {
    const problem = brainMapProblem(config);
    if (problem !== null) throw new Refused(problem);
    const types = Object.keys(config.registry.types).filter(
      (type) => config.map[type]?.brainToday !== undefined,
    );
    if (types.length === 0 && Object.keys(config.madeToday ?? {}).length === 0)
      return { ok: true, says: "The Brain: this Lab never wrote there." };
    const counts = await config.transaction(org)(async (sql) =>
      markAll(
        sql,
        config,
        org,
        types,
        // The kit writes the file for the types of its map, and for nothing else.
        types.length === 0 ? null : await fileOf(sql, config, org),
      ),
    );
    return {
      ok: true,
      says: `The Brain: marked to follow the new lists, ${counts.map(([type, count]) => `${type}: ${count}`).join(", ")}.`,
    };
  } catch (error) {
    // A driver error carries parameters, and they are ids. Its kind is enough.
    const why =
      error instanceof Refused
        ? error.message
        : `The marks for The Brain could not be set (${error instanceof Error ? error.name : "unknown"}). None of them stands.`;
    return {
      ok: false,
      says: `${why} The writes stay closed. Start open-writes again when this is solved.`,
    };
  }
}

/** The file of the final run, and of no other: its checksum is the one the organisation was completed with. */
async function fileOf(
  sql: SqlExecutor,
  config: AccessKitConfig,
  org: string,
): Promise<BrainAfterMove> {
  const file = brainFile(config.workFolder, org);
  const text = await readFile(file, "utf8").catch(() => {
    throw new Refused(
      `The file ${file} is missing. The final run wrote it: start this command with the same ACCESS_KIT_FOLDER.`,
    );
  });
  let found: Partial<BrainAfterMove> | null;
  try {
    found = JSON.parse(text) as Partial<BrainAfterMove> | null;
  } catch {
    throw new Refused(`The file ${file} cannot be read.`);
  }
  const [row] = await sql.query<{ checksum: string }>(
    `SELECT export_checksum AS checksum FROM access_migration WHERE organisation_id = $1`,
    [org],
  );
  if (
    found?.mode !== "final" ||
    found.organisationId?.toLowerCase() !== org ||
    found.product !== config.registry.productKey ||
    row === undefined ||
    found.exportChecksum !== row.checksum
  )
    throw new Refused(
      `The file ${file} is not of the final run of this organisation.`,
    );
  return found as BrainAfterMove;
}

async function markAll(
  sql: SqlExecutor,
  config: MoveConfig,
  org: string,
  types: readonly string[],
  file: BrainAfterMove | null,
): Promise<[string, number][]> {
  const today = await readToday(sql, config, org);
  const moved = new Map<string, string[]>();
  for (const type of types) {
    const ids = file?.things?.[type];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
      throw new Refused(
        `The file of the final run says nothing about ${type}. The migration map was changed after that run.`,
      );
    moved.set(
      type,
      config.registry.types[type].sources === undefined
        ? ids.filter((id) => mayLieThere(config, type, id, today))
        : await comparedHere(sql, config, org, type, today),
    );
  }
  for (const [name, read] of Object.entries(config.madeToday ?? {})) {
    if (Object.hasOwn(config.registry.types, name))
      throw new Refused(
        `${name} is a type of the registry: say in the migration map where the old code wrote it (brainToday), not in madeToday.`,
      );
    moved.set(name, await madeElsewhere(sql, config, org, name, read, today));
  }
  const marks = new Map<string, { ref: ThingRef; addresses: string[] }>();
  for (const [type, ids] of moved)
    for (const id of ids) {
      const ref = { type, id, organisationId: org };
      for (const one of await withAddresses(sql, brainFollowers, ref)) {
        // What lies inside is a type of the registry: it was compared itself. What is made from it was not.
        const known = Object.hasOwn(config.registry.types, one.ref.type);
        if (known && !(moved.get(one.ref.type) ?? []).includes(one.ref.id))
          continue;
        marks.set(`${one.ref.type}\n${one.ref.id}`, one);
      }
    }
  for (const { ref, addresses } of marks.values())
    await markForBrain(sql, ref, addresses);
  return [...moved].map(([type, ids]) => [type, ids.length]);
}

type Today = ReadonlyMap<string, ReadonlyMap<string, TodayThing>>;

/** The old columns are still there. The owner is the one from before the final run, as the kit reads him. */
async function readToday(
  sql: SqlExecutor,
  { map }: AccessKitConfig,
  org: string,
): Promise<Today> {
  const [row] = await sql.query<{ owners: OwnerBefore[] | null }>(
    `SELECT report -> 'ownersBefore' AS owners FROM access_migration WHERE organisation_id = $1`,
    [org],
  );
  const owners = new Map(
    (row?.owners ?? []).map((one) => [`${one.type}\n${one.id}`, one.before]),
  );
  const today = new Map<string, Map<string, TodayThing>>();
  for (const [type, declared] of Object.entries(map)) {
    const things = new Map<string, TodayThing>();
    for (const thing of await declared.read(sql, org)) {
      const before = owners.get(`${type}\n${thing.id}`);
      things.set(
        thing.id,
        before === undefined ? thing : { ...thing, ownerUserId: before },
      );
    }
    today.set(type, things);
  }
  return today;
}

/** The answer of the map, as `kind:id`. The kit has checked in its run that it knows every one of them. */
function placeToday(
  { map, registry }: AccessKitConfig,
  type: string,
  id: string,
  today: Today,
): string | null {
  const thing = today.get(type)?.get(id);
  if (thing === undefined) return null;
  const above = registry.types[type].parent;
  const parentId = thing.parentId ?? null;
  const parent =
    above === undefined || parentId === null
      ? undefined
      : (today.get(above.type)?.get(parentId) ?? null);
  return nameOf(map[type]?.brainToday?.(thing, parent));
}

const nameOf = (brain: BrainOfList | undefined): string | null =>
  brain?.kind === "team"
    ? `team:${brain.teamId}`
    : brain?.kind === "owner"
      ? `owner:${brain.userId}`
      : (brain?.kind ?? null);

/**
 * A type without `entriesOf` writes nothing any more, so all there is to do is
 * to forget. Where the old code wrote nothing either, a mark would only send one
 * useless request per thing: the example notes would do that for every note.
 */
function mayLieThere(
  config: AccessKitConfig,
  type: string,
  id: string,
  today: Today,
): boolean {
  return (
    brainFollowers[type]?.entriesOf !== undefined ||
    placeToday(config, type, id, today) !== "none"
  );
}

/** The kit looks at the own list only. A type made from others is judged by its sources too. */
async function comparedHere(
  sql: SqlExecutor,
  config: AccessKitConfig,
  org: string,
  type: string,
  today: Today,
): Promise<string[]> {
  const ids: string[] = [];
  // The kit types only what it reads itself. What it was handed is the registry of the Lab.
  const registry = config.registry as AccessRegistry;
  for (const id of [...(today.get(type)?.keys() ?? [])].sort()) {
    const ref = { type, id, organisationId: org };
    const loaded = await loadThing(sql, registry, ref);
    const now =
      loaded === null ? null : brainTargetOf(loaded.thing, loaded.parent);
    if (placeNow(now) !== placeToday(config, type, id, today)) ids.push(id);
  }
  return ids;
}

/** What is made from things goes where all of its sources go: the same question the runner asks. */
async function madeElsewhere(
  sql: SqlExecutor,
  config: MoveConfig,
  org: string,
  name: string,
  read: MadeToday,
  today: Today,
): Promise<string[]> {
  const registry = config.registry as AccessRegistry;
  const follower = brainFollowers[name];
  if (follower === undefined)
    throw new Refused(
      `madeToday names ${name}, which has no follower in src/lib/access/hooks.ts.`,
    );
  const ids: string[] = [];
  const before = (type: string, id: string) => today.get(type)?.get(id) ?? null;
  for (const { id, brain } of await read(sql, org, before)) {
    const sources = [];
    for (const one of (await follower.madeFrom?.(sql, {
      type: name,
      id,
      organisationId: org,
    })) ?? [])
      sources.push(
        one === null || one.organisationId !== org
          ? null
          : await loadThing(sql, registry, one),
      );
    if (placeNow(brainTargetOfAll(sources)) !== nameOf(brain)) ids.push(id);
  }
  return ids;
}

const placeNow = (target: MemoryObject | null): string =>
  target === null
    ? "none"
    : target.visibility === "organisation"
      ? "company"
      : target.visibility === "collection"
        ? `team:${target.collectionId}`
        : `owner:${target.ownerUserId}`;

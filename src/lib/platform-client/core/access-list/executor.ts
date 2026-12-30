/**
 * The database side of the access lists: the two drivers, and how one thing is read and locked
 * (SPEC-access-core 7.4, 10.5).
 *
 * Statement text comes from the registry's constants only, never from input. Everything here
 * runs inside the caller's transaction; nothing opens one, and nothing asks another service.
 */
import { quoteIdentifier } from "./filters";
import { parsePrincipal } from "./principals";
import { thingFromRow, typeOf } from "./registry";
import {
  AccessUnavailableError,
  AccessUsageError,
  type AccessEntry,
  type AccessRegistry,
  type AccessThing,
  type EntryOrigin,
  type JudgedThing,
  type RegisteredType,
  type SqlExecutor,
  type StoredLevel,
  type ThingRef,
} from "./types";

/* ----------------------------------------------------------------------------- drivers */

/** `pg`: one client with an open transaction, never the pool. */
export function fromPg(client: {
  query(text: string, params: unknown[]): Promise<{ rows: unknown[] }>;
}): SqlExecutor {
  return {
    query: async <R = Record<string, unknown>>(text: string, params: readonly unknown[]) =>
      (await client.query(text, [...params])).rows as R[],
  };
}

/** Prisma: the client `$transaction` hands to its callback, never the global one. */
export function fromPrisma(tx: {
  $queryRawUnsafe<T>(text: string, ...params: unknown[]): Promise<T>;
}): SqlExecutor {
  return {
    query: async <R = Record<string, unknown>>(text: string, params: readonly unknown[]) =>
      tx.$queryRawUnsafe<R[]>(text, ...params),
  };
}

/**
 * Throws when each statement runs in a transaction of its own, so when somebody passed a pool.
 * For the write test of every product, not for every call (10.5).
 */
export async function assertInTransaction(tx: SqlExecutor): Promise<void> {
  const ids: string[] = [];
  for (let round = 0; round < 2; round += 1) {
    const rows = await tx.query<{ id: string }>("SELECT txid_current()::text AS id", []);
    ids.push(String(rows[0]?.id));
  }
  if (ids[0] !== ids[1]) {
    throw new AccessUsageError("NOT_IN_TRANSACTION", "This executor is not one open transaction.");
  }
}

/* ------------------------------------------------------------------------------- reading */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * Can this be the id of a row at all? A malformed uuid would end the whole transaction with an
 * error instead of being an unknown id.
 */
export function isThingId(declared: RegisteredType, id: unknown): id is string {
  if (typeof id !== "string" || id.length === 0 || id.length > 128 || id.includes("\u0000")) return false;
  return declared.idType !== "uuid" || isUuid(id);
}

/** `$n` compared with the id column. The other parameters take the type of their column. */
export function idParam(declared: RegisteredType, placeholder: string): string {
  return declared.idType === "uuid" ? `${placeholder}::uuid` : placeholder;
}

/** A thing as it stands in the database, with what the write needs beside the rule's fields. */
export interface LoadedThing {
  thing: AccessThing;
  parent: AccessThing | null;
  firstSharedAt: Date | null;
  privateHistory: "known" | "unknown";
  createdBy: string | null;
  /** Only with `title: true`, and `null` for a type without a title. */
  title: string | null;
  /** What stands in the `heldColumn` (24m.6). Missing = the thing is not at rest by itself. */
  heldAs?: string;
}

/** All columns the rule and the write read, quoted. */
function selectList(declared: RegisteredType, withTitle: boolean): string {
  const names = new Set<string>();
  for (const column of Object.values(declared.columns) as Array<string | null>) {
    if (column !== null) names.add(column);
  }
  if (declared.parent !== undefined) names.add(declared.parent.column);
  if (declared.heldColumn !== undefined) names.add(declared.heldColumn);
  if (withTitle && declared.titleColumn !== null) names.add(declared.titleColumn);
  return [...names].map((name) => quoteIdentifier(name)).join(", ");
}

type Lock = "" | " FOR SHARE" | " FOR UPDATE";

async function selectRow(
  tx: SqlExecutor,
  declared: RegisteredType,
  id: string,
  orgId: string | null,
  lock: Lock,
  withTitle = false,
): Promise<Record<string, unknown> | null> {
  const { columns } = declared;
  const params: unknown[] = [id];
  let where = `${quoteIdentifier(columns.id)} = ${idParam(declared, "$1")}`;
  if (orgId !== null && columns.organisationId !== null) {
    params.push(orgId);
    where += ` AND ${quoteIdentifier(columns.organisationId)} = $2`;
  }
  const rows = await tx.query(
    `SELECT ${selectList(declared, withTitle)} FROM ${quoteIdentifier(declared.table)} WHERE ${where}${lock}`,
    params,
  );
  return rows[0] ?? null;
}

/** A row of a catalogue: its table has organisations and this row has none. No access list knows it. */
function ofNobody(declared: RegisteredType, row: Record<string, unknown>): boolean {
  const { organisationId } = declared.columns;
  return organisationId !== null && row[organisationId] === null;
}

/**
 * The parent, whatever organisation it is in: the rule answers "nothing" for a foreign one, and
 * it can only do so when it sees it. One without an organisation counts as not there.
 */
async function selectParent(
  tx: SqlExecutor,
  registry: AccessRegistry,
  declared: RegisteredType,
  parentId: string,
  orgId: string,
  lock: Lock,
): Promise<AccessThing | null> {
  if (declared.parent === undefined) return null;
  const above = typeOf(registry, declared.parent.type);
  const row = await selectRow(tx, above, parentId, null, lock);
  return row === null || ofNobody(above, row) ? null : thingFromRow(registry, declared.parent.type, row, orgId);
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * What the product calls these things (`titlesOf`), or nothing for a type that does not name them
 * itself. An outage is told: a page without titles would look as if nothing had one. The error of the
 * product goes along as the cause and into no answer, because it may quote a title.
 */
export async function titlesFrom(
  tx: SqlExecutor,
  declared: RegisteredType,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const titles = new Map<string, string>();
  if (declared.titlesOf === undefined || ids.length === 0) return titles;
  let answer: ReadonlyMap<string, unknown>;
  try {
    answer = await declared.titlesOf(tx, [...ids]);
  } catch (error) {
    const failed = new AccessUnavailableError("The product could not name its things.", error);
    // Where the signal of a framework is looked for (24m.5).
    throw Object.assign(failed, { cause: error });
  }
  if (!(answer instanceof Map)) throw new AccessUnavailableError("The product named its things with something that is no map.");
  for (const id of ids) {
    const title = text(answer.get(id));
    if (title !== null) titles.set(id, title);
  }
  return titles;
}

function loaded(
  registry: AccessRegistry,
  ref: ThingRef,
  declared: RegisteredType,
  row: Record<string, unknown>,
  parent: AccessThing | null,
): LoadedThing {
  const { columns } = declared;
  const first = row[columns.firstSharedAt];
  const thing = thingFromRow(registry, ref.type, row, ref.organisationId);
  return {
    thing,
    parent,
    firstSharedAt: first === null || first === undefined ? null : new Date(first as string | Date),
    privateHistory: row[columns.privateHistory] === "unknown" ? "unknown" : "known",
    createdBy: text(row[columns.createdBy]),
    title: declared.titleColumn === null ? null : text(row[declared.titleColumn]),
    ...(thing.held === true ? { heldAs: String(row[declared.heldColumn as string]) } : {}),
  };
}

type SourceRef = { type: string; id: string };
const nodeKey = (type: string, id: string): string => `${type}/${id}`;

/**
 * The loaded things of one type with what they are made from (5.4), or as they came when the type
 * declares no `sources`. A source may be made from others itself. One that is not there is `null`,
 * and so is one that is made from itself in the end.
 */
async function withSources(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  things: ReadonlyMap<string, LoadedThing>,
): Promise<ReadonlyMap<string, LoadedThing>> {
  if (typeOf(registry, type).sources === undefined || things.size === 0) return things;
  const known = new Map<string, LoadedThing | null>();
  for (const [id, one] of things) known.set(nodeKey(type, id), one);
  const madeFrom = new Map<string, ReadonlyArray<SourceRef | null>>();

  // One round per step away from the things that were asked for. Nothing is loaded twice.
  let round = new Map<string, readonly string[]>([[type, [...things.keys()]]]);
  while (round.size > 0) {
    const wanted = new Map<string, Set<string>>();
    for (const [name, ids] of round) {
      const answer = await typeOf(registry, name).sources?.(tx, ids);
      if (answer === undefined) continue;
      for (const id of ids) {
        const from = answer.get(id) ?? [];
        madeFrom.set(nodeKey(name, id), from);
        for (const source of from) {
          if (source === null || known.has(nodeKey(source.type, source.id))) continue;
          wanted.set(source.type, (wanted.get(source.type) ?? new Set()).add(source.id));
        }
      }
    }
    round = new Map();
    for (const [name, ids] of wanted) {
      const found = await loadPlain(tx, registry, name, orgId, [...ids]);
      for (const id of ids) known.set(nodeKey(name, id), found.get(id) ?? null);
      if (found.size > 0) round.set(name, [...found.keys()]);
    }
  }

  const built = new Map<string, JudgedThing | null>();
  const build = (key: string): JudgedThing | null => {
    const before = built.get(key);
    if (before !== undefined) return before;
    // Until it is built it counts as missing, so a circle ends here and gives nobody a level.
    built.set(key, null);
    const one = known.get(key) ?? null;
    if (one === null) return null;
    const from = madeFrom.get(key);
    const thing =
      from === undefined
        ? one.thing
        : { ...one.thing, sources: from.map((source) => (source === null ? null : build(nodeKey(source.type, source.id)))) };
    const judged = { thing, parent: one.parent };
    built.set(key, judged);
    return judged;
  };
  return new Map([...things].map(([id, one]) => [id, { ...one, thing: build(nodeKey(type, id))?.thing ?? one.thing }]));
}

/** The same for one thing. */
async function oneWithSources(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef, one: LoadedThing): Promise<LoadedThing> {
  const { id } = one.thing;
  return (await withSources(tx, registry, ref.type, ref.organisationId, new Map([[id, one]]))).get(id) ?? one;
}

/**
 * One thing with its parent and its sources, without a lock, or `null` when there is none in this organisation.
 * A thing whose parent row is gone is `null` as well: nobody has a level on it.
 *
 * `title` as a question is put when the thing is loaded: a product is asked for the title only when
 * the answer is yes. Give the level of the reader, or an outage of `titlesOf` tells him that a thing
 * he may not see is there.
 */
export async function loadThing(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  options: { title?: boolean | ((one: LoadedThing) => boolean) } = {},
): Promise<LoadedThing | null> {
  const declared = typeOf(registry, ref.type);
  const { title: wanted = false } = options;
  const withTitle = wanted !== false;
  if (!isUuid(ref.organisationId) || !isThingId(declared, ref.id)) return null;
  const row = await selectRow(tx, declared, ref.id, ref.organisationId, "", withTitle);
  if (row === null) return null;
  const { parentId } = thingFromRow(registry, ref.type, row, ref.organisationId);
  const parent =
    parentId === null ? null : await selectParent(tx, registry, declared, parentId, ref.organisationId, "");
  if (parentId !== null && parent === null) return null;
  // The sources first: they may take away the level the question is about.
  const one = await oneWithSources(tx, registry, ref, loaded(registry, ref, declared, row, parent));
  if (typeof wanted === "function" && !wanted(one)) return { ...one, title: null };
  if (!withTitle || declared.titlesOf === undefined) return one;
  return { ...one, title: (await titlesFrom(tx, declared, [one.thing.id])).get(one.thing.id) ?? null };
}

/** Which of these are a person's own outside account (18.1)? What the product says nothing about is none. */
export async function personalAmong(
  tx: SqlExecutor,
  declared: RegisteredType,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0 || declared.offboardingFacts === undefined) return new Set();
  const facts = await declared.offboardingFacts(tx, ids);
  return new Set(ids.filter((id) => facts.get(id)?.personal === true));
}

/**
 * Which of these things are never erased: their type is kept, or a part of a kept type lies in them.
 * `purge` refuses exactly those with `MUST_KEEP`, so a part in the trash counts too. A person's own
 * outside account is not kept by its type: it goes with the person (24z.16).
 */
export function keptAmong(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  return keptBy(({ retention }) => retention === "keep", tx, registry, type, ids);
}

/** Does this type stay when its owner leaves or is deleted? */
export const keptAtDeparture = ({ retention }: RegisteredType): boolean =>
  retention === "keep" || retention === "keep-at-departure";

/** As `keptAmong`, for an erasing no person asked for: `keep-at-departure` counts as well. */
export function keptAtDepartureAmong(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  return keptBy(keptAtDeparture, tx, registry, type, ids);
}

async function keptBy(
  keeps: (type: RegisteredType) => boolean,
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const declared = typeOf(registry, type);
  const kept = new Set<string>();
  if (ids.length === 0) return kept;
  if (keeps(declared)) {
    const accounts = await personalAmong(tx, declared, ids);
    for (const id of ids) if (!accounts.has(id)) kept.add(id);
    if (accounts.size === 0) return kept;
  }
  const cast = declared.idType === "uuid" ? "$1::text[]::uuid[]" : "$1::text[]";
  for (const inside of Object.values(registry.types)) {
    if (inside.parent?.type !== type || !keeps(inside)) continue;
    const above = quoteIdentifier(inside.parent.column);
    const rows = await tx.query<{ part: string; id: string }>(
      `SELECT ${quoteIdentifier(inside.columns.id)}::text AS part, ${above}::text AS id
         FROM ${quoteIdentifier(inside.table)} WHERE ${above} = ANY(${cast})`,
      [[...ids]],
    );
    const accounts = await personalAmong(tx, inside, rows.map(({ part }) => part));
    for (const { part, id } of rows) if (!accounts.has(part)) kept.add(id);
  }
  return kept;
}

/**
 * Many things of one type with their parents and sources, by id. A thing that is not there, or
 * whose parent row is gone, is missing in the answer.
 */
export async function loadThings(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, LoadedThing>> {
  return withSources(tx, registry, type, orgId, await loadPlain(tx, registry, type, orgId, ids));
}

/** `loadThings` without the sources, in two statements. Never handed out: the rule refuses such a thing. */
async function loadPlain(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  orgId: string,
  ids: readonly string[],
): Promise<Map<string, LoadedThing>> {
  const declared = typeOf(registry, type);
  const found = new Map<string, LoadedThing>();
  if (!isUuid(orgId)) return found;
  const rows = await selectRows(tx, declared, ids, orgId);
  const above = declared.parent === undefined ? null : typeOf(registry, declared.parent.type);
  const parents = new Map<string, AccessThing>();
  if (above !== null) {
    const wanted = rows.map((row) => thingFromRow(registry, type, row, orgId).parentId);
    for (const row of await selectRows(tx, above, wanted.filter((id): id is string => id !== null), null)) {
      if (ofNobody(above, row)) continue;
      const parent = thingFromRow(registry, above.name, row, orgId);
      parents.set(parent.id, parent);
    }
  }
  for (const row of rows) {
    const { id, parentId } = thingFromRow(registry, type, row, orgId);
    const parent = parentId === null ? null : (parents.get(parentId) ?? null);
    if (parentId !== null && parent === null) continue;
    found.set(id, loaded(registry, { type, id, organisationId: orgId }, declared, row, parent));
  }
  return found;
}

async function selectRows(
  tx: SqlExecutor,
  declared: RegisteredType,
  ids: readonly string[],
  orgId: string | null,
): Promise<Array<Record<string, unknown>>> {
  const usable = [...new Set(ids)].filter((id) => isThingId(declared, id));
  if (usable.length === 0) return [];
  const { columns } = declared;
  const params: unknown[] = [usable];
  const cast = declared.idType === "uuid" ? "$1::text[]::uuid[]" : "$1::text[]";
  let where = `${quoteIdentifier(columns.id)} = ANY(${cast})`;
  if (orgId !== null && columns.organisationId !== null) {
    params.push(orgId);
    where += ` AND ${quoteIdentifier(columns.organisationId)} = $2`;
  }
  return tx.query(
    `SELECT ${selectList(declared, false)} FROM ${quoteIdentifier(declared.table)} WHERE ${where}`,
    params,
  );
}

export type LockedThing =
  | { found: true; loaded: LoadedThing; target: AccessThing | null }
  | { found: false; reason: "missing" | "moved" };

/**
 * Steps 1 and 2 of 10.5: the parent first (`FOR SHARE`), then the thing (`FOR UPDATE`). With
 * `alsoParentId` (a move) both parents, in the order of their ids. `moved` = the thing changed
 * its parent between the two steps, so the wrong row is locked.
 *
 * Sources are read after the lock and not locked themselves: many things share one, and a change
 * of its list is a change for the next question.
 */
export async function lockThing(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  alsoParentId: string | null = null,
): Promise<LockedThing> {
  const declared = typeOf(registry, ref.type);
  if (!isUuid(ref.organisationId) || !isThingId(declared, ref.id)) return { found: false, reason: "missing" };

  const parents = new Map<string, AccessThing | null>();
  let before: string | null = null;
  if (declared.parent !== undefined) {
    const first = await selectRow(tx, declared, ref.id, ref.organisationId, "");
    if (first === null) return { found: false, reason: "missing" };
    before = thingFromRow(registry, ref.type, first, ref.organisationId).parentId;
    const above = typeOf(registry, declared.parent.type);
    const wanted = [before, alsoParentId].filter((id): id is string => id !== null && isThingId(above, id));
    for (const id of [...new Set(wanted)].sort()) {
      parents.set(id, await selectParent(tx, registry, declared, id, ref.organisationId, " FOR SHARE"));
    }
  }
  const row = await selectRow(tx, declared, ref.id, ref.organisationId, " FOR UPDATE", false);
  if (row === null) return { found: false, reason: "missing" };
  const { parentId } = thingFromRow(registry, ref.type, row, ref.organisationId);
  if (parentId !== before) return { found: false, reason: "moved" };
  const parent = parentId === null ? null : (parents.get(parentId) ?? null);
  if (parentId !== null && parent === null) return { found: false, reason: "missing" };
  return {
    found: true,
    loaded: await oneWithSources(tx, registry, ref, loaded(registry, ref, declared, row, parent)),
    target: alsoParentId === null ? null : (parents.get(alsoParentId) ?? null),
  };
}

/** The own entries of a thing, `public` included, in the order of their principals. */
export async function loadEntries(
  tx: SqlExecutor,
  ref: Pick<ThingRef, "type" | "id" | "organisationId">,
): Promise<AccessEntry[]> {
  const rows = await tx.query<{
    principal: string;
    level: StoredLevel;
    granted_by: string | null;
    granted_at: Date | string;
    origin: EntryOrigin;
  }>(
    `SELECT principal, level, granted_by, granted_at, origin FROM access_entries
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 ORDER BY principal`,
    [ref.organisationId, ref.type, ref.id],
  );
  return rows.map((row) => ({
    principal: row.principal,
    level: row.level,
    grantedBy: row.granted_by,
    grantedAt: new Date(row.granted_at),
    origin: row.origin,
  }));
}

/** Entries that wait for a consent (12.2). They give nothing. */
export async function loadWaiting(
  tx: SqlExecutor,
  ref: Pick<ThingRef, "type" | "id" | "organisationId">,
): Promise<Array<{ principal: string; level: StoredLevel; askedBy: string; askedAt: Date }>> {
  const rows = await tx.query<{
    principal: string;
    level: StoredLevel;
    asked_by: string;
    asked_at: Date | string;
  }>(
    `SELECT principal, level, asked_by, asked_at FROM access_pending_entries
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 ORDER BY principal`,
    [ref.organisationId, ref.type, ref.id],
  );
  return rows.map((row) => ({
    principal: row.principal,
    level: row.level,
    askedBy: row.asked_by,
    askedAt: new Date(row.asked_at),
  }));
}

/** Does this owner value name a person (6.3, 19.1)? An old row may hold `""`, `system` or a key id. */
export function isPersonId(value: string | null): value is string {
  return value !== null && parsePrincipal(`user:${value}`) !== null;
}

import { afterCommit } from "@/lib/access/after-commit";
import type { AccessType } from "@/lib/access/registry";
import type {
  ForgetReason,
  MemoryObject,
  RememberInput,
} from "@/lib/brain-client";
import type {
  ChangeContext,
  SqlExecutor,
  ThingHooks,
  ThingRef,
} from "@/lib/platform-client/core/access-list";

/**
 * THE BRAIN FOLLOWS THE LIST (Dev #453, contract 24y.6). What a Lab wrote there
 * for a thing was written for the people of that moment. When the list, the
 * owner, the trash or the content changes, the same transaction sets a mark in
 * `brain_marks`. The runner (brain-follow.ts) forgets the addresses and writes
 * again for the circle of now: once after the commit, and every night.
 *
 * No database client, no registry and no `server-only` here: the registry loads
 * the hooks, and scripts load the registry.
 */

/** Something a Lab may tell The Brain about, opened by the runner with nobody's rights. */
export interface OpenedForBrain {
  ref: ThingRef;
  /** Where it goes. For the choice of words only: the runner sets it, never the Lab. */
  target: MemoryObject;
}

/**
 * What a Lab may say. It cannot name a brain or a reader, the runner sets
 * `object` from the list, nor say what happens to the readers before
 * (`addsReadersBecause`). `decidedByUserId` stays: it makes nobody a reader. It
 * comes from the Lab's row, never from a request.
 */
export type BrainEntry = Omit<
  RememberInput,
  "object" | "target" | "readers" | "readersMode"
>;

/** What a Lab knows about one kind of thing. It reads only, inside the transaction it is handed. */
export interface BrainFollower {
  /**
   * All addresses (`sourceRef`) THIS thing has or had, and those of parts that
   * can have no list of their own. Never the address of a contained thing that
   * is a type of the registry: that one has its own follower. Also called when
   * the row is gone already.
   */
  addressesOf(sql: SqlExecutor, ref: ThingRef): Promise<string[]>;
  /** What is worth knowing now. `[]` = only forget. Left out = this Lab writes nothing. */
  entriesOf?(sql: SqlExecutor, thing: OpenedForBrain): Promise<BrainEntry[]>;
  /**
   * Things made from this one. They are marked together with it. What lies INSIDE
   * it as a type of the registry comes by itself, named here or not.
   */
  alsoMark?(sql: SqlExecutor, ref: ThingRef): Promise<ThingRef[]>;
  /**
   * Only for something that is no type of the registry (a report over products):
   * what it is made from. `null` = one that is gone. It returns things, never a brain.
   */
  madeFrom?(sql: SqlExecutor, ref: ThingRef): Promise<(ThingRef | null)[]>;
  /**
   * Two circles stand under one address on purpose: a write then adds readers in
   * The Brain and does not take the place of the readers before. The reason, in words.
   */
  addsReadersBecause?: string;
}

/**
 * Not a thing: the row that stays for a few minutes when an organisation was
 * erased while a request to The Brain was on its way. It holds no other word.
 */
const ERASED = "erased_organisation";

/** The condition that leaves it out, for every query over the marks of things. */
export const MARKS_OF_THINGS = `object_type <> '${ERASED}'`;

/**
 * Why a deletion happens, as a mark can carry it (contract 24z.23). `retention`
 * cannot stand on a mark: it erases nothing. `owner_deleted` needs the person
 * who decided, who is never kept in a mark, so it is no word a caller chooses:
 * the hooks set it, and the runner finds the person (brain-follow.ts).
 */
export type MarkReason = Exclude<ForgetReason, "owner_deleted" | "retention">;

export interface MarkOptions {
  /** `source_forbids` when left out. A more exact word of an earlier mark stays. */
  reason?: MarkReason | "owner_deleted";
}

/** Who deleted, by thing: known to the process that did the write and nowhere else. */
export type Deciders = ReadonlyMap<string, string>;

/** How a thing is named in `Deciders` and in the maps here. */
export const keyOf = ({ type, id }: ThingRef) => `${type}\n${id}`;

/**
 * Inside the transaction of the change: joins the addresses, raises the
 * generation, lifts a park and makes the mark due. It never touches the lease,
 * so a run that is at work notices the new generation and starts over.
 *
 * A Lab whose CONTENT changed calls it in the transaction that saves the
 * content, and never `remember` itself: there is one way into The Brain, and it
 * looks at the list first. A part without a list of its own that a save deletes
 * hands its address in here, because later nobody knows it.
 */
export async function markForBrain(
  sql: SqlExecutor,
  ref: ThingRef,
  sourceRefs: readonly string[],
  options: MarkOptions = {},
): Promise<void> {
  if (ref.type === ERASED)
    throw new Error(`"${ERASED}" is no type of a thing.`);
  await sql.query(
    `INSERT INTO brain_marks AS m (organisation_id, object_type, object_id, source_refs, forget_reason)
     VALUES (lower($1), $2, $3, $4::text[], $5)
     ON CONFLICT (organisation_id, object_type, object_id) DO UPDATE
        SET source_refs = ARRAY(SELECT DISTINCT unnest(m.source_refs || EXCLUDED.source_refs) ORDER BY 1),
            forget_reason = CASE WHEN m.forget_reason = 'source_forbids' THEN EXCLUDED.forget_reason ELSE m.forget_reason END,
            generation = m.generation + 1,
            attempts = 0,
            next_try_at = now(),
            parked_reason = NULL
     RETURNING 1`,
    [
      ref.organisationId,
      ref.type,
      ref.id,
      [...new Set(sourceRefs)],
      options.reason ?? "source_forbids",
    ],
  );
}

export type Followers = Readonly<Record<string, BrainFollower>>;

/** Names come from the registry in the code of the Lab, never from a request. */
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * What lies inside a thing, of every contained type with a follower. The registry
 * knows it, so a Lab that forgets it in `alsoMark` leaves nothing of a trashed or
 * narrowed container in the brain of the company.
 */
async function insideOf(sql: SqlExecutor, ref: ThingRef, followers: Followers) {
  // Asked for at the call: the registry loads the hooks, and those load this file.
  const { accessRegistry } = await import("@/lib/access/registry");
  const inside: { type: string; id: string }[] = [];
  for (const { name, table, columns, parent } of Object.values(
    accessRegistry.types,
  )) {
    if (parent?.type !== ref.type || !Object.hasOwn(followers, name)) continue;
    const rows = await sql.query<{ id: string }>(
      `SELECT ${quoted(columns.id)}::text AS id FROM ${quoted(table)} WHERE ${quoted(parent.column)} = ${accessRegistry.types[parent.type as AccessType].idType === "uuid" ? "$1::uuid" : "$1"}`,
      [ref.id],
    );
    for (const { id } of rows) inside.push({ type: name, id });
  }
  return inside;
}

/**
 * A thing, what lies inside it, and everything its followers name with it, each
 * with its addresses, read while the rows still exist.
 */
export async function withAddresses(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
): Promise<{ ref: ThingRef; addresses: string[] }[]> {
  const { organisationId } = ref;
  const found = new Map<string, ThingRef>([[keyOf(ref), ref]]);
  // A Map hands out what is added while it is walked, so parts of parts come too.
  for (const one of found.values())
    for (const { type, id } of [
      ...((await followers[one.type]?.alsoMark?.(sql, one)) ?? []),
      ...(await insideOf(sql, one, followers)),
    ]) {
      const more = { type, id, organisationId };
      if (!found.has(keyOf(more))) found.set(keyOf(more), more);
    }
  const all: { ref: ThingRef; addresses: string[] }[] = [];
  // Always in one order, so two changes at once never wait for each other in a circle.
  for (const [, one] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const follower = followers[one.type];
    if (follower === undefined)
      throw new Error(
        `The type ${one.type} has no follower in src/lib/access/hooks.ts.`,
      );
    all.push({ ref: one, addresses: await follower.addressesOf(sql, one) });
  }
  return all;
}

/** Marks a thing with everything its followers name with it, and says what that was. */
export async function markThing(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
  options: MarkOptions = {},
): Promise<ThingRef[]> {
  const all = await withAddresses(sql, followers, ref);
  for (const { ref: one, addresses } of all)
    await markForBrain(sql, one, addresses, options);
  return all.map((one) => one.ref);
}

/** As long as this the person who clicked waits for The Brain. The rest is for the night. */
export const CLICK_WAITS_MS = 10_000;

/** One run for the organisation, for `afterCommit`. It answers in time, however slow The Brain is. */
export async function followSoon(
  organisationId: string,
  options: { deciders?: Deciders } = {},
): Promise<void> {
  const { followMarks } = await import("@/lib/access/brain-follow");
  const time = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // After the time is up nobody waits any more: the run ends with the mark it holds, and says so itself.
  const run = followMarks({
    organisationId,
    signal: time.signal,
    deciders: options.deciders,
  }).catch((error: unknown) => {
    console.error(
      `[memory] follow=failed organisation=${organisationId} reason=${error instanceof Error ? error.name : "unknown"}`,
    );
  });
  await Promise.race([
    run,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        time.abort();
        resolve();
      }, CLICK_WAITS_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * The hooks of the registry for every type with a follower. The shared package
 * calls them inside the transaction of the write, whichever way the change came:
 * the dialog, an accepted request, a transfer, the loop that settles waiting
 * entries, an offboarding case, a nightly job.
 *
 * The mark stands with the change, also where nothing waits for the commit (a
 * script, the erasure of a person): then the night takes it.
 */
export function brainHooks(followers: Followers): ThingHooks {
  // One map for each transaction: the step after the commit is one for all its changes.
  const decided = new WeakMap<SqlExecutor, Map<string, string>>();
  const follow = async (
    sql: SqlExecutor,
    ref: ThingRef,
    userId: string | null = null,
  ): Promise<void> => {
    const marked = await markThing(
      sql,
      followers,
      ref,
      userId === null ? {} : { reason: "owner_deleted" },
    );
    const deciders = decided.get(sql) ?? new Map<string, string>();
    decided.set(sql, deciders);
    if (userId !== null)
      for (const one of marked) deciders.set(keyOf(one), userId);
    afterCommit(sql, `brain:${ref.organisationId}`, () =>
      followSoon(ref.organisationId, { deciders }),
    );
  };
  const changed = (sql: SqlExecutor, ref: ThingRef) => follow(sql, ref);
  /** Only a person who clicked decided (24z.23 d): no job, run or company key. */
  const deleted = (
    sql: SqlExecutor,
    ref: ThingRef,
    by?: ChangeContext["by"],
  ) =>
    follow(
      sql,
      ref,
      by?.callerKind === "human" || by?.callerKind === "via"
        ? by.personUserId
        : null,
    );
  return {
    /** Trash or lock: the thing is hidden everywhere, so it is no knowledge either. */
    onHidden: deleted,
    /** It is back, for the circle of now. */
    onShown: changed,
    /** Somebody lost access. */
    onNarrowed: changed,
    /** Wider, narrower, a new owner, public or not any more. */
    onAccessChanged: changed,
    /** For good. The package itself deletes the row, its parts and everything on the lists. */
    onPurge: deleted,
  };
}

/**
 * For the erasure of an organisation, in its transaction: takes every mark away,
 * so a run that is at work finds no row and sends nothing more. A request that
 * is on its way at this moment cannot be called back. So when a run held a mark,
 * one row stays that says until when, and `requestMayArrive` is true until then.
 */
export async function eraseBrainMarks(
  sql: SqlExecutor,
  organisationId: string,
): Promise<number> {
  const gone = await sql.query<{ type: string }>(
    `WITH gone AS (
       DELETE FROM brain_marks WHERE organisation_id = lower($1)
       RETURNING object_type, leased_until
     ), kept AS (
       SELECT max(leased_until) AS until FROM gone WHERE leased_until > clock_timestamp()
     )
     SELECT object_type AS type, (SELECT until FROM kept)::text AS until FROM gone`,
    [organisationId],
  );
  const until = (gone as { until?: string | null }[])[0]?.until ?? null;
  if (until !== null)
    await sql.query(
      `INSERT INTO brain_marks (organisation_id, object_type, object_id, leased_until)
       VALUES (lower($1), '${ERASED}', '-', $2::timestamptz) RETURNING 1`,
      [organisationId, until],
    );
  return gone.filter(({ type }) => type !== ERASED).length;
}

/** May a request from before the erasure still reach The Brain? Then what is forgotten now is not the last word. */
export async function requestMayArrive(
  sql: SqlExecutor,
  organisationId: string,
): Promise<boolean> {
  const rows = await sql.query(
    `SELECT 1 FROM brain_marks
      WHERE organisation_id = lower($1) AND object_type = '${ERASED}' AND leased_until > clock_timestamp()`,
    [organisationId],
  );
  return rows.length > 0;
}

/** The last trace of an erased organisation, once The Brain has forgotten it after that time. */
export async function forgetErasure(
  sql: SqlExecutor,
  organisationId: string,
): Promise<void> {
  await sql.query(
    `DELETE FROM brain_marks
      WHERE organisation_id = lower($1) AND object_type = '${ERASED}' AND leased_until <= clock_timestamp()
      RETURNING 1`,
    [organisationId],
  );
}

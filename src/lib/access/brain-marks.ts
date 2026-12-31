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
  /**
   * Starts of addresses nobody can list any more: everything under them is
   * deleted. `target` is the place of now, `null` = nowhere, so a Lab whose
   * texts cannot be written again answers `[]` while the place is still right.
   * A start has at least 3 characters, ends with `#`, `:` or `/` and holds the
   * id of THIS thing as a whole part between two of these (or the beginning).
   * Anything else is refused. Asked at work time and stored nowhere.
   */
  prefixesOf?(
    sql: SqlExecutor,
    thing: { ref: ThingRef; target: MemoryObject | null },
  ): Promise<string[]>;
  /**
   * What is worth knowing now. `[]` = only forget. Left out = this Lab writes
   * nothing any more, which says nothing about what an earlier version wrote.
   */
  entriesOf?(sql: SqlExecutor, thing: OpenedForBrain): Promise<BrainEntry[]>;
  /**
   * This type NEVER had an entry in The Brain, in no version of this Lab. The
   * reason, in words. Only with it is there nothing to forget while The Brain
   * is not set up here: a mark settles, and a deletion may say "skipped". Never
   * beside `entriesOf`, and never for a type that wrote once: its text would
   * then count as forgotten and still lie there. The move of an organisation
   * refuses it unless the migration map says "none" for every thing of this
   * type (tests/support/brain-after-move.ts).
   */
  neverWrote?: string;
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
 * May a text of this type lie in The Brain? Everybody who has to say whether
 * something is forgotten asks this and nothing else. `true` whenever nobody said
 * the opposite: no follower, no word, an empty word. Whoever writes now is heard
 * before his word.
 */
export const mayHaveWritten = (follower: BrainFollower | undefined): boolean =>
  follower === undefined ||
  follower.entriesOf !== undefined ||
  !follower.neverWrote?.trim();

/**
 * Not a thing: the row that stays for a few minutes when an organisation was
 * erased while a request to The Brain was on its way. It holds no other word.
 */
const ERASED = "erased_organisation";

/** The condition that leaves it out, for every query over the marks of things. */
export const MARKS_OF_THINGS = `object_type <> '${ERASED}'`;

/**
 * The next try of a mark The Brain answered with "kept": there is none. The next
 * change of the thing sets it due again. A date and not `infinity`, which a
 * client of the database cannot read.
 */
export const NEVER_AGAIN = "'9999-01-01'::timestamptz";

/**
 * The next try of a parked mark nothing can do by itself any more: the owner's
 * name was tried, or there is no owner. It stays counted as parked.
 */
export const NOT_BY_ITSELF = "'9998-01-01'::timestamptz";

/**
 * In `parked_reason`, although the mark is not parked: a deletion got `released`
 * or a `kept` without a warning, and the next try is made in the name of the
 * thing's owner. A new mark clears it.
 */
export const OWNER_NEXT = "OWNER_NEXT";

/**
 * Why a deletion happens, as a mark can carry it (contract 24z.23). `retention`
 * cannot stand on a mark: it erases nothing. `owner_deleted` needs the person
 * who decided, who is never kept in a mark, so it is no word a caller chooses:
 * the hooks set it, and the runner finds the person (brain-follow.ts).
 */
export type MarkReason = Exclude<ForgetReason, "owner_deleted" | "retention">;

export interface MarkOptions {
  /**
   * `source_forbids` when left out. A more exact word of an earlier mark stays.
   * `owner_deleted` is the weakest word: it stands only while nothing else was
   * asked for this mark, because The Brain may keep what it was said about, and
   * a circle that waited to get smaller would then stay as it was.
   */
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
            forget_reason = CASE WHEN EXCLUDED.forget_reason = 'owner_deleted' THEN m.forget_reason
                                 WHEN m.forget_reason IN ('source_forbids', 'owner_deleted') THEN EXCLUDED.forget_reason
                                 ELSE m.forget_reason END,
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

const SEPARATORS = ":#/";
const MIN_PREFIX = 3;

/** A start of addresses that cannot reach a neighbour: `note:1:` never `note:10:`, and never `note:`. */
function isOwnPrefix(prefix: string, id: string): boolean {
  const separates = (sign: string | undefined) =>
    sign !== undefined && SEPARATORS.includes(sign);
  if (id === "" || prefix.length < MIN_PREFIX || !separates(prefix.at(-1)))
    return false;
  for (let at = prefix.indexOf(id); at >= 0; at = prefix.indexOf(id, at + 1))
    if (
      (at === 0 || separates(prefix[at - 1])) &&
      separates(prefix[at + id.length])
    )
      return true;
  return false;
}

export interface ThingPrefixes {
  /** Only those that may be sent: a caller can never pass on one that reaches further. */
  prefixes: string[];
  /** The first one that was refused. Then nothing of this thing may count as forgotten. */
  badPrefix: string | null;
}

/** What the follower names for a thing right now, each start checked. */
export async function prefixesOfThing(
  sql: SqlExecutor,
  follower: BrainFollower | undefined,
  thing: { ref: ThingRef; target: MemoryObject | null },
): Promise<ThingPrefixes> {
  const named = [...new Set(await follower?.prefixesOf?.(sql, thing))];
  return {
    prefixes: named.filter((one) => isOwnPrefix(one, thing.ref.id)),
    badPrefix: named.find((one) => !isOwnPrefix(one, thing.ref.id)) ?? null,
  };
}

/**
 * A thing, what lies inside it, and everything its followers name with it,
 * always in one order, so two changes at once never wait for each other in a circle.
 */
async function linkedTo(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
): Promise<{ ref: ThingRef; follower: BrainFollower }[]> {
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
  return [...found]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, one]) => {
      const follower = followers[one.type];
      if (follower === undefined)
        throw new Error(
          `The type ${one.type} has no follower in src/lib/access/hooks.ts.`,
        );
      return { ref: one, follower };
    });
}

/**
 * The same, each with its addresses and the starts of addresses, read while the
 * rows still exist. For a deletion: the starts are asked for a place of nowhere.
 */
export async function withAddresses(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
): Promise<({ ref: ThingRef; addresses: string[] } & ThingPrefixes)[]> {
  const all: ({ ref: ThingRef; addresses: string[] } & ThingPrefixes)[] = [];
  for (const { ref: one, follower } of await linkedTo(sql, followers, ref))
    all.push({
      ref: one,
      addresses: await follower.addressesOf(sql, one),
      ...(await prefixesOfThing(sql, follower, { ref: one, target: null })),
    });
  return all;
}

/**
 * Marks a thing with everything its followers name with it, and says what that
 * was. `owner_deleted` is said about the thing itself alone: what goes with it is
 * a cascade, which nobody decided about (24z.23 d). Every other word goes to all.
 */
export async function markThing(
  sql: SqlExecutor,
  followers: Followers,
  ref: ThingRef,
  options: MarkOptions = {},
): Promise<ThingRef[]> {
  const all = await linkedTo(sql, followers, ref);
  for (const { ref: one, follower } of all)
    await markForBrain(
      sql,
      one,
      await follower.addressesOf(sql, one),
      options.reason === "owner_deleted" && keyOf(one) !== keyOf(ref)
        ? {}
        : options,
    );
  return all.map((one) => one.ref);
}

export interface MarkState {
  /**
   * `kept`: a person deleted the thing and The Brain still has it. That is its
   * answer, nobody asks again, and the page says so to the person. It ends when
   * the thing is erased for good (or an admin deletes the entry in The Brain,
   * of which this mark does not hear).
   */
  state: "waiting" | "parked" | "kept";
  /** Why it is parked or kept: `NOT_ALLOWED_TO_DELETE` = say "not deleted". */
  code: string | null;
  /**
   * How far a circle that got smaller is: `taken_away` = show the thing as not
   * in The Brain, `readers_pending` = narrowed, a new reader is not confirmed yet.
   */
  narrow: "taken_away" | "readers_pending" | null;
}

/**
 * What is still open for things of one type, by id. ONLY for ids the caller has
 * loaded for this person already: it asks no right. A thing that is not in the
 * map has nothing waiting. That never means "it is stored", and an unknown id or
 * one of another organisation looks the same.
 */
export async function brainMarkStates(
  sql: SqlExecutor,
  organisationId: string,
  type: AccessType,
  ids: readonly string[],
): Promise<ReadonlyMap<string, MarkState>> {
  if (ids.length === 0) return new Map();
  const rows = await sql.query<{
    id: string;
    code: string | null;
    narrow: MarkState["narrow"];
    kept: boolean;
  }>(
    `SELECT object_id AS id, parked_reason AS code, narrow_state AS narrow,
            next_try_at = ${NEVER_AGAIN} AS kept
       FROM brain_marks
      WHERE organisation_id = lower($1) AND object_type = $2 AND object_id = ANY($3::text[])
        AND ${MARKS_OF_THINGS}`,
    [organisationId, type, [...ids]],
  );
  return new Map(
    rows.map(({ id, code, narrow, kept }) => [
      id,
      {
        state: kept
          ? "kept"
          : code === null || code === OWNER_NEXT
            ? "waiting"
            : "parked",
        code,
        narrow,
      },
    ]),
  );
}

/** As long as this the person who clicked waits for The Brain. The rest is for the night. */
export const CLICK_WAITS_MS = 10_000;

export interface WaitOptions {
  /** Shorter than `CLICK_WAITS_MS` for a door with less time. 0 = the night takes it. */
  waitMs?: number;
}

/** Only downwards, and never below 0. Anything that is no number is left out. */
const waitOf = (waitMs: number | undefined): number =>
  waitMs === undefined || Number.isNaN(waitMs)
    ? CLICK_WAITS_MS
    : Math.min(Math.max(waitMs, 0), CLICK_WAITS_MS);

/**
 * One run for the organisation, for `afterCommit`. It answers in time, however
 * slow The Brain is. `first` = what somebody changed just now: it goes before
 * everything that waits already, for example the marks of a move.
 */
export async function followSoon(
  organisationId: string,
  options: WaitOptions & {
    deciders?: Deciders;
    first?: readonly ThingRef[];
  } = {},
): Promise<void> {
  const wait = waitOf(options.waitMs);
  if (wait === 0) return;
  const { followMarks } = await import("@/lib/access/brain-follow");
  const time = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // After the time is up nobody waits any more: the run ends with the mark it holds, and says so itself.
  const run = followMarks({
    organisationId,
    signal: time.signal,
    deciders: options.deciders,
    first: options.first,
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
      }, wait);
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
export function brainHooks(
  followers: Followers,
  options: WaitOptions = {},
): ThingHooks {
  // One of each for a transaction: the step after the commit is one for all its changes.
  const collected = new WeakMap<
    SqlExecutor,
    { deciders: Map<string, string>; first: Map<string, ThingRef> }
  >();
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
    const { deciders, first } = collected.get(sql) ?? {
      deciders: new Map<string, string>(),
      first: new Map<string, ThingRef>(),
    };
    collected.set(sql, { deciders, first });
    // He decided about what he clicked, not about what goes with it.
    if (userId !== null) deciders.set(keyOf(ref), userId);
    // The thing itself, then what is marked with it.
    for (const one of [ref, ...marked]) first.set(keyOf(one), one);
    afterCommit(sql, `brain:${ref.organisationId}`, () =>
      followSoon(ref.organisationId, {
        deciders,
        first: [...first.values()],
        waitMs: options.waitMs,
      }),
    );
  };
  const changed = (sql: SqlExecutor, ref: ThingRef) => follow(sql, ref);
  /** Only a person who clicked decided (24z.23 d): no job, run or company key. */
  const deleted = (sql: SqlExecutor, ref: ThingRef, by?: ChangeContext["by"]) =>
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

import "server-only";

import { randomUUID } from "node:crypto";

import {
  MARKS_OF_THINGS,
  NEVER_AGAIN,
  NOT_BY_ITSELF,
  OWNER_NEXT,
  followSoon,
  keyOf,
  markForBrain,
  mayHaveWritten,
  prefixesOfThing,
  type BrainEntry,
  type BrainFollower,
  type Deciders,
  type MarkReason,
  type ThingPrefixes,
} from "@/lib/access/brain-marks";
import { brainTargetOf, brainTargetOfAll } from "@/lib/access/brain-target";
import { withAccessTx } from "@/lib/access/executor";
import { brainFollowers } from "@/lib/access/hooks";
import { closedOrganisationIds, jobMayRun } from "@/lib/access/jobs-wait";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  BrainClientError,
  brainOnBehalfCredentials,
  createBrainClient,
  isBrainClientError,
  isForgetReason,
  isForgotten,
  retryAdvice,
  type BrainClient,
  type ForgetResult,
  type MemoryObject,
  type NarrowResult,
  type OnBehalfTokenSource,
} from "@/lib/brain-client";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import {
  fromPrisma,
  loadThing,
  type LoadedThing,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { readDoorConfig } from "@/lib/platform/door";
import { brain, brainConfigState, type ForgetWhy } from "@/lib/platform/memory";
import { createOnBehalfClient } from "@/lib/platform/on-behalf";
import type { JobOutcome } from "@/server/jobs/run-job";

/**
 * The runner behind the marks of brain-marks.ts (Dev #453, contract 24y.6): one
 * mark after the other, first forget, then write again for the circle of now.
 *
 * TWO KINDS OF FORGET (contract 24z.23 a). An address that is written again is a
 * circle that gets smaller, never a deletion: the client's `narrow` sends a
 * forget without a reason and then the whole new circle. An address that is
 * written no more is a deletion and names its reason. Only a 200 ends either.
 *
 * WHY NOTHING STAYS FOR THE OLD CIRCLE. A mark is worked on under a lease with a
 * token. Before EVERY request the lease is renewed, and only while the token and
 * the generation are still those of this run. So a list that changes in between,
 * a second runner and an erased organisation all stop this one before its next
 * request. A request that was already on its way is caught by the order: the mark
 * is still there, or was set anew, and the next run forgets before it writes.
 *
 * CLOSED WRITES are asked about at the same place, before every request, because
 * one mark can take minutes. Closed: nothing more is sent, and nothing is noted at
 * the mark. It waits as it was, its lease runs out by itself, and the next run
 * starts it from the beginning. Stopped between the two requests of a narrowing the
 * text is missing in The Brain until then, never open to the old circle.
 *
 * No caller names a brain. The Lab says what is worth knowing (`entriesOf`); the
 * place comes from the list, loaded here without a caller.
 */

/** Far longer than one request may take, so a lease never ends under a request. */
export const LEASE_MS = 5 * 60_000;
/** The end of one request with its token, whatever a Lab set in its memory door. */
export const REQUEST_LIMIT_MS = 30_000;
/** The same for a write, as the client counts it. */
const WRITE_LIMIT_MS = 10_000;

const HOUR_MS = 3_600_000;
/** What The Brain refused is asked again the next night: a raised budget heals by itself, the rest stays red. */
const PARKED_FOR_MS = 20 * HOUR_MS;
/** After so many failures the rest of the organisation waits for the next run: its budget, its key. */
const FAILURES_PER_ORGANISATION = 3;
/** After so many in a row, over all organisations, the run ends: nobody answers. */
const FAILURES_IN_A_ROW = 10;
/** Codes that say something about the way to The Brain, and nothing about one organisation or thing. */
const OF_THE_EDGE: readonly string[] = [
  "UNREACHABLE",
  "UNAUTHORIZED",
  "BRAIN_NOT_FOUND",
  "BAD_RESPONSE",
  "RATE_LIMITED",
  "NOT_CONFIGURED",
];
/** A 409 is a state of the company at The Brain: held, asked rarely, never refused for good. */
const CONFLICT_AGAIN_MS = 6 * HOUR_MS;
/** A reader who is not confirmed is asked for after 15 minutes, then hourly: after seven days somebody looks. */
const PENDING_TRIES = 7 * 24;
/** Refused or held for this one thing. The next thing of the same organisation may well pass. */
const ofOneThing = ({ parked, code, oneThing }: Failure) =>
  oneThing || (parked && code !== "USAGE_LIMIT_REACHED");

interface Mark {
  ref: ThingRef;
  sourceRefs: string[];
  generation: string;
  attempts: number;
  reason: string;
  /** This deletion is tried in the name of the thing's owner (`OWNER_NEXT`). */
  ownerTurn: boolean;
}

interface Row {
  organisation_id: string;
  object_type: string;
  object_id: string;
  source_refs: string[];
  generation: string;
  attempts: number;
  forget_reason: string;
  parked_reason: string | null;
}

const COLUMNS =
  "m.organisation_id, m.object_type, m.object_id, m.source_refs, m.generation::text AS generation, m.attempts, m.forget_reason, m.parked_reason";
const IS_MINE =
  "organisation_id = $1 AND object_type = $2 AND object_id = $3 AND lease_token = $4::uuid";

const markOf = (row: Row): Mark => ({
  ref: {
    organisationId: row.organisation_id,
    type: row.object_type,
    id: row.object_id,
  },
  sourceRefs: row.source_refs,
  generation: row.generation,
  attempts: row.attempts,
  reason: row.forget_reason,
  ownerTurn: row.parked_reason === OWNER_NEXT,
});

/** Every statement stands alone. The clock is the one of the database, moved by `now` in a test. */
class Marks {
  private readonly token = randomUUID();
  private readonly clock: string;
  private readonly sql: SqlExecutor = fromPrisma(db);

  constructor(now: Date | undefined) {
    const moved = now === undefined ? 0 : now.getTime() - Date.now();
    this.clock = `(clock_timestamp() + interval '${Math.round(moved)} milliseconds')`;
  }

  private in(ms: number): string {
    return `${this.clock} + interval '${Math.round(ms)} milliseconds'`;
  }

  private mine({ ref }: Mark): string[] {
    return [ref.organisationId, ref.type, ref.id, this.token];
  }

  /**
   * ONE mark: the lease of a whole batch could end before its last one is
   * reached. `only` = the mark of this thing or none: what holds a mark back (a
   * lease, its next try, closed writes) holds this one too.
   */
  async take(
    organisationId: string | null,
    without: readonly string[],
    only: ThingRef | null = null,
  ): Promise<Mark | null> {
    const [row] = await this.sql.query<Row>(
      `WITH picked AS MATERIALIZED (
         SELECT organisation_id, object_type, object_id FROM brain_marks
          WHERE next_try_at <= ${this.clock}
            AND (leased_until IS NULL OR leased_until < ${this.clock})
            AND ($1::text IS NULL OR organisation_id = $1)
            AND organisation_id <> ALL($2::text[])
            AND ($4::text IS NULL OR (object_type = $4 AND object_id = $5::text))
            AND ${MARKS_OF_THINGS}
          ORDER BY attempts, next_try_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE brain_marks AS m
          SET lease_token = $3::uuid, leased_until = ${this.in(LEASE_MS)}
         FROM picked AS p
        WHERE m.organisation_id = p.organisation_id AND m.object_type = p.object_type AND m.object_id = p.object_id
       RETURNING ${COLUMNS}`,
      [
        organisationId,
        [...without],
        this.token,
        only?.type ?? null,
        only?.id ?? null,
      ],
    );
    return row === undefined ? null : markOf(row);
  }

  /** The same mark as it is now, while the lease is still of this run. */
  async again(mark: Mark): Promise<Mark | null> {
    const [row] = await this.sql.query<Row>(
      `UPDATE brain_marks AS m SET leased_until = ${this.in(LEASE_MS)} WHERE ${IS_MINE} RETURNING ${COLUMNS}`,
      this.mine(mark),
    );
    return row === undefined ? null : markOf(row);
  }

  /** `false` = the thing changed, somebody else holds the mark, or the organisation is gone: send nothing. */
  async renew(mark: Mark): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE brain_marks SET leased_until = ${this.in(LEASE_MS)} WHERE ${IS_MINE} AND generation = $5::bigint RETURNING 1`,
      [...this.mine(mark), mark.generation],
    );
    return rows.length > 0;
  }

  async finish(mark: Mark): Promise<boolean> {
    const rows = await this.sql.query(
      `DELETE FROM brain_marks WHERE ${IS_MINE} AND generation = $5::bigint RETURNING 1`,
      [...this.mine(mark), mark.generation],
    );
    return rows.length > 0;
  }

  /** `false` = there is something newer to do for this thing already. */
  async later(mark: Mark, failure: Failure): Promise<boolean> {
    // A request nobody answered may still arrive. The lease stays until it cannot
    // any more, so nobody forgets or writes too early, and an erased organisation is told.
    const lease = failure.mayArrive
      ? ""
      : ", lease_token = NULL, leased_until = NULL";
    const next = failure.kept
      ? NEVER_AGAIN
      : failure.stuck
        ? NOT_BY_ITSELF
        : this.in(failure.delayMs);
    const word =
      failure.parked || failure.kept
        ? failure.code
        : // A try that went wrong on the owner's turn stays the owner's turn.
          failure.code === OWNER_NEXT || mark.ownerTurn
          ? OWNER_NEXT
          : null;
    const rows = await this.sql.query(
      `UPDATE brain_marks
          SET attempts = attempts + 1, next_try_at = ${next}, parked_reason = $6,
              narrow_state = COALESCE($7, narrow_state)${lease}
        WHERE ${IS_MINE} AND generation = $5::bigint RETURNING 1`,
      [...this.mine(mark), mark.generation, word, failure.narrowState],
    );
    return rows.length > 0;
  }

  async free(mark: Mark): Promise<void> {
    await this.sql.query(
      `UPDATE brain_marks SET lease_token = NULL, leased_until = NULL WHERE ${IS_MINE} RETURNING 1`,
      this.mine(mark),
    );
  }

  async left(organisationId: string | null): Promise<{
    waiting: number;
    parked: number;
    kept?: number;
    unsettled?: number;
  }> {
    const [{ kept, unsettled, ...open }] = await this.sql.query<{
      waiting: number;
      parked: number;
      kept: number;
      unsettled: number;
    }>(
      `SELECT count(*) FILTER (WHERE parked_reason IS NULL OR parked_reason = '${OWNER_NEXT}')::int AS waiting,
              count(*) FILTER (WHERE parked_reason <> '${OWNER_NEXT}' AND next_try_at < ${NEVER_AGAIN})::int AS parked,
              count(*) FILTER (WHERE next_try_at = ${NEVER_AGAIN})::int AS kept,
              count(*) FILTER (WHERE next_try_at = ${NOT_BY_ITSELF})::int AS unsettled
         FROM brain_marks WHERE ($1::text IS NULL OR organisation_id = $1) AND ${MARKS_OF_THINGS}`,
      [organisationId],
    );
    return {
      ...open,
      ...(kept > 0 ? { kept } : {}),
      ...(unsettled > 0 ? { unsettled } : {}),
    };
  }
}

/** Why a mark stays. `code` goes into the log and the row: a word, never a content. */
class Failure extends Error {
  /** How far a circle that got smaller is, while it is not through (24z.26). */
  narrowState: "taken_away" | "readers_pending" | null = null;
  /** Says something about this thing alone, although it is not parked. */
  oneThing = false;
  /** Waits for somebody at The Brain: not counted as a try that went wrong. */
  quiet = false;
  /** An answer, not a failure: the mark stays and is never sent again. */
  kept = false;
  /** Waits for the store of the company: quiet, but the night is not complete. */
  held = false;
  /** Parked, and nothing the runner can do by itself is left: not sent again. */
  stuck = false;

  constructor(
    readonly step: "forget" | "write" | "read",
    readonly code: string,
    readonly delayMs: number,
    readonly parked: boolean,
    readonly address: string | null = null,
    readonly mayArrive = false,
  ) {
    super(code);
  }
}

/**
 * One mark, several addresses: what has to be tried again goes before what the
 * owner's name could not end, that before the owner's turn, that before "kept".
 */
const rankOf = (open: { kept: boolean; stuck: boolean; code: string }) =>
  open.kept ? 0 : open.code === OWNER_NEXT ? 1 : open.stuck ? 2 : 3;
const STUCK = { kept: false, stuck: true, code: "" };

/** The mark is not of this run any more, or not in the state it read. */
class Moved extends Error {}

/** The writes of the organisation were closed while this mark was worked on. */
class Paused extends Error {}

/** States of The Brain that end by themselves: the store of the company is moving, or nobody can tell which one it is. */
const STORE_STATES: readonly string[] = [
  "STORE_MIGRATING",
  "STORE_MODE_UNKNOWN",
];
/** Waited for in the same way: nothing is wrong, and nothing irreversible may follow from it. */
const WAITED_FOR: readonly string[] = ["READER_NOT_CONFIRMED", ...STORE_STATES];

/** Asked again after 15 minutes, then hourly. After seven days somebody looks. */
function waitedFor(
  step: "forget" | "write" | "read",
  code: string,
  mark: Mark,
  address: string | null,
  mayArrive = false,
): Failure {
  const failure = new Failure(
    step,
    code,
    mark.attempts > 0 ? HOUR_MS : HOUR_MS / 4,
    mark.attempts >= PENDING_TRIES,
    address,
    mayArrive,
  );
  failure.oneThing = true;
  failure.quiet = !failure.parked;
  failure.held = STORE_STATES.includes(code) && !failure.parked;
  return failure;
}

function failureOf(
  step: "forget" | "write" | "read",
  error: unknown,
  mark: Mark,
  address: string | null,
  mayArrive = false,
): Failure {
  if (error instanceof Failure) return error;
  const word = isBrainClientError(error) ? error.serverCode : null;
  if (word !== null && STORE_STATES.includes(word))
    return waitedFor(step, word, mark, address, mayArrive);
  const advice = retryAdvice(error, mark.attempts);
  const code = isBrainClientError(error)
    ? error.code
    : error instanceof Error && /^\w+$/.test(error.name)
      ? error.name
      : "UNKNOWN";
  const conflict = isBrainClientError(error) && error.status === 409;
  const parked =
    !conflict && (advice.action === "park" || advice.action === "drop");
  const delayMs = parked
    ? PARKED_FOR_MS
    : conflict
      ? CONFLICT_AGAIN_MS
      : advice.action === "edge_broken"
        ? HOUR_MS
        : (advice.delayMs ?? HOUR_MS);
  return new Failure(step, code, delayMs, parked, address, mayArrive);
}

/** A Lab may set any time limit in its memory door. This one is well below the lease. */
async function inTime<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new BrainClientError(
                "UNREACHABLE",
                "The Brain did not answer in time.",
              ),
            ),
          REQUEST_LIMIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let tokens: { key: string; source: OnBehalfTokenSource } | null = null;

function tokenSource(): OnBehalfTokenSource {
  const door = readDoorConfig();
  if (door === null)
    throw new BrainClientError("UNREACHABLE", "There is no platform door.");
  const key = JSON.stringify([door.baseUrl, door.apiKey]);
  if (tokens?.key !== key)
    tokens = {
      key,
      source: createOnBehalfClient({
        platformApiUrl: door.baseUrl,
        apiKey: door.apiKey,
      }),
    };
  return tokens.source;
}

/** Whatever a Lab puts there against the types: the place, the writer and the readers before are not its choice. */
function saidBy(entry: BrainEntry) {
  const { source, target, readers, readersMode, dryRun, ...said } =
    entry as BrainEntry & {
      target?: unknown;
      readers?: unknown;
      readersMode?: unknown;
    };
  void source;
  void target;
  // Who reads is said by the list alone (24z.21 e): an entry never names a reader.
  void readers;
  void readersMode;
  // A write that stores nothing would end the mark without an entry.
  void dryRun;
  return said;
}

/**
 * A client for what is written. The lease is renewed before EVERY request, also
 * between the two of a narrowing: what stops it is kept in `stopped`, because
 * the client turns a throw of `fetch` into an answer that never came.
 */
function writingDoor(baseUrl: string, holds: () => Promise<void>) {
  const state: { written: boolean; stopped: unknown } = {
    written: false,
    stopped: null,
  };
  const client = createBrainClient({
    baseUrl,
    productKey: LAB_KEY,
    credentials: brainOnBehalfCredentials(tokenSource()),
    timeoutMs: WRITE_LIMIT_MS,
    fetch: async (address, init) => {
      try {
        await holds();
      } catch (error) {
        state.stopped = error;
        throw error;
      }
      if (String(address).endsWith("/remember")) state.written = true;
      return fetch(address, init);
    },
  });
  return { client, state };
}

/** A write that left and got no answer may still arrive. */
const mayStillArrive = (written: boolean, error: unknown) =>
  written &&
  !(
    isBrainClientError(error) &&
    !["UNREACHABLE", "BAD_RESPONSE"].includes(error.code)
  );

/**
 * The same for a forget: one that arrives late would delete what a later run
 * wrote. A 500 or 503 is an answer of The Brain, so nothing is on its way any more.
 * A time-out, a broken line and what only the edge says (502, 504, 52x) are none.
 * A refused token has no status either, but it carries a word: nothing left then.
 */
const forgetMayArrive = (error: unknown): boolean =>
  !isBrainClientError(error) ||
  (error.code === "UNREACHABLE" &&
    (error.status === 0
      ? error.serverCode === null
      : error.status === 502 ||
        error.status === 504 ||
        (error.status >= 520 && error.status <= 529)));

/** What an answer of a write may say and still be done (24z.26 a). */
const DONE_WARNINGS = ["READER_NOT_ACTIVE", "DECIDER_NOT_CONFIRMED"];

/** `<CODE>:<principal>`: the code stands before the first colon. A code nobody knows is not done. */
function notDone(
  warnings: readonly string[] | undefined,
  mark: Mark,
  address: string,
): Failure | null {
  const codes = (warnings ?? [])
    .map((warning) => warning.split(":")[0])
    .filter((code) => !DONE_WARNINGS.includes(code));
  if (codes.length === 0) return null;
  const unknown = codes.find((code) => !WAITED_FOR.includes(code));
  if (unknown === undefined) {
    const state = codes.find((code) => STORE_STATES.includes(code));
    const failure = waitedFor("write", state ?? codes[0], mark, address);
    // Only the word about a reader says that the circle already got smaller.
    if (state === undefined) failure.narrowState = "readers_pending";
    return failure;
  }
  const failure = new Failure(
    "write",
    /^\w{1,60}$/.test(unknown) ? unknown : "UNKNOWN_WARNING",
    HOUR_MS,
    false,
    address,
  );
  failure.oneThing = true;
  return failure;
}

/**
 * One write. The circle named is the WHOLE circle of this address, never one
 * more: `readersMode: "replace"` goes with every write (the store of today does
 * not know the word and skips it, which is why the forget comes first). It is set
 * here instead of in the memory door of the Lab, so none can miss it, and an entry
 * that names a mode itself is not heard: the reason of the follower alone decides.
 */
async function write(
  door: ReturnType<typeof writingDoor>,
  mark: Mark,
  entry: BrainEntry,
  object: MemoryObject,
  adds: boolean,
): Promise<void> {
  door.state.written = false;
  let warnings: string[] | undefined;
  try {
    ({ warnings } = await inTime(
      door.client.remember(
        { organisationId: mark.ref.organisationId },
        {
          ...saidBy(entry),
          object,
          ...(adds ? {} : { readersMode: "replace" as const }),
        },
      ),
    ));
  } catch (error) {
    if (door.state.stopped !== null) throw door.state.stopped;
    throw failureOf(
      "write",
      error,
      mark,
      entry.sourceRef,
      mayStillArrive(door.state.written, error),
    );
  }
  const open = adds ? null : notDone(warnings, mark, entry.sourceRef);
  if (open !== null) throw open;
}

/** The reason a deletion names when the mark carries none that holds for it (24z.23). */
const PLAIN: ForgetWhy = { reason: "source_forbids" };
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A parked mark that only a person, or the next change of the thing, moves on. */
function leftOpen(code: string, address: string | null): Failure {
  const failure = new Failure("forget", code, 0, true, address);
  failure.stuck = failure.quiet = failure.oneThing = true;
  return failure;
}

interface Why {
  why: ForgetWhy;
  /** `why` names the thing's owner, after the person who deleted got no full answer. */
  ownerTurn?: boolean;
  /** No row of the thing was found: nothing can bring it back, so nothing may be kept of it. */
  rowGone: boolean;
  /** The row could not be read. The mark stays open until somebody can tell whether it is gone. */
  unread?: unknown;
}

/**
 * Who owns the thing, by the rule of the shared package: one inside another that
 * has no owner and no place of its own belongs to the owner of the one around it.
 * `null` = nobody.
 */
const ownerOf = ({ thing, parent }: LoadedThing): string | null =>
  (thing.ownerUserId === null && thing.managedBy === null && parent !== null
    ? parent
    : thing
  ).ownerUserId;

/**
 * The word of the mark, checked against the thing as it is now. `owner_deleted`
 * names who deleted: the person of the write while this process knows him, else
 * whoever put the thing into the trash. A mark keeps no person. What merely lies
 * in a deleted thing was not decided about. `leaver_private` is only for what is
 * gone for certain.
 */
async function whyForget(mark: Mark, deciders?: Deciders): Promise<Why> {
  const word = mark.reason;
  if (word !== "owner_deleted" && word !== "leaver_private")
    return {
      why:
        isForgetReason(word) && word !== "retention"
          ? { reason: word as MarkReason }
          : PLAIN,
      rowGone: false,
    };
  // `undefined` = nobody can tell whether the thing is still there.
  let loaded;
  let unread: unknown;
  if (Object.hasOwn(accessRegistry.types, mark.ref.type))
    try {
      loaded = await withAccessTx((sql) =>
        loadThing(sql, accessRegistry, mark.ref),
      );
    } catch (error) {
      unread = error;
      // The deletion goes out all the same, with the word that fits every case.
      console.error(
        `[memory] reason=unread source=${LAB_KEY} organisation=${mark.ref.organisationId} ref=${mark.ref.type}:${mark.ref.id} code=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  if (word === "leaver_private")
    return {
      why: loaded === null ? { reason: word } : PLAIN,
      rowGone: false,
      unread,
    };
  if (loaded && !loaded.thing.deletedAt) return { why: PLAIN, rowGone: false };
  if (mark.ownerTurn) {
    // Only in the trash: `source_forbids` would erase it for good, so nothing falls back to it.
    if (unread !== undefined) throw failureOf("read", unread, mark, null);
    if (loaded) {
      // Who owns it now: a hand-over has put the successor here.
      const owner = ownerOf(loaded);
      if (!owner || !UUID.test(owner)) throw leftOpen("NO_OWNER", null);
      return {
        why: { reason: word, decidedByUserId: owner },
        rowGone: false,
        ownerTurn: true,
      };
    }
  }
  // With a date the owner decided: they started the 30 days, or confirmed what somebody else put
  // there, also while a run for that person is under way. `deletedBy` and `deciders` may still name
  // them, and The Brain may refuse them. A thing of a place has no owner person: then they stay.
  const thing = loaded?.thing;
  const by =
    (thing?.deletedBy && thing.purgeAfter ? ownerOf(loaded!) : null) ??
    deciders?.get(keyOf(mark.ref)) ??
    thing?.deletedBy;
  return {
    why: by && UUID.test(by) ? { reason: word, decidedByUserId: by } : PLAIN,
    // A row that could not be read may still lie in the trash.
    rowGone: !loaded && unread === undefined,
    unread,
  };
}

/**
 * What the answer to a deletion says is still there. Only a 200 gets here.
 * THE RULE: done only when The Brain serves the knowledge of this address to
 * nobody the rules of the Lab exclude. `released` means that this one person no
 * longer reads it, not that the others do not.
 */
function notErased(
  result: ForgetResult,
  { why, ownerTurn = false }: Why,
  mark: Mark,
  address: string,
): Failure | null {
  const state = result.warnings?.find((code) => STORE_STATES.includes(code));
  if (state !== undefined) return waitedFor("forget", state, mark, address);
  if (result.warnings?.includes("WAITING_FOR_PLATFORM")) {
    const waiting = new Failure(
      "forget",
      "WAITING_FOR_PLATFORM",
      HOUR_MS,
      false,
      address,
    );
    waiting.oneThing = true;
    return waiting;
  }
  const released = result.released ?? 0;
  // With the decider's word any `released` leaves others reading. The owner's
  // own deletion, and every other word, ends what it says it deleted.
  const stillRead =
    released > 0 &&
    (result.deleted === 0 || (why.reason === "owner_deleted" && !ownerTurn));
  if (isForgotten(result) && !stillRead) return null;
  const codes = (result.warnings ?? []).filter(
    (warning) => warning !== "finished_after_switch",
  );
  if (
    why.reason !== "owner_deleted" ||
    !codes.every((code) => code === "NOT_ALLOWED_TO_DELETE")
  )
    return new Failure("forget", "KEPT", PARKED_FOR_MS, true, address);
  // The owner was the last one to ask.
  if (ownerTurn)
    return leftOpen(
      codes[0] ?? ((result.kept ?? 0) > 0 ? "KEPT" : "RELEASED"),
      address,
    );
  // This person may not delete there: The Brain decided, and asking again as him
  // changes nothing. Never a finished deletion.
  if (codes.length > 0) {
    const answer = new Failure("forget", codes[0], 0, false, address);
    answer.kept = answer.quiet = answer.oneThing = true;
    return answer;
  }
  // Nobody decided that it may stay: he is no member any more, the text was
  // written anew, or only his own access ended. The owner's name tries next.
  const next = new Failure("forget", OWNER_NEXT, HOUR_MS, false, address);
  next.quiet = next.oneThing = true;
  return next;
}

/** One address, or everything under a start of addresses. */
type Gone = { sourceRef: string } | { sourceRefPrefix: string };

/** A deletion: it names its reason and ends only with an answer. */
async function erase(
  client: BrainClient,
  mark: Mark,
  what: Gone,
  why: Why,
): Promise<Failure | null> {
  const address = "sourceRef" in what ? what.sourceRef : what.sourceRefPrefix;
  try {
    const result = await inTime(
      client.forget(
        { organisationId: mark.ref.organisationId },
        { ...what, ...why.why },
      ),
    );
    return notErased(result, why, mark, address);
  } catch (error) {
    throw failureOf("forget", error, mark, address, forgetMayArrive(error));
  }
}

/**
 * One deletion, from the renewed lease on. The Brain may keep an entry for a
 * person who deletes (his trash there, or only his access ends), and what already
 * lies in that trash it does not report at all. So where the row is gone for good
 * the first answer proves nothing: nothing here could ever ask again, so it is
 * ALWAYS asked at once as what it then is, a source that is not there any more.
 */
async function remove(
  client: BrainClient,
  mark: Mark,
  what: Gone,
  why: Why,
  holds: () => Promise<void>,
): Promise<Failure | null> {
  await holds();
  const open = await erase(client, mark, what, why);
  // Kept or released is an answer about this person only; anything else failed.
  const answered = open === null || open.kept || open.code === OWNER_NEXT;
  if (!answered || !why.rowGone || why.why.reason !== "owner_deleted")
    return open;
  await holds();
  return erase(client, mark, what, { why: PLAIN, rowGone: true });
}

/**
 * The circle of one address gets smaller, or stays: never a deletion (24z.23 a).
 * The client forgets without a reason and writes the whole new circle.
 */
async function narrow(
  door: ReturnType<typeof writingDoor>,
  mark: Mark,
  entry: BrainEntry,
  object: MemoryObject,
  unsent: () => Promise<void>,
): Promise<void> {
  const address = entry.sourceRef;
  door.state.written = false;
  // Which of the two requests was the last to leave.
  const mayArrive = (error: unknown) =>
    door.state.written ? mayStillArrive(true, error) : forgetMayArrive(error);
  let result: NarrowResult;
  try {
    result = await inTime(
      door.client.narrow(
        { organisationId: mark.ref.organisationId },
        { ...saidBy(entry), object },
      ),
    );
  } catch (error) {
    // Nothing was sent, or nobody answered in time. What cannot be written takes the old entry away.
    if (isBrainClientError(error) && error.code === "VALIDATION")
      await unsent();
    throw failureOf("write", error, mark, address, mayArrive(error));
  }
  if (door.state.stopped !== null) throw door.state.stopped;
  if (result.error !== null) {
    const failure = failureOf(
      result.forgotten === null ? "forget" : "write",
      result.error,
      mark,
      address,
      mayArrive(result.error),
    );
    if (result.state === "taken_away") failure.narrowState = "taken_away";
    throw failure;
  }
  if (result.state === "narrowed") return;
  const open = notDone(result.warnings, mark, address);
  if (open !== null) throw open;
  // An answer the client could not read.
  const unread = new Failure("write", "UNCONFIRMED", HOUR_MS, false, address);
  unread.oneThing = true;
  throw unread;
}

/** Where the thing belongs right now. `null` = nowhere: it is gone, hidden, or nobody's. */
async function targetOf(
  sql: SqlExecutor,
  ref: ThingRef,
  follower: BrainFollower | undefined,
): Promise<MemoryObject | null> {
  if (Object.hasOwn(accessRegistry.types, ref.type)) {
    const loaded = await loadThing(sql, accessRegistry, ref);
    return loaded === null ? null : brainTargetOf(loaded.thing, loaded.parent);
  }
  const sources = [];
  for (const one of (await follower?.madeFrom?.(sql, ref)) ?? [])
    sources.push(
      one === null || one.organisationId !== ref.organisationId
        ? null
        : await loadThing(sql, accessRegistry, one),
    );
  return brainTargetOfAll(sources);
}

/** What is to be written, all of it checked before the first request. */
async function whatToWrite(
  mark: Mark,
  follower: BrainFollower | undefined,
): Promise<{ object: MemoryObject; entries: BrainEntry[] } | null> {
  const entriesOf = follower?.entriesOf;
  if (follower === undefined || entriesOf === undefined) return null;
  return withAccessTx(async (sql) => {
    const object = await targetOf(sql, mark.ref, follower);
    if (object === null) return null;
    const entries = await entriesOf(sql, { ref: mark.ref, target: object });
    const own = new Set([
      ...mark.sourceRefs,
      ...(await follower.addressesOf(sql, mark.ref)),
    ]);
    const foreign = entries.find(({ sourceRef }) => !own.has(sourceRef));
    // The text of a part with a narrower list would go out in the circle of this thing.
    if (foreign !== undefined)
      throw new Failure(
        "write",
        "FOREIGN_ADDRESS",
        PARKED_FOR_MS,
        true,
        foreign.sourceRef,
      );
    return { object, entries };
  });
}

/** The starts of addresses the follower names for the place of now. Asked again in every round. */
async function prefixesNow(
  mark: Mark,
  follower: BrainFollower | undefined,
): Promise<ThingPrefixes> {
  if (follower?.prefixesOf === undefined)
    return { prefixes: [], badPrefix: null };
  return withAccessTx(async (sql) =>
    prefixesOfThing(sql, follower, {
      ref: mark.ref,
      target: await targetOf(sql, mark.ref, follower),
    }),
  );
}

async function workOn(
  marks: Marks,
  mark: Mark,
  deciders?: Deciders,
): Promise<void> {
  const follower: BrainFollower | undefined = brainFollowers[mark.ref.type];
  const config = brainConfigState();
  const client = config.state === "ok" ? brain() : null;
  if (config.state !== "ok" || client === null) {
    // Nothing was ever written through such a setting. But a setting can get lost, and what an
    // earlier version wrote still lies there: only a type that never wrote is done (24z.22 s).
    if (!mayHaveWritten(follower)) return;
    throw new Failure("forget", "NOT_CONFIGURED", HOUR_MS, false);
  }
  const holds = async () => {
    if (!(await jobMayRun(mark.ref.organisationId))) throw new Paused();
    if (!(await marks.renew(mark))) throw new Moved();
  };

  const today =
    follower === undefined
      ? []
      : await withAccessTx((sql) => follower.addressesOf(sql, mark.ref)).catch(
          (error: unknown) => {
            throw failureOf("read", error, mark, null);
          },
        );

  // Read first: what is written again is narrowed, only the rest is deleted. A
  // read that fails deletes everything all the same, and then says so.
  let unread: Failure | null = null;
  const now = await whatToWrite(mark, follower).catch((error: unknown) => {
    unread = failureOf("read", error, mark, null);
    return null;
  });
  const adds = follower?.addsReadersBecause !== undefined;
  const byAddress = new Map<string, BrainEntry[]>();
  if (now !== null && !adds)
    for (const entry of now.entries)
      byAddress.set(entry.sourceRef, [
        ...(byAddress.get(entry.sourceRef) ?? []),
        entry,
      ]);

  const starts = await prefixesNow(mark, follower).catch((error: unknown) => {
    unread ??= failureOf("read", error, mark, null);
    return null;
  });
  // Before the first request: a start that reaches further than the thing would delete a neighbour.
  if (starts !== null && starts.badPrefix !== null)
    throw new Failure(
      "forget",
      "BAD_PREFIX",
      PARKED_FOR_MS,
      true,
      starts.badPrefix || null,
    );

  // The starts go first, so nothing that is written again is taken away after it.
  const gone: Gone[] = [
    ...(starts?.prefixes ?? []).map((sourceRefPrefix) => ({ sourceRefPrefix })),
    ...[...new Set([...mark.sourceRefs, ...today])]
      .filter((sourceRef) => !byAddress.has(sourceRef))
      .map((sourceRef) => ({ sourceRef })),
  ];
  const why = await whyForget(mark, deciders);
  // Unread, the row may be gone for good and `source_forbids` still owed: never done, never kept.
  if (why.unread !== undefined)
    unread ??= failureOf("read", why.unread, mark, null);
  let kept: Failure | null = null;
  for (const what of gone) {
    const open = await remove(client, mark, what, why, holds);
    if (open !== null && (kept === null || rankOf(open) > rankOf(kept)))
      kept = open;
  }
  // A kept entry holds every later write of this thing, also the narrowing one.
  if (kept !== null && rankOf(kept) >= rankOf(STUCK)) throw kept;
  if (unread !== null) throw unread;
  if (kept !== null) throw kept;
  if (now === null) return;

  const door = writingDoor(config.baseUrl, holds);
  if (adds) {
    for (const entry of now.entries)
      await write(door, mark, entry, now.object, true);
    return;
  }
  for (const [sourceRef, [first, ...more]] of byAddress) {
    await narrow(door, mark, first, now.object, async () => {
      const open = await remove(client, mark, { sourceRef }, why, holds);
      if (open !== null) throw open;
    });
    for (const entry of more) await write(door, mark, entry, now.object, false);
  }
}

function report({ ref }: Mark, { step, code, address, kept }: Failure): void {
  // Ids and codes only, never a title or a text.
  console.error(
    `[memory] ${step} ${kept ? "kept" : "failed"} source=${LAB_KEY} organisation=${ref.organisationId} ref=${address ?? `${ref.type}:${ref.id}`} code=${code}`,
  );
}

/** `paused` = the writes were closed meanwhile: neither done nor a try that went wrong. */
type End = "done" | "gone" | "paused" | Failure;

async function handle(
  marks: Marks,
  first: Mark,
  deciders?: Deciders,
): Promise<End> {
  let mark: Mark | null = first;
  // Asked after every wait for The Brain, before anything is noted at the mark.
  const paused = async () => !(await jobMayRun(first.ref.organisationId));
  // A thing somebody changes all the time goes back into the queue in between.
  for (let round = 0; mark !== null && round < 5; round += 1) {
    try {
      await workOn(marks, mark, deciders);
      if (await paused()) return "paused";
      if (await marks.finish(mark)) return "done";
    } catch (error) {
      if (error instanceof Paused) return "paused";
      if (error instanceof Failure) {
        report(mark, error);
        if (await paused()) return "paused";
        if (await marks.later(mark, error)) return error;
        // Changed meanwhile, but a request of before may still arrive: not now.
        if (error.mayArrive) return error;
      } else if (!(error instanceof Moved)) {
        await marks.free(mark);
        throw error;
      }
    }
    mark = await marks.again(mark);
  }
  if (mark !== null) await marks.free(mark);
  return "gone";
}

export interface FollowOutcome {
  /** Marks that are settled: forgotten, and written again where there is something to say. */
  done: number;
  /** Marks that are still there and will be tried again, also those of closed organisations. */
  waiting: number;
  /** Marks The Brain, or the check here, refused. Somebody has to look. */
  parked: number;
  /** Deleted by a person and kept by The Brain: neither done nor open. Left out when 0. */
  kept?: number;
  /** Of `parked`: the owner's name did not end it, or there is no owner. Left out when 0. */
  unsettled?: number;
  /** How many tries of this run went wrong. After several in a row it stops: more than 0 = not complete. */
  failed: number;
  /** Marks this run found waiting for the store of their company: more than 0 = not complete. Left out when 0. */
  held?: number;
}

/**
 * Works through what is due. Without an organisation: all of them, for the night.
 * An organisation whose writes are closed waits (jobs-wait.ts). It throws only
 * when the database does not answer.
 */
export async function followMarks(
  options: {
    limit?: number;
    organisationId?: string;
    now?: Date;
    /** No new mark after this; the one in hand comes to its end. */
    signal?: AbortSignal;
    /** Who deleted, known right after the write (brain-marks.ts). */
    deciders?: Deciders;
    /** What somebody changed just now, in this order; then the rest by tries and time (24z.22 s). */
    first?: readonly ThingRef[];
  } = {},
): Promise<FollowOutcome> {
  const organisationId = options.organisationId?.toLowerCase() ?? null;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const marks = new Marks(options.now);
  const failures = new Map<string, number>();
  let inARow = 0;
  const count = { done: 0, failed: 0 };
  let held = 0;
  // Each goes ahead once. One that somebody changes all the time then waits like every other.
  const ahead = (options.first ?? [])
    .map((ref) => ({ ...ref, organisationId: ref.organisationId.toLowerCase() }))
    .filter(
      (ref) => organisationId === null || ref.organisationId === organisationId,
    );

  for (let taken = 0; taken < limit; ) {
    if (options.signal?.aborted === true || inARow >= FAILURES_IN_A_ROW) break;
    const tired = [...failures]
      .filter(([, many]) => many >= FAILURES_PER_ORGANISATION)
      .map(([id]) => id);
    const next = ahead.shift() ?? null;
    const mark = await marks.take(
      next?.organisationId ?? organisationId,
      [...(await closedOrganisationIds()), ...tired],
      next,
    );
    if (mark === null) {
      if (next === null) break;
      continue;
    }
    taken += 1;
    const end = await handle(marks, mark, options.deciders);
    if (end === "done") {
      count.done += 1;
      failures.delete(mark.ref.organisationId);
      inARow = 0;
    } else if (end !== "gone" && end !== "paused") {
      if (!end.quiet) count.failed += 1;
      if (end.held) held += 1;
      if (!ofOneThing(end))
        failures.set(
          mark.ref.organisationId,
          (failures.get(mark.ref.organisationId) ?? 0) + 1,
        );
      inARow = OF_THE_EDGE.includes(end.code) ? inARow + 1 : 0;
    }
  }
  return {
    ...count,
    ...(held > 0 ? { held } : {}),
    ...(await marks.left(organisationId)),
  };
}

/**
 * The marks of an organisation behind which nothing is any more: the thing of
 * this Lab, or one of those something was made from, is erased. Of every type
 * that writes or may have written; one that never wrote has no text in The Brain.
 */
async function marksOfErased(
  sql: SqlExecutor,
  organisationId: string,
): Promise<ThingRef[]> {
  const found: ThingRef[] = [];
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const [type, follower] of Object.entries(brainFollowers)) {
    if (!mayHaveWritten(follower)) continue;
    const declared = Object.hasOwn(accessRegistry.types, type)
      ? accessRegistry.types[type as AccessType]
      : null;
    const id =
      declared?.idType === "uuid" ? "m.object_id::uuid" : "m.object_id";
    const rows = await sql.query<{ id: string }>(
      `SELECT m.object_id AS id FROM brain_marks AS m
        WHERE m.organisation_id = $1 AND m.object_type = $2${
          declared === null
            ? ""
            : ` AND NOT EXISTS (SELECT 1 FROM ${quoted(declared.table)} AS t WHERE t.${quoted(declared.columns.id)} = ${id})`
        }`,
      [organisationId, type],
    );
    for (const row of rows) {
      const ref = { type, id: row.id, organisationId };
      if (declared === null && !(await madeFromErased(sql, ref, follower)))
        continue;
      found.push(ref);
    }
  }
  return found;
}

async function madeFromErased(
  sql: SqlExecutor,
  ref: ThingRef,
  follower: BrainFollower,
): Promise<boolean> {
  for (const one of (await follower.madeFrom?.(sql, ref)) ?? [])
    if (one === null || (await loadThing(sql, accessRegistry, one)) === null)
      return true;
  return false;
}

/**
 * For an erasure that has to say whether it is finished: works off the marks of
 * what is gone, and `also`, right now, and answers how many are still there. More
 * than 0 = the text may still lie in The Brain, or a write of a run that holds a
 * mark may still arrive. Asked again later it finds them by the marks alone,
 * because the rows are gone. They go before everything else that waits, so an
 * erasure right after a move is not "not finished" because of the move.
 */
export async function forgetErased(
  organisationId: string,
  also: readonly ThingRef[] = [],
): Promise<number> {
  const org = organisationId.toLowerCase();
  const sql = fromPrisma(db);
  // Due now, also one that failed a moment ago and would wait for its next try.
  const erased = await marksOfErased(sql, org);
  for (const ref of erased) {
    // Closed meanwhile: each has its mark since its row went, so it still counts as open below.
    if (!(await jobMayRun(org))) break;
    await markForBrain(sql, ref, []);
  }
  await followSoon(org, { first: [...erased, ...also] });
  const open = new Set(
    (await marksOfErased(sql, org)).map(({ type, id }) => `${type}\n${id}`),
  );
  for (const { type, id } of also) {
    if (!mayHaveWritten(brainFollowers[type])) continue;
    const rows = await sql.query(
      `SELECT 1 FROM brain_marks WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3`,
      [org, type, id],
    );
    if (rows.length > 0) open.add(`${type}\n${id}`);
  }
  return open.size;
}

/**
 * Nightly, after the purge, so that what went for good is forgotten in the same
 * night (access-jobs.ts). A mark that is parked keeps it "not complete" every
 * night until the cause is gone. A closed organisation that waits does not.
 */
export async function brainFollowJob(now: Date): Promise<JobOutcome> {
  const counts = { ...(await followMarks({ now })) };
  // What the owner's name could not end either waits for a person, like a held store.
  const unsettled = counts.unsettled ?? 0;
  if (counts.parked > unsettled)
    return { counts, complete: false, reason: "marks_parked" };
  if (counts.failed > 0)
    return { counts, complete: false, reason: "marks_failed" };
  if ((counts.held ?? 0) + unsettled > 0)
    return { counts, complete: false, reason: "marks_waiting" };
  return { counts };
}

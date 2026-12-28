import "server-only";

import { randomUUID } from "node:crypto";

import {
  MARKS_OF_THINGS,
  followSoon,
  markForBrain,
  type BrainEntry,
  type BrainFollower,
} from "@/lib/access/brain-marks";
import { brainTargetOf, brainTargetOfAll } from "@/lib/access/brain-target";
import { withAccessTx } from "@/lib/access/executor";
import { brainFollowers } from "@/lib/access/hooks";
import { closedOrganisationIds } from "@/lib/access/jobs-wait";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  BrainClientError,
  brainOnBehalfCredentials,
  createBrainClient,
  isBrainClientError,
  retryAdvice,
  type MemoryObject,
  type OnBehalfTokenSource,
} from "@/lib/brain-client";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import {
  fromPrisma,
  loadThing,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { readDoorConfig } from "@/lib/platform/door";
import { brain, brainConfigState } from "@/lib/platform/memory";
import { createOnBehalfClient } from "@/lib/platform/on-behalf";
import type { JobOutcome } from "@/server/jobs/run-job";

/**
 * The runner behind the marks of brain-marks.ts (Dev #453, contract 24y.6): one
 * mark after the other, first forget, then write again for the circle of now.
 *
 * WHY NOTHING STAYS FOR THE OLD CIRCLE. A mark is worked on under a lease with a
 * token. Before EVERY request the lease is renewed, and only while the token and
 * the generation are still those of this run. So a list that changes in between,
 * a second runner and an erased organisation all stop this one before its next
 * request. A request that was already on its way is caught by the order: the mark
 * is still there, or was set anew, and the next run forgets before it writes.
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
/** Refused for this one thing. The next thing of the same organisation may well pass. */
const ofOneThing = ({ parked, code }: Failure) =>
  parked && code !== "USAGE_LIMIT_REACHED";

interface Mark {
  ref: ThingRef;
  sourceRefs: string[];
  generation: string;
  attempts: number;
}

interface Row {
  organisation_id: string;
  object_type: string;
  object_id: string;
  source_refs: string[];
  generation: string;
  attempts: number;
}

const COLUMNS =
  "m.organisation_id, m.object_type, m.object_id, m.source_refs, m.generation::text AS generation, m.attempts";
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

  /** ONE mark: the lease of a whole batch could end before its last one is reached. */
  async take(
    organisationId: string | null,
    without: readonly string[],
  ): Promise<Mark | null> {
    const [row] = await this.sql.query<Row>(
      `WITH picked AS MATERIALIZED (
         SELECT organisation_id, object_type, object_id FROM brain_marks
          WHERE next_try_at <= ${this.clock}
            AND (leased_until IS NULL OR leased_until < ${this.clock})
            AND ($1::text IS NULL OR organisation_id = $1)
            AND organisation_id <> ALL($2::text[])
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
      [organisationId, [...without], this.token],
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
    // A write nobody answered may still arrive. The lease stays until it cannot
    // any more, so nobody forgets too early, and an erased organisation is told.
    const lease = failure.mayArrive
      ? ""
      : ", lease_token = NULL, leased_until = NULL";
    const rows = await this.sql.query(
      `UPDATE brain_marks
          SET attempts = attempts + 1, next_try_at = ${this.in(failure.delayMs)}, parked_reason = $6${lease}
        WHERE ${IS_MINE} AND generation = $5::bigint RETURNING 1`,
      [
        ...this.mine(mark),
        mark.generation,
        failure.parked ? failure.code : null,
      ],
    );
    return rows.length > 0;
  }

  async free(mark: Mark): Promise<void> {
    await this.sql.query(
      `UPDATE brain_marks SET lease_token = NULL, leased_until = NULL WHERE ${IS_MINE} RETURNING 1`,
      this.mine(mark),
    );
  }

  async left(
    organisationId: string | null,
  ): Promise<{ waiting: number; parked: number }> {
    const [row] = await this.sql.query<{ waiting: number; parked: number }>(
      `SELECT count(*) FILTER (WHERE parked_reason IS NULL)::int AS waiting,
              count(*) FILTER (WHERE parked_reason IS NOT NULL)::int AS parked
         FROM brain_marks WHERE ($1::text IS NULL OR organisation_id = $1) AND ${MARKS_OF_THINGS}`,
      [organisationId],
    );
    return row;
  }
}

/** Why a mark stays. `code` goes into the log and the row: a word, never a content. */
class Failure extends Error {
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

/** The mark is not of this run any more, or not in the state it read. */
class Moved extends Error {}

function failureOf(
  step: "forget" | "write" | "read",
  error: unknown,
  mark: Mark,
  address: string | null,
  mayArrive = false,
): Failure {
  if (error instanceof Failure) return error;
  const advice = retryAdvice(error, mark.attempts);
  const code = isBrainClientError(error)
    ? error.code
    : error instanceof Error && /^\w+$/.test(error.name)
      ? error.name
      : "UNKNOWN";
  const parked = advice.action === "park" || advice.action === "drop";
  const delayMs = parked
    ? PARKED_FOR_MS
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

/**
 * One write. The circle named is the WHOLE circle of this address, never one
 * more: `readersMode: "replace"` goes with every write (the store of today does
 * not know the word and skips it, which is why the forget comes first). It is set
 * here instead of in the memory door of the Lab, so none can miss it, and an entry
 * that names a mode itself is not heard: the reason of the follower alone decides.
 */
async function write(
  baseUrl: string,
  mark: Mark,
  entry: BrainEntry,
  object: MemoryObject,
  follower: BrainFollower,
): Promise<void> {
  let sent = false;
  const client = createBrainClient({
    baseUrl,
    productKey: LAB_KEY,
    credentials: brainOnBehalfCredentials(tokenSource()),
    timeoutMs: WRITE_LIMIT_MS,
    fetch: (address, init) => {
      sent = true;
      return fetch(address, init);
    },
  });
  // Whatever a Lab puts there against the types: the place, the writer and the readers before are not its choice.
  const { source, target, readers, readersMode, ...said } =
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
  try {
    await inTime(
      client.remember(
        { organisationId: mark.ref.organisationId },
        {
          ...said,
          object,
          ...(follower.addsReadersBecause
            ? {}
            : { readersMode: "replace" as const }),
        },
      ),
    );
  } catch (error) {
    const answered =
      isBrainClientError(error) &&
      !["UNREACHABLE", "BAD_RESPONSE"].includes(error.code);
    throw failureOf("write", error, mark, entry.sourceRef, sent && !answered);
  }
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

async function workOn(marks: Marks, mark: Mark): Promise<void> {
  const follower: BrainFollower | undefined = brainFollowers[mark.ref.type];
  const config = brainConfigState();
  const client = config.state === "ok" ? brain() : null;
  if (config.state !== "ok" || client === null) {
    // Nothing was ever written through such a setting. But a setting can get lost for an
    // hour, and a Lab that writes must not lose a narrowing with it.
    if (follower?.entriesOf === undefined) return;
    throw new Failure("forget", "NOT_CONFIGURED", HOUR_MS, false);
  }
  const holds = async () => {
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
  for (const sourceRef of new Set([...mark.sourceRefs, ...today])) {
    await holds();
    try {
      await inTime(
        client.forget(
          { organisationId: mark.ref.organisationId },
          { sourceRef, reason: "source_forbids" },
        ),
      );
    } catch (error) {
      throw failureOf("forget", error, mark, sourceRef);
    }
  }

  const now = await whatToWrite(mark, follower).catch((error: unknown) => {
    throw failureOf("read", error, mark, null);
  });
  if (now === null || follower === undefined) return;
  for (const entry of now.entries) {
    await holds();
    await write(config.baseUrl, mark, entry, now.object, follower);
  }
}

function report({ ref }: Mark, { step, code, address }: Failure): void {
  // Ids and codes only, never a title or a text.
  console.error(
    `[memory] ${step} failed source=${LAB_KEY} organisation=${ref.organisationId} ref=${address ?? `${ref.type}:${ref.id}`} code=${code}`,
  );
}

type End = "done" | "gone" | Failure;

async function handle(marks: Marks, first: Mark): Promise<End> {
  let mark: Mark | null = first;
  // A thing somebody changes all the time goes back into the queue in between.
  for (let round = 0; mark !== null && round < 5; round += 1) {
    try {
      await workOn(marks, mark);
      if (await marks.finish(mark)) return "done";
    } catch (error) {
      if (error instanceof Failure) {
        report(mark, error);
        if (await marks.later(mark, error)) return error;
        // Changed meanwhile, but a write of before may still arrive: not now.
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
  /** How many tries of this run went wrong. After several in a row it stops: more than 0 = not complete. */
  failed: number;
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
  } = {},
): Promise<FollowOutcome> {
  const organisationId = options.organisationId?.toLowerCase() ?? null;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const marks = new Marks(options.now);
  const failures = new Map<string, number>();
  let inARow = 0;
  const count = { done: 0, failed: 0 };

  for (let taken = 0; taken < limit; taken += 1) {
    if (options.signal?.aborted === true || inARow >= FAILURES_IN_A_ROW) break;
    const tired = [...failures]
      .filter(([, many]) => many >= FAILURES_PER_ORGANISATION)
      .map(([id]) => id);
    const mark = await marks.take(organisationId, [
      ...(await closedOrganisationIds()),
      ...tired,
    ]);
    if (mark === null) break;
    const end = await handle(marks, mark);
    if (end === "done") {
      count.done += 1;
      failures.delete(mark.ref.organisationId);
      inARow = 0;
    } else if (end !== "gone") {
      count.failed += 1;
      if (!ofOneThing(end))
        failures.set(
          mark.ref.organisationId,
          (failures.get(mark.ref.organisationId) ?? 0) + 1,
        );
      inARow = OF_THE_EDGE.includes(end.code) ? inARow + 1 : 0;
    }
  }
  return { ...count, ...(await marks.left(organisationId)) };
}

/**
 * The marks of an organisation behind which nothing is any more: the thing of
 * this Lab, or one of those something was made from, is erased. Only of what
 * this Lab writes; of the rest there is no text in The Brain.
 */
async function marksOfErased(
  sql: SqlExecutor,
  organisationId: string,
): Promise<ThingRef[]> {
  const found: ThingRef[] = [];
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const [type, follower] of Object.entries(brainFollowers)) {
    if (follower.entriesOf === undefined) continue;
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
 * because the rows are gone.
 */
export async function forgetErased(
  organisationId: string,
  also: readonly ThingRef[] = [],
): Promise<number> {
  const org = organisationId.toLowerCase();
  const sql = fromPrisma(db);
  // Due now, also one that failed a moment ago and would wait for its next try.
  for (const ref of await marksOfErased(sql, org))
    await markForBrain(sql, ref, []);
  await followSoon(org);
  const open = new Set(
    (await marksOfErased(sql, org)).map(({ type, id }) => `${type}\n${id}`),
  );
  for (const { type, id } of also) {
    if (brainFollowers[type]?.entriesOf === undefined) continue;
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
  if (counts.parked > 0)
    return { counts, complete: false, reason: "marks_parked" };
  if (counts.failed > 0)
    return { counts, complete: false, reason: "marks_failed" };
  return { counts };
}

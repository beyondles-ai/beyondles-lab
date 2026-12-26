/**
 * The deliverer of `access_events` (SPEC-access-core 11.1, 11.3). A write leaves its events in
 * the same transaction; this sends them afterwards, as often as it takes.
 *
 * Every step is a transaction of its own and nothing is sent inside one: lease the rows, commit,
 * send, note what arrived. A worker that dies between two steps leaves rows that are due again
 * after a minute. Everything may therefore arrive twice, and every receiver knows it by its id.
 */
import { hasNotice, loadNoticeFacts, noticesFor, type StoredAccessEvent } from "./notices";
import { recheckPendingEntries } from "./pending";
import { usingPrincipal } from "./consents";
import { parsePrincipal } from "./principals";
import {
  AccessUnavailableError,
  AccessUsageError,
  type AccessEventAction,
  type AccessHealth,
  type AccessOutboxLoop,
  type AccessOutboxLoopInput,
  type AccessPlatformEvent,
  type DeliverAccessEventsInput,
  type DeliverAccessEventsResult,
  type EventVia,
  type RunInTransaction,
  type SqlExecutor,
} from "./types";

/** 16.4: one call to the platform holds as many events of one organisation. */
const BATCH_MAX = 100;
const LEASE_MS = 60_000;
/** Nothing new is started so late in a lease that another worker could take the rows over. */
const WORK_MS = 40_000;
const BACKOFF_MAX_S = 900;
const REJECTED_WAIT_S = 900;
const DELAYED_ATTEMPTS = 10;
const KEEP_DAYS = 90;
const DELETE_BATCH = 5_000;

const EVERY_MS = 10_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

type Target = "audit" | "notify" | "mirror";
const TARGETS: readonly Target[] = ["audit", "notify", "mirror"];

interface Leased extends StoredAccessEvent {
  attempts: number;
  lastError: string | null;
  done: Set<Target>;
  /** What is still to do in this run. */
  open: Set<Target>;
  /** The worst that happened in this run. */
  error: string | null;
  rejected: string | null;
}

interface Row {
  id: string;
  org: string;
  type: string;
  object: string;
  action: AccessEventAction;
  actor: string | null;
  via: EventVia | null;
  key_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  batch: string | null;
  created_at: Date | string;
  attempts: number;
  last_error: string | null;
  audit: boolean;
  notify: boolean;
  mirror: boolean;
}

/** `min(2^attempts, 900)` seconds plus up to a tenth (11.1). `attempts` counts this failure already. */
export function backoffMs(attempts: number, chance: number): number {
  return Math.min(2 ** Math.min(attempts, 30), BACKOFF_MAX_S) * 1_000 * (1 + 0.1 * chance);
}

/** Takes due rows for a minute. Another worker skips them, before the commit and after it. */
async function lease(tx: SqlExecutor, size: number, now: Date): Promise<Leased[]> {
  const rows = await tx.query<Row>(
    // The rows are picked once, before the update: as a sub-select in FROM the LIMIT is read again for
    // every row of a nested loop, and each reading takes other rows than the first.
    `WITH due AS MATERIALIZED (
       SELECT id FROM access_events
        WHERE delivered_at IS NULL AND next_attempt_at <= $1::timestamptz
        ORDER BY next_attempt_at, id LIMIT ${size} FOR UPDATE SKIP LOCKED)
     UPDATE access_events AS e SET next_attempt_at = $2::timestamptz
       FROM due
      WHERE e.id = due.id
      RETURNING e.id::text AS id, e.organisation_id::text AS org, e.object_type AS type, e.object_id AS object,
                e.action, e.actor_user_id::text AS actor, e.via, e.key_id, e.before, e.after,
                e.batch_id::text AS batch, e.created_at, e.attempts, e.last_error,
                e.audit_done_at IS NOT NULL AS audit, e.notify_done_at IS NOT NULL AS notify,
                e.mirror_done_at IS NOT NULL AS mirror`,
    [now, new Date(now.getTime() + LEASE_MS)],
  );
  return rows
    .map((row) => ({
      id: row.id,
      ref: { type: row.type, id: row.object, organisationId: row.org },
      action: row.action,
      actorUserId: row.actor,
      via: row.via,
      keyId: row.key_id,
      before: row.before,
      after: row.after,
      batchId: row.batch,
      createdAt: new Date(row.created_at),
      attempts: row.attempts,
      lastError: row.last_error,
      done: new Set(TARGETS.filter((target) => row[target])),
      open: new Set<Target>(),
      error: null,
      rejected: null,
    }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** The event in the form of 16.4. */
function forPlatform(event: StoredAccessEvent): AccessPlatformEvent {
  return {
    id: event.id,
    action: event.action,
    type: event.ref.type,
    objectId: event.ref.id,
    actorUserId: event.actorUserId,
    ...(event.via === null ? {} : { via: event.via }),
    ...(event.keyId === null ? {} : { keyId: event.keyId }),
    ...(event.before === null ? {} : { before: event.before }),
    ...(event.after === null ? {} : { after: event.after }),
    ...(event.batchId === null ? {} : { batchId: event.batchId }),
    createdAt: event.createdAt.toISOString(),
  };
}

/** Did the platform refuse the CALL, so that one event of it may be the reason? */
function isBadCall(error: unknown): boolean {
  const { reason } = error instanceof AccessUnavailableError ? error : { reason: null };
  const status = typeof reason === "object" && reason !== null ? (reason as { status?: unknown }).status : null;
  return status === 400 || status === 413;
}

/** One run of the deliverer: one batch. `remaining` says whether more is due right now. */
export async function deliverAccessEvents(input: DeliverAccessEventsInput): Promise<DeliverAccessEventsResult> {
  const { transaction, registry, platform, mirror, notices, using, log } = input;
  const size = input.batch ?? BATCH_MAX;
  if (!Number.isInteger(size) || size < 1 || size > 1_000) {
    throw new AccessUsageError("OPERATION_NOT_ALLOWED", "batch is a whole number from 1 to 1000.");
  }
  const now = input.now ?? (() => new Date());
  const started = now().getTime();
  const inTime = (): boolean => now().getTime() - started < WORK_MS;

  const events = await transaction((tx) => lease(tx, size, now()));
  for (const event of events) {
    event.open.add("audit");
    if (notices !== null && hasNotice(event)) event.open.add("notify");
    // An erased thing has no message. Its mark says instead that the other products know it is gone.
    if (using !== undefined && using.products.length > 0 && event.action === "access.purged") event.open.add("notify");
    if (mirror !== undefined) event.open.add("mirror");
    for (const target of event.done) event.open.delete(target);
  }

  /** Notes one target right after it arrived: a crash later repeats only what did not. */
  const arrived = async (target: Target, done: readonly Leased[]): Promise<void> => {
    if (done.length === 0) return;
    for (const event of done) event.open.delete(target);
    await transaction((tx) =>
      tx.query(`UPDATE access_events SET ${target}_done_at = $2::timestamptz WHERE id = ANY($1::text[]::uuid[]) RETURNING 1`, [
        done.map((event) => event.id),
        now(),
      ]),
    );
  };

  await sendAudit(events);
  if (notices !== null || using !== undefined) await sendNotices(events);
  if (mirror !== undefined) await sendMirror(events);
  return finish(events);

  async function sendAudit(leased: readonly Leased[]): Promise<void> {
    const open = leased.filter((event) => event.open.has("audit"));
    for (const organisationId of new Set(open.map((event) => event.ref.organisationId))) {
      const its = open.filter((event) => event.ref.organisationId === organisationId);
      for (let from = 0; from < its.length && inTime(); from += BATCH_MAX) {
        await sendPart(organisationId, its.slice(from, from + BATCH_MAX));
      }
    }
  }

  async function sendPart(organisationId: string, part: readonly Leased[]): Promise<void> {
    let answer: Awaited<ReturnType<typeof platform.sendEvents>>;
    try {
      answer = await platform.sendEvents(organisationId, part.map(forPlatform));
    } catch (error) {
      if (part.length > 1 && isBadCall(error)) {
        // One event may spoil the call for the others. Alone it spoils nothing but itself.
        for (const event of part) if (inTime()) await sendPart(organisationId, [event]);
        return;
      }
      for (const event of part) event.error = "AUDIT_UNAVAILABLE";
      return;
    }
    const accepted = new Set(answer.accepted);
    const rejected = new Map(answer.rejected.map(({ id, code }) => [id, code]));
    for (const event of part) {
      if (accepted.has(event.id)) continue;
      const code = rejected.get(event.id);
      if (code === undefined) event.error = "AUDIT_UNANSWERED";
      else event.rejected = code;
    }
    await arrived("audit", part.filter((event) => accepted.has(event.id)));
  }

  async function sendNotices(leased: readonly Leased[]): Promise<void> {
    for (const event of leased) {
      if (!event.open.has("notify") || !inTime()) continue;
      try {
        if (event.action === "access.purged") await endUses(event);
        else if (notices !== null) {
          const facts = await transaction((tx) => loadNoticeFacts(tx, registry, event));
          let refused: string | null = null;
          for (const notice of facts === null ? [] : await noticesFor(registry, notices, facts, { platform, log })) {
            // A slow door must not take the lease with it. What was sent stays sent.
            if (!inTime()) throw new AccessUnavailableError("The time for this round is over.");
            const answer = await platform.notify(notice);
            if (!answer.ok) refused ??= answer.code;
          }
          if (refused !== null) {
            event.rejected ??= refused;
            continue;
          }
        }
      } catch (error) {
        event.error ??= "NOTIFY_FAILED";
        if (!(error instanceof AccessUnavailableError)) {
          log({
            level: "warn",
            code: "ACCESS_NOTICE_FAILED",
            message: "A message about an access change could not be made. It is tried again.",
            detail: { eventId: event.id, error: error instanceof Error ? error.name : "unknown" },
          });
        }
        continue;
      }
      await arrived("notify", [event]);
    }
  }

  /** 13.7: every product this one can work with hears that the erased thing uses nothing any more. */
  async function endUses(event: Leased): Promise<void> {
    const { ref } = event;
    if (using === undefined || parsePrincipal(`thing:${registry.productKey}/${ref.type}/${ref.id}`) === null) return;
    const usedBy = usingPrincipal(registry, ref.type, ref.id);
    for (const product of using.products) await using.client.endConsents(product, ref.organisationId, { usedBy });
  }

  async function sendMirror(leased: readonly Leased[]): Promise<void> {
    const open = leased.filter((event) => event.open.has("mirror"));
    const things = new Map<string, Leased[]>();
    for (const event of open) {
      const key = `${event.ref.organisationId}\n${event.ref.type}\n${event.ref.id}`;
      things.set(key, [...(things.get(key) ?? []), event]);
    }
    // The message is built from the state at sending time (21), so one per thing says it all.
    for (const its of things.values()) {
      if (!inTime()) return;
      const last = its[its.length - 1] as Leased;
      const answer = await mirror?.send(transaction, last.ref, last.id).catch(() => "retry" as const);
      if (answer === "done") await arrived("mirror", its);
      else for (const event of its) event.error ??= "MIRROR_RETRY";
    }
  }

  async function finish(leased: readonly Leased[]): Promise<DeliverAccessEventsResult> {
    const at = now();
    const delivered = leased.filter((event) => event.open.size === 0);
    const failed = leased.filter((event) => event.open.size > 0 && (event.error !== null || event.rejected !== null));
    // Not reached before the time was up: no failure, and due again at once.
    const late = leased.filter((event) => event.open.size > 0 && event.error === null && event.rejected === null);
    const remaining = await transaction(async (tx) => {
      if (delivered.length > 0) {
        await tx.query(
          `UPDATE access_events SET delivered_at = $2::timestamptz, last_error = NULL WHERE id = ANY($1::text[]::uuid[]) RETURNING 1`,
          [delivered.map((event) => event.id), at],
        );
      }
      if (failed.length > 0) {
        const waits = failed.map((event) =>
          event.error === null ? REJECTED_WAIT_S * 1_000 : backoffMs(event.attempts + 1, Math.random()),
        );
        await tx.query(
          `UPDATE access_events AS e SET attempts = e.attempts + 1, last_error = f.error, next_attempt_at = f.at::timestamptz
             FROM unnest($1::text[], $2::text[], $3::text[]) AS f(id, error, at)
            WHERE e.id = f.id::uuid AND e.delivered_at IS NULL RETURNING 1`,
          [
            failed.map((event) => event.id),
            failed.map((event) => (event.rejected === null ? event.error : `REJECTED:${event.rejected}`)),
            waits.map((wait) => new Date(at.getTime() + wait).toISOString()),
          ],
        );
      }
      if (late.length > 0) {
        await tx.query(
          `UPDATE access_events SET next_attempt_at = $2::timestamptz WHERE id = ANY($1::text[]::uuid[]) AND delivered_at IS NULL RETURNING 1`,
          [late.map((event) => event.id), at],
        );
      }
      const due = await tx.query<{ due: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM access_events WHERE delivered_at IS NULL AND next_attempt_at <= $1::timestamptz) AS due`,
        [at],
      );
      return due[0]?.due === true;
    });
    // Once per event and code. The row says the rest, and the health answer counts it.
    for (const event of failed) {
      if (event.rejected === null || event.lastError === `REJECTED:${event.rejected}`) continue;
      log({
        level: "error",
        code: "ACCESS_EVENT_REJECTED",
        message: "An access event was refused for good. It is tried every 15 minutes and blocks no other.",
        detail: { eventId: event.id, action: event.action, type: event.ref.type, code: event.rejected },
      });
    }
    return { delivered: delivered.length, failed: failed.length, remaining };
  }
}

/** Deletes what was delivered more than 90 days ago (11.1). What was not delivered stays for ever. */
export async function deleteDeliveredEvents(input: {
  transaction: RunInTransaction;
  now?: Date;
}): Promise<number> {
  const before = new Date((input.now ?? new Date()).getTime() - KEEP_DAYS * 24 * HOUR_MS);
  let deleted = 0;
  for (;;) {
    const rows = await input.transaction((tx) =>
      tx.query(
        `WITH old AS MATERIALIZED (
           SELECT id FROM access_events WHERE delivered_at < $1::timestamptz LIMIT ${DELETE_BATCH} FOR UPDATE SKIP LOCKED)
         DELETE FROM access_events WHERE id IN (SELECT id FROM old) RETURNING 1`,
        [before],
      ),
    );
    deleted += rows.length;
    if (rows.length < DELETE_BATCH) return deleted;
  }
}

/**
 * The outbox part of the health answer (13.7), and whether the product reports `delayed` (11.1).
 * `oldestWaitingSeconds` is the age of the oldest event that was not delivered, and missing when
 * nothing waits: a product that wants to be `delayed` by age compares it, never the last run.
 */
export async function accessOutboxHealth(
  tx: SqlExecutor,
  now: Date = new Date(),
): Promise<Pick<AccessHealth, "outboxDue" | "oldestDueSeconds"> & { delayed: boolean; oldestWaitingSeconds?: number }> {
  const rows = await tx.query<{ due: number; oldest: Date | string | null; delayed: boolean | null }>(
    `SELECT count(*)::int AS due, min(created_at) AS oldest,
            bool_or(attempts >= ${DELAYED_ATTEMPTS} AND last_error IS NOT NULL) AS delayed
       FROM access_events WHERE delivered_at IS NULL`,
    [],
  );
  const row = rows[0];
  const oldest = row?.oldest ? new Date(row.oldest).getTime() : null;
  const age = oldest === null ? 0 : Math.max(0, Math.floor((now.getTime() - oldest) / 1_000));
  return {
    outboxDue: row?.due ?? 0,
    oldestDueSeconds: age,
    ...(oldest === null ? {} : { oldestWaitingSeconds: age }),
    delayed: row?.delayed === true,
  };
}

/**
 * Starts the loop of 11.3, once per process. Nothing keeps the process alive for it, a run is
 * never started beside another one, and nothing that fails in it reaches the product.
 */
export function startAccessOutboxLoop(input: AccessOutboxLoopInput): AccessOutboxLoop {
  const now = input.now ?? (() => new Date());
  let stopped = false;
  let running = false;
  let again = false;
  let lastRun: Date | null = null;
  let heartbeatAt = Number.NEGATIVE_INFINITY;
  let pendingAt = Number.NEGATIVE_INFINITY;
  let cleanedAt = Number.NEGATIVE_INFINITY;

  const failed = (code: string, message: string, error: unknown): void => {
    try {
      input.log({ level: "error", code, message, detail: { error: error instanceof Error ? error.name : "unknown" } });
    } catch {
      // A log that throws must not end the loop.
    }
  };
  const since = (at: number, ms: number): boolean => now().getTime() - at >= ms;

  async function round(): Promise<void> {
    let ok = true;
    let remaining = true;
    try {
      while (remaining && !stopped) ({ remaining } = await deliverAccessEvents(input));
      lastRun = now();
    } catch (error) {
      ok = false;
      failed("ACCESS_OUTBOX_FAILED", "The access outbox could not run. It tries again.", error);
    }
    if (input.pending !== undefined && since(pendingAt, MINUTE_MS) && !stopped) {
      pendingAt = now().getTime();
      try {
        const { released, declined } = await recheckPendingEntries({ ...input, sources: input.pending });
        if (released + declined > 0) again = true;
      } catch (error) {
        ok = false;
        failed("ACCESS_PENDING_FAILED", "Waiting entries could not be checked. They keep waiting.", error);
      }
    }
    if (since(cleanedAt, HOUR_MS) && !stopped) {
      cleanedAt = now().getTime();
      try {
        await deleteDeliveredEvents({ transaction: input.transaction, now: now() });
      } catch (error) {
        failed("ACCESS_OUTBOX_CLEANUP_FAILED", "Old access events were not deleted.", error);
      }
    }
    if (input.heartbeat !== undefined && since(heartbeatAt, MINUTE_MS)) {
      heartbeatAt = now().getTime();
      try {
        await input.heartbeat({ ok, at: now(), remaining });
      } catch (error) {
        failed("ACCESS_HEARTBEAT_FAILED", "The heartbeat of the access outbox failed.", error);
      }
    }
  }

  async function run(): Promise<void> {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    do {
      again = false;
      await round();
    } while (again && !stopped);
    running = false;
  }

  const timer: unknown = setInterval(() => void run(), input.everyMs ?? EVERY_MS);
  // Node hands out an object, a browser a number. Only the object could keep a process alive.
  if (typeof timer === "object" && timer !== null && "unref" in timer) (timer as { unref(): void }).unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer as ReturnType<typeof setInterval>);
    },
    kick: () => void run(),
    lastRunAt: () => lastRun,
  };
}

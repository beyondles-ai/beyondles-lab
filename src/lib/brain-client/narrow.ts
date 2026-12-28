/**
 * brain-client: a circle that gets smaller (contract 24z.23 a and c, 24z.26).
 *
 * Exactly two calls in this order:
 *   1. `forget` WITHOUT a reason. The old store erases the entry with it. The new store keeps it and
 *      answers `kept`, which is no error.
 *   2. `remember` with `readersMode: "replace"` and the whole new circle. The new store takes the old
 *      readers away with it, before anything else it does.
 * This is the only place that sends a forget without a reason. Every real deletion names one.
 *
 * Once something was sent the function does not throw: it says how far the narrowing got. A plain
 * error would lead to `retryAdvice` and its `drop`, and then the old readers would keep the entry.
 *
 * Imports `./types`, `./errors` and `./validate`.
 */

import { BrainClientError, isBrainClientError, retryAdvice } from "./errors";
import { checkContext, checkRemember, checkRememberCaller, invalid } from "./validate";
import type {
  BrainCallContext,
  BrainCredentials,
  ForgetResult,
  NarrowAdvice,
  NarrowResult,
  Reader,
  RememberInput,
  RememberResult,
} from "./types";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** What the narrowing needs from the client. */
export interface NarrowDoor {
  productKey: string;
  mode: BrainCredentials["mode"];
  sendForget: (ctx: BrainCallContext, body: Record<string, unknown>) => Promise<ForgetResult>;
  /** `rawWarnings` is what stood in the answer, so that nothing unreadable gets lost. */
  sendRemember: (ctx: BrainCallContext, body: RememberInput) => Promise<{ result: RememberResult; rawWarnings: unknown }>;
}

/** Everything is checked before the first call: that one may erase, and must not go out alone. */
function checkNarrow(door: NarrowDoor, ctxInput: BrainCallContext, input: unknown) {
  const ctx = checkContext(ctxInput);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw invalid("narrow input must be an object.");
  const given = input as Record<string, unknown>;
  if (given.readersMode !== undefined && given.readersMode !== "replace") {
    throw invalid("readersMode is always replace when a circle gets smaller.");
  }
  if (given.dryRun !== undefined && given.dryRun !== null && given.dryRun !== false) throw invalid("dryRun is not possible when a circle gets smaller.");
  if (given.object === undefined || given.object === null) throw invalid("object is required: it names the circle together with readers.");
  const body = checkRemember({ ...given, readersMode: "replace" }, door.productKey);
  if (body.target !== "own-level") throw invalid("target is not allowed when a circle gets smaller: object and readers name the circle.");
  checkRememberCaller(ctx, body, door.mode);
  return { ctx, body };
}

const PRINCIPAL = /^(?:user|team|org):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** `<CODE>:<principal>`: the code stands before the first colon. */
function readWarnings(raw: unknown): { notActive: Reader[]; notConfirmed: Reader[]; unknown: boolean } {
  const read = { notActive: [] as Reader[], notConfirmed: [] as Reader[], unknown: false };
  if (raw === undefined || raw === null) return read;
  if (!Array.isArray(raw)) return { ...read, unknown: true };
  for (const entry of raw) {
    const [, code, rest] = (typeof entry === "string" && /^([^:]*):?([\s\S]*)$/.exec(entry)) || [];
    const principal = (rest ?? "").trim().toLowerCase();
    if (code === "READER_NOT_ACTIVE" && PRINCIPAL.test(principal)) read.notActive.push(principal as Reader);
    else if (code === "READER_NOT_CONFIRMED" && PRINCIPAL.test(principal)) read.notConfirmed.push(principal as Reader);
    // About the person who decided, who is no reader. The entry is written.
    else if (code !== "DECIDER_NOT_CONFIRMED") read.unknown = true;
  }
  return read;
}

/** Throws `VALIDATION` when nothing was sent, else answers how far the narrowing got. */
export async function narrowCircle(door: NarrowDoor, ctxInput: BrainCallContext, input: unknown): Promise<NarrowResult> {
  const { ctx, body } = checkNarrow(door, ctxInput, input);
  const result: NarrowResult = {
    state: "unconfirmed",
    readers: null,
    notActive: [],
    notConfirmed: [],
    warnings: [],
    forgotten: null,
    written: null,
    error: null,
  };
  const failed = (cause: unknown): BrainClientError =>
    isBrainClientError(cause) ? cause : new BrainClientError("UNREACHABLE", "The call to The Brain failed.", { retryable: true });

  try {
    result.forgotten = await door.sendForget(ctx, {
      source: typeof body.source === "string" ? body.source : door.productKey,
      sourceRef: body.sourceRef,
    });
  } catch (cause) {
    // The write alone would leave the old readers on the old store.
    return { ...result, error: failed(cause) };
  }

  try {
    const { result: written, rawWarnings } = await door.sendRemember(ctx, body);
    const { notActive, notConfirmed, unknown } = readWarnings(rawWarnings);
    const sent = (body.readers ?? []) as Reader[];
    return {
      ...result,
      state: unknown ? "unconfirmed" : notConfirmed.length > 0 ? "readers_pending" : "narrowed",
      readers: sent.filter((reader) => !notActive.includes(reader)),
      notActive,
      notConfirmed,
      warnings: written.warnings ?? [],
      written,
    };
  } catch (cause) {
    const error = failed(cause);
    // A replace takes away first, so a refusal of The Brain comes after that. An answer without a
    // word of The Brain (a page, a wrong host) or none at all proves nothing.
    const refused = error.status >= 400 && error.status < 500 && error.serverCode !== null;
    return { ...result, state: refused ? "taken_away" : "unconfirmed", error };
  }
}

/**
 * What a queue does after `narrow`: `null` when the job is done, else when to send the SAME narrowing
 * again. Never `drop`: where `retryAdvice` would drop, the job is held for an hour and `report` is
 * `true`. `attempt` counts the attempts before this one (0 for the first).
 */
export function narrowAdvice(result: NarrowResult, attempt = 0): NarrowAdvice | null {
  if (result.state === "narrowed") return null;
  if (result.error === null) {
    if (result.state === "readers_pending") {
      return { action: "backoff", delayMs: attempt > 0 ? HOUR_MS : 15 * MINUTE_MS, report: false };
    }
    return { action: "backoff", delayMs: HOUR_MS, report: true };
  }
  const { action, delayMs } = retryAdvice(result.error, attempt);
  if (action === "drop" || action === "nothing") return { action: "backoff", delayMs: HOUR_MS, report: true };
  return { action, ...(delayMs !== undefined && { delayMs }), report: false };
}

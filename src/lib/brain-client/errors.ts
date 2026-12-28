/**
 * brain-client: the one error type, how an answer of The Brain becomes one, and what an outbox
 * does with it.
 *
 * Why typed errors: a Lab writes into The Brain from a queue (pg-boss, `JobRun`). The queue must
 * know, without reading message text, whether to try again soon (The Brain was down), later
 * (a rate limit), not until a person acts (the organisation's cost ceiling, 402), never with
 * this configuration (401: the edge is broken), or never at all (a write the level rule
 * refuses). `retryAdvice` turns the code into exactly that decision.
 *
 * Imports `./types` only.
 */

import type { BrainClientErrorCode, BrainErrorDetails, RetryAdvice } from "./types";

export class BrainClientError extends Error {
  readonly code: BrainClientErrorCode;
  /** HTTP status of The Brain's answer; `0` when there was none (network, timeout, validation before sending). */
  readonly status: number;
  /** `true` when the same call may succeed later without anybody changing anything. */
  readonly retryable: boolean;
  /** The Brain's own `error.code` when it sent one, for logs. Never shown to customers. */
  readonly serverCode: string | null;
  /** From a `Retry-After` header, in milliseconds, when The Brain sent one. */
  readonly retryAfterMs: number | null;
  /** What The Brain said about a refused body. `null` when it said nothing usable. */
  readonly details: BrainErrorDetails | null;
  /** `true` when the call takes "there is nothing" as a full answer and The Brain gave it. */
  readonly nothing: boolean;

  constructor(
    code: BrainClientErrorCode,
    message: string,
    options: {
      status?: number;
      retryable?: boolean;
      serverCode?: string | null;
      retryAfterMs?: number | null;
      details?: BrainErrorDetails | null;
      nothing?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "BrainClientError";
    this.code = code;
    this.status = options.status ?? 0;
    this.retryable = options.retryable ?? false;
    this.serverCode = options.serverCode ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.details = options.details ?? null;
    this.nothing = options.nothing ?? false;
  }
}

export function isBrainClientError(value: unknown): value is BrainClientError {
  return value instanceof BrainClientError;
}

/** A `Retry-After` is never trusted beyond one day: a wrong header must not park a job for ever. */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * `Retry-After` in milliseconds: delta seconds or an HTTP date. `null` for anything else.
 */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  if (/^\d+$/.test(text)) return Math.min(Number(text) * 1000, MAX_RETRY_AFTER_MS);
  // An HTTP date names its day and month ("Wed, 14 Oct 2026 20:01:00 GMT"). Without the
  // letters check `Date.parse("-5")` would read the year -5 as a date in the past.
  if (!/^[A-Za-z]{3},/.test(text)) return null;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.min(Math.max(0, at - nowMs), MAX_RETRY_AFTER_MS);
}

/** The Brain's level refusal. Compared without case: the spec writes it in lower case. */
function isLevelViolation(serverCode: string | null): boolean {
  return serverCode !== null && serverCode.toLowerCase() === "level_violation";
}

/** A member as The Brain names it: `content`, `source.ref`, `links[3].sourceRef`. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_.[\]]{0,79}$/;
const REASON_WORD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const PRINCIPAL = /^(?:user|team|org):[0-9a-f-]{36}$/i;

/** Only the three known members, and only in their exact form: a text of a customer never gets into a log. */
function readDetails(value: unknown): BrainErrorDetails | null {
  if (typeof value !== "object" || value === null) return null;
  const { field, reason, principal } = value as Record<string, unknown>;
  const details: BrainErrorDetails = {};
  if (typeof field === "string" && FIELD_NAME.test(field)) details.field = field;
  if (typeof reason === "string" && REASON_WORD.test(reason)) details.reason = reason;
  if (typeof principal === "string" && PRINCIPAL.test(principal)) details.principal = principal;
  return Object.keys(details).length > 0 ? details : null;
}

/**
 * The code for a word that means something only together with its status, or `null`. A word
 * under another status is not The Brain's decision.
 */
function codeOfWord(status: number, serverCode: string | null, mayBeNothing: boolean): BrainClientErrorCode | null {
  if (status === 409) {
    if (serverCode === "ONE_STORE_REQUIRED" || serverCode === "MOVED_TO_ONE_STORE" || serverCode === "NO_BRAIN") return serverCode;
  }
  if (status === 410 && (serverCode === "NOT_AVAILABLE_ONE_STORE" || serverCode === "REVIEW_REMOVED")) return "NOT_AVAILABLE";
  if (status === 404 && mayBeNothing && (serverCode === "NOT_FOUND" || serverCode === "RETRIEVAL_NOT_FOUND")) return "NOT_FOUND";
  return null;
}

/**
 * The error for one answer of The Brain that is not a usable success.
 *
 * The status decides; three server codes are recognised whatever the status, because they name
 * a decision The Brain made on purpose (`USAGE_LIMIT_REACHED`, `SOURCE_DAILY_CAP`,
 * `level_violation`). A few more words count only with their own status (`codeOfWord`).
 */
export function errorFromAnswer(answer: {
  status: number;
  serverCode: string | null;
  serverMessage: string | null;
  retryAfterMs: number | null;
  /** `error.details` as it came. */
  details?: unknown;
  /**
   * `true` only for a call where "there is nothing" is a full answer. Never for a call that
   * writes or erases: another Beyondles service says `NOT_FOUND` for an unknown route, and a
   * wrong address would report every deletion as finished.
   */
  mayBeNothing?: boolean;
}): BrainClientError {
  const { status, serverCode, retryAfterMs } = answer;
  const mayBeNothing = answer.mayBeNothing === true;
  const details = readDetails(answer.details);
  const said = answer.serverMessage ?? `The Brain answered ${status}.`;
  const make = (code: BrainClientErrorCode, retryable: boolean, message = said) =>
    new BrainClientError(code, message, {
      status,
      retryable,
      serverCode,
      retryAfterMs,
      details,
      nothing: code === "NOT_FOUND" || (code === "ONE_STORE_REQUIRED" && mayBeNothing),
    });

  if (serverCode === "USAGE_LIMIT_REACHED" || status === 402) return make("USAGE_LIMIT_REACHED", false);
  if (serverCode === "SOURCE_DAILY_CAP") return make("SOURCE_DAILY_CAP", true);
  if (isLevelViolation(serverCode) && status >= 400 && status < 500) return make("level_violation", false);

  if (status >= 300 && status < 400) {
    // `redirect: "manual"`: a redirect is never followed. The Brain API does not redirect; a
    // dashboard or a login page in front of it does. That is a wrong address, not an outage.
    return make("BAD_RESPONSE", false, `The Brain address answered with a redirect (${status}); it is not the Brain API host.`);
  }
  const named = codeOfWord(status, serverCode, mayBeNothing);
  if (named) return make(named, false);
  switch (status) {
    case 400:
    case 409:
    case 413:
    case 422:
      return make("VALIDATION", false);
    case 401:
      return make("UNAUTHORIZED", false);
    case 403:
      return make("FORBIDDEN", false);
    case 404:
      return make("BRAIN_NOT_FOUND", false);
    case 408:
      return make("UNREACHABLE", true);
    case 429:
      return make("RATE_LIMITED", true);
    default:
      break;
  }
  if (status >= 500) return make("UNREACHABLE", true);
  // A 2xx without The Brain envelope, or a 4xx this contract does not name (405: no such route
  // on this host).
  return make("BAD_RESPONSE", false);
}

/** Exponential backoff: `baseMs * 2^attempt`, at most `capMs`. */
function backoff(attempt: number, baseMs: number, capMs: number): number {
  const n = Number.isFinite(attempt) && attempt > 0 ? Math.min(Math.trunc(attempt), 20) : 0;
  return Math.min(baseMs * 2 ** n, capMs);
}

const HOUR_MS = 60 * 60 * 1000;
/** For a state that a person or a move of the company ends: hold the job, ask rarely. */
const RARELY_MS = 6 * HOUR_MS;

/**
 * What an outbox does with a failed `remember` (or `forget`). `attempt` counts the failures
 * before this one (0 for the first).
 *
 * - `retry`:       The Brain was not reachable or failed (network, timeout, 5xx). Again after
 *                  `Retry-After`, else soon.
 * - `backoff`:     keep THIS job and send it again after `delayMs`; the other jobs go on. 429:
 *                  `Retry-After`, else an hour for the daily limit, else exponentially later. A
 *                  404 in The Brain's own words (something this one write names is missing): an
 *                  hour. 409 `ONE_STORE_REQUIRED`, `MOVED_TO_ONE_STORE`, `NO_BRAIN`: rarely.
 * - `park`:        402 `USAGE_LIMIT_REACHED` (the organisation's cost ceiling), 403
 *                  `ORGANISATION_SUSPENDED`, and the same refusal of the token door, which calls
 *                  it `ORGANISATION_INACTIVE`. Keep the job, show a visible notice, resume when a
 *                  person raised the ceiling or the organisation is active again. A parked
 *                  `forget` has NOT erased anything: never report it as done.
 * - `edge_broken`: 401, a 404 without a word of The Brain, or an answer that is not The Brain's
 *                  (wrong host). Mark the edge broken (health, notice), keep the job, do not hammer.
 * - `drop`:        the call itself is wrong (validation, level rule, forbidden) or its function
 *                  is gone. Repeating it changes nothing; drop it AND report it with the ids and
 *                  `details`, never silently. A write that takes readers away is the exception:
 *                  hold and report it, because until then the old readers keep the entry.
 * - `nothing`:     The Brain has nothing for this call. Done, no alarm. Only for a call that says
 *                  so itself (`mayBeNothing`), never for `remember` or `forget`.
 *
 * Anything that is not a `BrainClientError` (a bug in the caller) counts as `retry`.
 */
export function retryAdvice(error: unknown, attempt = 0): RetryAdvice {
  if (!isBrainClientError(error)) return { action: "retry", delayMs: backoff(attempt, 30_000, HOUR_MS) };
  if (error.nothing) return { action: "nothing" };
  switch (error.code) {
    case "UNREACHABLE":
      // A time that is over already (0) must not become a loop without a pause.
      return { action: "retry", delayMs: error.retryAfterMs || backoff(attempt, 30_000, HOUR_MS) };
    case "RATE_LIMITED":
      // The daily limit of The Brain comes without `Retry-After` and lasts until midnight UTC.
      // Status 0 is the token door of the platform, which has no such limit.
      if (error.status === 429 && error.serverCode === "RATE_LIMITED") {
        return { action: "backoff", delayMs: error.retryAfterMs ?? HOUR_MS };
      }
      return { action: "backoff", delayMs: error.retryAfterMs ?? backoff(attempt, 60_000, HOUR_MS) };
    case "SOURCE_DAILY_CAP":
      // The cap is per organisation, source and day: trying again within the hour is pointless.
      return { action: "backoff", delayMs: error.retryAfterMs ?? HOUR_MS };
    case "USAGE_LIMIT_REACHED":
      return { action: "park" };
    case "BRAIN_NOT_FOUND":
      if (error.status === 404 && error.serverCode !== null) return { action: "backoff", delayMs: HOUR_MS };
      return { action: "edge_broken" };
    case "NOT_FOUND":
      return { action: "backoff", delayMs: HOUR_MS };
    case "ONE_STORE_REQUIRED":
    case "MOVED_TO_ONE_STORE":
    case "NO_BRAIN":
      return { action: "backoff", delayMs: RARELY_MS };
    case "UNAUTHORIZED":
    case "BAD_RESPONSE":
      return { action: "edge_broken" };
    case "FORBIDDEN":
      if (error.serverCode === "ORGANISATION_SUSPENDED") return { action: "park" };
      // Status 0 is the token door: a Lab on behalf meets it before it reaches The Brain.
      if (error.status === 0 && error.serverCode === "ORGANISATION_INACTIVE") return { action: "park" };
      return { action: "drop" };
    case "level_violation":
    case "VALIDATION":
    case "NOT_AVAILABLE":
      return { action: "drop" };
  }
}

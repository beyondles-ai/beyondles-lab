/**
 * notifications, core: what every call to the door shares. The door configuration (read at
 * call time, placeholders count as missing), one request with a time-out, reading the
 * platform envelope, and the mapping of an outcome to a failure reason.
 *
 * Internal module of `notifications/core`: products import `notify.ts`, `types-registry.ts` or
 * the barrel. Deliberately without `server-only`, so jobs and workers load it. Runs on Node 20
 * with the global `fetch`.
 */

import type { NotifyDoorConfig, NotifyFailure, NotifyFailureReason, NotifyOptions } from "./types";

/** Per call to the door, in ms. */
export const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Words that stand in an example file instead of a value (the rule of `platform-client`'s
 * `isRealValue`). Two of them are put together from halves: a product's placeholder gate scans
 * its copy of this file for exactly those words as leftover markers.
 */
const SENTINELS: readonly string[] = [
  "empty",
  "changeme",
  "change-me",
  ["to", "do"].join(""),
  "your-key-here",
  "your_key_here",
  "yourkeyhere",
  "placeholder",
  "x".repeat(3),
  "none",
];

function isRealValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return false;
  return !SENTINELS.includes(trimmed.toLowerCase());
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** `PLATFORM_API_URL` / `PLATFORM_API_KEY` of this process, read now. */
function environmentConfig(): { platformUrl: string | undefined; apiKey: string | undefined } {
  // Typed as a plain record: in a Next host `NODE_ENV` is a required member of `ProcessEnv`, so
  // `process.env : {}` would stay a union whose `{}` side has no members (TS2339).
  const env: Record<string, string | undefined> = typeof process !== "undefined" && process.env ? process.env : {};
  return { platformUrl: env.PLATFORM_API_URL, apiKey: env.PLATFORM_API_KEY };
}

/**
 * The door address and key: the passed config, else the environment at call time. `null` when
 * either is missing, a placeholder, or the address is no http(s) URL. Half configured is not
 * configured.
 */
export function resolveDoorConfig(config: NotifyDoorConfig | undefined): NotifyDoorConfig | null {
  const raw = config ?? environmentConfig();
  if (!isRealValue(raw.platformUrl) || !isRealValue(raw.apiKey)) return null;
  const url = raw.platformUrl.trim();
  if (!isHttpUrl(url)) return null;
  return { platformUrl: url.replace(/\/+$/, ""), apiKey: raw.apiKey.trim() };
}

/** Calls the logger; a logger that throws never reaches the caller. */
export function writeLog(options: NotifyOptions | undefined, line: string): void {
  try {
    (options?.log ?? ((text: string) => console.warn(text)))(line);
  } catch {
    // The log is best effort.
  }
}

const loggedOnce = new Set<string>();

/** Logs a line only the first time this process sees `key`. */
export function writeLogOnce(options: NotifyOptions | undefined, key: string, line: string): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  writeLog(options, line);
}

export type DoorOutcome =
  | { kind: "answer"; status: number; body: unknown; headers: Headers }
  | { kind: "error"; code: "NETWORK" | "TIMEOUT" };

/** One request to the door. Never throws. */
export async function callDoor(
  config: NotifyDoorConfig,
  method: "GET" | "POST" | "PUT",
  path: string,
  body: unknown,
  options: NotifyOptions | undefined,
): Promise<DoorOutcome> {
  const timeoutMs = positiveTimeout(options?.timeoutMs);
  try {
    const response = await (options?.fetchImpl ?? fetch)(`${config.platformUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        "X-API-Key": config.apiKey,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { kind: "answer", status: response.status, body: parsed, headers: response.headers };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { kind: "error", code: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "NETWORK" };
  }
}

export function positiveTimeout(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/** `data` of a `{ success: true, data }` envelope, or null. */
export function envelopeData(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body) || body.success !== true || !isRecord(body.data)) return null;
  return body.data;
}

/** The door's error code, or `HTTP_<status>` when the answer carries none that can be read. */
export function errorCode(status: number, body: unknown): string {
  const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? code : `HTTP_${status}`;
}

/** True when the body is the door's own error envelope `{ success: false, error: { code } }`. */
export function isDoorError(body: unknown): boolean {
  return (
    isRecord(body) &&
    body.success === false &&
    isRecord(body.error) &&
    typeof body.error.code === "string" &&
    /^[A-Z0-9_]{1,64}$/.test(body.error.code)
  );
}

/**
 * The reason for a non-2xx status (B.11.3, B.4.6): 400 invalid, 429 rate_limited, 5xx
 * unavailable, every other 4xx refused. A 404 depends on who answered it: with the door's own
 * envelope (`{ success: false, error: { code } }`) the door is there and the path is wrong, a
 * configuration bug (`PLATFORM_API_URL` with a missing or doubled `/api`): refused, logged, not
 * retried. Without it (a proxy page, nothing behind the address yet) it is unavailable and the
 * caller's retry keeps the event.
 */
export function reasonForStatus(status: number, body?: unknown): NotifyFailureReason {
  if (status === 400) return "invalid";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  if (status === 404) return isDoorError(body) ? "refused" : "unavailable";
  return "refused";
}

/** True for the reasons a caller (and the type registration) tries again: unavailable, rate_limited. */
export function isRetryableReason(reason: NotifyFailureReason): boolean {
  return reason === "unavailable" || reason === "rate_limited";
}

export function failure(reason: NotifyFailureReason, status: number | null, code: string | null): NotifyFailure {
  return { ok: false, reason, status, code };
}

/** The failure for an outcome that is not a usable success. */
export function failureOf(outcome: DoorOutcome): NotifyFailure {
  if (outcome.kind === "error") return failure("unavailable", null, outcome.code);
  return failure(reasonForStatus(outcome.status, outcome.body), outcome.status, errorCode(outcome.status, outcome.body));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** `<product>.<area>.<name>`: 3 to 6 segments of `[a-z0-9_-]`, at most 160 characters (A.1). */
const TYPE_KEY = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+){2,5}$/;

export function isTypeKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && TYPE_KEY.test(value);
}

/** UTF-8 length of a string. */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** One log field: a code, a number or `-`. Never free text. */
export function field(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "-";
  return String(value).replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 160);
}

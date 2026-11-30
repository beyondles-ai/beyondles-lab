/**
 * notifications, core: the type registry of a product (platform-api `docs/notify.md` B.3,
 * B.11.3; Dev #474).
 *
 * Each product keeps its whole list of types in ONE definition file, with `definitionVersion`
 * (raised by 1 whenever the list changes) and `definitionHash` (committed; a unit test of the
 * product asserts it equals `notifyDefinitionHash(...)`, so a changed list without a raised
 * version fails the product's CI). The ONE registering process of the product calls
 * `registerNotificationTypes(definition)` on every start (B.3.2):
 *
 *   void registerNotificationTypes(NOTIFICATION_TYPES);   // never blocks the start, never throws
 *
 * No `server-only`: a worker or a start script loads it.
 */

import { createHash } from "node:crypto";

import {
  callDoor,
  envelopeData,
  errorCode,
  field,
  isRecord,
  isRetryableReason,
  reasonForStatus,
  resolveDoorConfig,
  writeLog,
  writeLogOnce,
} from "./http";
import type { NotifyDefinition, RegisterOptions, RegisterResult } from "./types";

/** Background attempts after a retryable failure, and the pause between them (B.11.3). */
const RETRY_ATTEMPTS = 10;
const RETRY_DELAY_MS = 60_000;

/**
 * Canonical JSON: object keys sorted (by UTF-16 code units, `Array.prototype.sort`), no white
 * space, array order kept, `undefined` members left out as `JSON.stringify` does. The door
 * computes the same over the body it receives.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * SHA-256 hex of the canonical JSON of `{ definitionVersion, groups, types }`. Other members of
 * the object (a `definitionHash` passed along) are not part of it.
 */
export function notifyDefinitionHash(definition: Omit<NotifyDefinition, "definitionHash">): string {
  const { definitionVersion, groups, types } = definition;
  return createHash("sha256").update(canonical({ definitionVersion, groups, types }), "utf8").digest("hex");
}

type Attempt =
  | { ok: true; created: number; updated: number; unchanged: number; retired: number; revived: number }
  | {
      ok: false;
      status: number | null;
      code: string | null;
      /**
       * The same rule as `notify`'s `unavailable` / `rate_limited` (B.11.3): no answer, 429, 5xx,
       * and a 404 without the door's envelope. A 404 WITH it (a wrong path on the door), every
       * other 4xx and an unreadable 2xx are not tried again.
       */
      again: boolean;
    };

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function attempt(body: Record<string, unknown>, options: RegisterOptions | undefined, product: string): Promise<Attempt> {
  const config = resolveDoorConfig(options?.config);
  if (!config) return { ok: false, status: null, code: "NOTIFY_NOT_CONFIGURED", again: false };
  const outcome = await callDoor(config, "PUT", "/api/v1/notify/types", body, options);
  if (outcome.kind === "error") return { ok: false, status: null, code: outcome.code, again: true };
  if (outcome.status >= 200 && outcome.status < 300) {
    const data = envelopeData(outcome.body);
    if (!data) return { ok: false, status: outcome.status, code: "BAD_RESPONSE", again: false };
    const result = {
      ok: true as const,
      created: num(data.created),
      updated: num(data.updated),
      unchanged: num(data.unchanged),
      retired: num(data.retired),
      revived: num(data.revived),
    };
    writeLog(
      options,
      `notify_types=registered product=${field(product)} version=${field(num(body.definitionVersion))} created=${result.created} updated=${result.updated} unchanged=${result.unchanged} retired=${result.retired} revived=${result.revived}`,
    );
    return result;
  }
  return {
    ok: false,
    status: outcome.status,
    code: errorCode(outcome.status, outcome.body),
    again: isRetryableReason(reasonForStatus(outcome.status, outcome.body)),
  };
}

/**
 * Registers the product's full list of types, idempotently (`PUT /api/v1/notify/types`).
 *
 * Never throws and never blocks: the first attempt is awaited and its result returned. With
 * `retry` (default true) a 5xx, a network error, a time-out, a 429 or a 404 without the door's
 * envelope is tried again every 60 s, up to 10 times, in the background (timers do not keep the
 * process alive). After that the types stay unregistered until the next start: the rollout rule
 * (README, contract B.13) is door and migrations first, then restart each product. Every other 4xx,
 * above all 409 `NOTIFY_DEFINITION_STALE` / `NOTIFY_DEFINITION_CONFLICT` /
 * `NOTIFY_DEFAULT_REFUSED`, is logged once and not retried.
 *
 * A definition whose committed `definitionHash` does not match its content is refused before
 * the door is called (`NOTIFY_DEFINITION_HASH_MISMATCH`): the list changed without a raised
 * version.
 */
export async function registerNotificationTypes(definition: NotifyDefinition, options?: RegisterOptions): Promise<RegisterResult> {
  try {
    if (
      !isRecord(definition) ||
      typeof definition.definitionVersion !== "number" ||
      !Array.isArray(definition.groups) ||
      !Array.isArray(definition.types)
    ) {
      writeLog(options, "notify_types=failed product=- status=- code=VALIDATION");
      return { ok: false, status: null, code: "VALIDATION", retrying: false };
    }
    const product = productOf(definition);
    if (definition.definitionHash !== notifyDefinitionHash(definition)) {
      writeLog(options, `notify_types=failed product=${field(product)} status=- code=NOTIFY_DEFINITION_HASH_MISMATCH`);
      return { ok: false, status: null, code: "NOTIFY_DEFINITION_HASH_MISMATCH", retrying: false };
    }
    const body = { definitionVersion: definition.definitionVersion, groups: definition.groups, types: definition.types };
    const first = await attempt(body, options, product);
    if (first.ok) return first;
    if (first.code === "NOTIFY_NOT_CONFIGURED") {
      writeLogOnce(options, "NOTIFY_NOT_CONFIGURED", `notify_types=failed product=${field(product)} status=- code=NOTIFY_NOT_CONFIGURED`);
      return { ok: false, status: first.status, code: first.code, retrying: false };
    }
    writeLog(options, `notify_types=failed product=${field(product)} status=${field(first.status)} code=${field(first.code)}`);
    const again = options?.retry !== false && first.again;
    if (again) scheduleRetry(body, options, product, RETRY_ATTEMPTS);
    return { ok: false, status: first.status, code: first.code, retrying: again };
  } catch {
    writeLog(options, "notify_types=failed product=- status=- code=INTERNAL");
    return { ok: false, status: null, code: "INTERNAL", retrying: false };
  }
}

function scheduleRetry(body: Record<string, unknown>, options: RegisterOptions | undefined, product: string, left: number): void {
  if (left <= 0) return;
  const timer = setTimeout(() => {
    void attempt(body, options, product)
      .then((result) => {
        if (result.ok) return;
        writeLog(options, `notify_types=failed product=${field(product)} status=${field(result.status)} code=${field(result.code)} retry_left=${left - 1}`);
        if (result.again) scheduleRetry(body, options, product, left - 1);
      })
      .catch(() => undefined);
  }, RETRY_DELAY_MS);
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") timer.unref();
}

/** The product of a definition: the first segment of its first type (only for the log). */
function productOf(definition: NotifyDefinition): string {
  const first = definition.types[0];
  return isRecord(first) && typeof first.key === "string" ? (first.key.split(".")[0] ?? "-") : "-";
}

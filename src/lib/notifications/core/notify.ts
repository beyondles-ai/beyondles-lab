/**
 * notifications, core: the product-side sender of the platform notification door
 * (platform-api `docs/notify.md` B.4, B.4.8, B.11.3; Dev #474).
 *
 *   const result = await notify({
 *     recipient: { kind: "user", userId, organisationId },
 *     type: "contentlab.approval.awaiting",
 *     texts: { en: { title, body }, de: { title, body } },
 *     link: `${appUrl}/approvals/${id}`,
 *     dedupeKey: notifyDedupeKey("approval", id, "submitted", round),
 *   });
 *
 * Rules every caller relies on:
 * - `notify` NEVER throws: not for a missing config, a network error, a time-out or an input it
 *   checks locally first. It logs one line on failure (no texts, no addresses, no ids) and
 *   returns the result union. A failing door never breaks the business action.
 * - It never retries inside the call. A sender whose event was retried before Dev #474 keeps
 *   that retry for `unavailable` and `rate_limited` and sends again later with the SAME
 *   `dedupeKey`; the door delivers one key to one person at most once (B.4.4, B.4.6).
 * - `state: "queued"` means the door kept it and will deliver it once the Suite answers.
 *
 * Door configuration: `PLATFORM_API_URL` and `PLATFORM_API_KEY` from `process.env`, read at
 * call time, or `options.config`. No `server-only`: jobs and workers load this file.
 */

import { createHash } from "node:crypto";

import {
  byteLength,
  callDoor,
  envelopeData,
  failure,
  failureOf,
  field,
  isRecord,
  isTypeKey,
  isUuid,
  resolveDoorConfig,
  writeLog,
  writeLogOnce,
} from "./http";
import {
  NOTIFY_SKIP_REASONS,
  type NotifyChannelCounts,
  type NotifyCheckPerson,
  type NotifyCheckResult,
  type NotifyInput,
  type NotifyOptions,
  type NotifyResult,
  type NotifySkipReason,
} from "./types";

/** Body limits of the door (B.4.1): without the rich mail part, and with it. */
const MAX_BODY_BYTES = 16 * 1024;
const MAX_BODY_BYTES_WITH_MAIL = 256 * 1024;
const DEDUPE_KEY = /^[A-Za-z0-9._:-]{1,120}$/;
const MAX_LINK = 2000;
const MAX_EXCLUDED = 50;
const MAX_CHECK_IDS = 200;
const ROLES = ["owner", "admin"];
const PRIORITIES = ["low", "normal", "high"];
/** Fields a person notification may carry. Anything else is left out of the body. */
const OPERATOR_ONLY = ["title", "body", "sensitive", "actions"];

const NOT_CONFIGURED = "NOTIFY_NOT_CONFIGURED";

// --- notify --------------------------------------------------------------------------------

/** Sends one notification to a person or to the owners/admins of an organisation. Never throws. */
export async function notify(input: NotifyInput, options?: NotifyOptions): Promise<NotifyResult> {
  try {
    return await send(input, options);
  } catch {
    // Unreachable by design; the promise to the caller is "never throws".
    writeLog(options, `notify=failed type=- reason=unavailable status=- code=INTERNAL`);
    return failure("unavailable", null, "INTERNAL");
  }
}

async function send(input: NotifyInput, options: NotifyOptions | undefined): Promise<NotifyResult> {
  const type = isRecord(input) && typeof input.type === "string" ? input.type : null;
  const body = isRecord(input) ? personBody(input as NotifyInput) : null;
  if (!body) {
    writeLog(options, `notify=failed type=${field(type)} reason=invalid status=- code=VALIDATION`);
    return failure("invalid", null, "VALIDATION");
  }
  const config = resolveDoorConfig(options?.config);
  if (!config) {
    writeLogOnce(options, NOT_CONFIGURED, `notify=failed type=${field(type)} reason=not_configured status=- code=${NOT_CONFIGURED}`);
    return failure("not_configured", null, NOT_CONFIGURED);
  }
  const outcome = await callDoor(config, "POST", "/api/v1/notify", body, options);
  if (outcome.kind === "answer" && outcome.status >= 200 && outcome.status < 300) {
    const result = readAnswer(outcome.body);
    if (result) return result;
    writeLog(options, `notify=failed type=${field(type)} reason=unavailable status=${outcome.status} code=BAD_RESPONSE`);
    return failure("unavailable", outcome.status, "BAD_RESPONSE");
  }
  const failed = failureOf(outcome);
  writeLog(options, `notify=failed type=${field(type)} reason=${failed.reason} status=${field(failed.status)} code=${field(failed.code)}`);
  if (failed.code === "NOTIFY_TYPE_UNKNOWN") {
    // Refused and never retried, so the event is lost: say once per type what fixes it (the
    // product's types are not registered on this door yet; B.13 rollout rule).
    writeLogOnce(
      options,
      `NOTIFY_TYPE_UNKNOWN:${field(type)}`,
      `notify=type_unknown type=${field(type)} code=NOTIFY_TYPE_UNKNOWN hint=register_types_then_restart`,
    );
  }
  return failed;
}

/**
 * The request body for a valid input, or null. The same rules the door applies (B.4.1), so a
 * broken call is caught before it travels; the door stays the authority.
 */
function personBody(input: NotifyInput): Record<string, unknown> | null {
  const raw = input as unknown as Record<string, unknown>;
  if (OPERATOR_ONLY.some((name) => raw[name] !== undefined)) return null;
  const recipient = recipientOf(input.recipient);
  if (!recipient) return null;
  if (!isTypeKey(input.type)) return null;
  const texts = textsOf(input.texts);
  if (!texts) return null;
  if (typeof input.dedupeKey !== "string" || !DEDUPE_KEY.test(input.dedupeKey)) return null;
  if (input.priority !== undefined && !PRIORITIES.includes(input.priority)) return null;
  if (input.link !== undefined && input.link !== null && !isSendableLink(input.link)) return null;
  const email = input.email === undefined ? undefined : mailOf(input.email);
  if (email === null) return null;

  const body: Record<string, unknown> = { recipient, type: input.type, texts };
  if (typeof input.link === "string") body.link = input.link;
  if (input.priority !== undefined) body.priority = input.priority;
  body.dedupeKey = input.dedupeKey;
  if (email) body.email = email;
  const limit = email ? MAX_BODY_BYTES_WITH_MAIL : MAX_BODY_BYTES;
  return byteLength(JSON.stringify(body)) <= limit ? body : null;
}

function recipientOf(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (value.kind === "user") {
    if (!isUuid(value.userId) || !isUuid(value.organisationId)) return null;
    if (value.excludeUserIds !== undefined || value.roles !== undefined) return null;
    return { kind: "user", userId: value.userId, organisationId: value.organisationId };
  }
  if (value.kind === "organisation") {
    if (!isUuid(value.organisationId)) return null;
    const roles = value.roles;
    if (!Array.isArray(roles) || roles.length === 0 || new Set(roles).size !== roles.length) return null;
    if (!roles.every((role) => ROLES.includes(role as string))) return null;
    const result: Record<string, unknown> = { kind: "organisation", organisationId: value.organisationId, roles: [...roles] };
    if (value.excludeUserIds !== undefined) {
      const excluded = value.excludeUserIds;
      if (!Array.isArray(excluded) || excluded.length > MAX_EXCLUDED || !excluded.every(isUuid)) return null;
      result.excludeUserIds = [...excluded];
    }
    return result;
  }
  return null;
}

function textsOf(value: unknown): Record<string, { title: string; body: string }> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, { title: string; body: string }> = {};
  for (const locale of ["en", "de"]) {
    const text = value[locale];
    if (!isRecord(text) || typeof text.title !== "string" || typeof text.body !== "string") return null;
    if (text.title.trim() === "" || text.title.length > 120 || /[\r\n]/.test(text.title)) return null;
    if (text.body.trim() === "" || text.body.length > 1000) return null;
    out[locale] = { title: text.title, body: text.body };
  }
  return out;
}

function mailOf(value: unknown): Record<string, { html: string; text: string }> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, { html: string; text: string }> = {};
  for (const locale of ["en", "de"]) {
    const part = value[locale];
    if (!isRecord(part) || typeof part.html !== "string" || typeof part.text !== "string") return null;
    if (part.html.length < 1 || part.html.length > 200_000 || part.text.length < 1 || part.text.length > 100_000) return null;
    out[locale] = { html: part.html, text: part.text };
  }
  return out;
}

/**
 * A name under `.localhost`, which never leaves this computer (RFC 6761). Every label has to say
 * something, and a dot at the end is another name.
 */
const UNDER_LOCALHOST = /^(?:[^.]+\.)+localhost$/;

/**
 * An absolute https URL without credentials, or plain http to localhost, a name under
 * `.localhost` or 127.0.0.1 (the door accepts those only in local mode). Decided on the parsed
 * host name. The host list itself is the door's rule (B.4.2).
 */
function isSendableLink(value: unknown): boolean {
  if (typeof value !== "string" || value.length > MAX_LINK) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || UNDER_LOCALHOST.test(url.hostname);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readAnswer(body: unknown): NotifyResult | null {
  const data = envelopeData(body);
  if (!data || typeof data.id !== "string" || data.id === "") return null;
  if (data.state === "queued") {
    return { ok: true, id: data.id, state: "queued", deduplicated: false, recipients: null, skipped: null, channels: null };
  }
  if (data.state !== "planned") return null;
  const skipped: Partial<Record<NotifySkipReason, number>> = {};
  if (isRecord(data.skipped)) {
    for (const reason of NOTIFY_SKIP_REASONS) {
      const value = data.skipped[reason];
      if (typeof value === "number" && Number.isFinite(value)) skipped[reason] = value;
    }
  }
  const channels: NotifyChannelCounts = {
    inapp: { stored: 0 },
    email: { queued: 0, deferred: 0, skipped: 0 },
    webpush: { queued: 0, deferred: 0, skipped: 0 },
  };
  if (Array.isArray(data.channels)) {
    for (const entry of data.channels) {
      if (!isRecord(entry)) continue;
      if (entry.channel === "inapp") channels.inapp = { stored: count(entry.stored) };
      if (entry.channel === "email" || entry.channel === "webpush") {
        channels[entry.channel] = { queued: count(entry.queued), deferred: count(entry.deferred), skipped: count(entry.skipped) };
      }
    }
  }
  return {
    ok: true,
    id: data.id,
    state: "planned",
    deduplicated: data.deduplicated === true,
    recipients: count(data.recipients),
    skipped,
    channels,
  };
}

// --- dedupe key -----------------------------------------------------------------------------

const MAX_KEY = 120;
const KEEP = 77;
const HASH_CHARS = 42;
/**
 * Between the kept beginning and the hash of a shortened key. The contract text (B.11.3) names
 * "~", but the door's own rule for a key is `[A-Za-z0-9._:-]` (B.4.1), which refuses "~": a key
 * shortened with "~" would never be accepted. "." is inside the rule.
 */
const SHORTENED_MARK = ".";

/**
 * A stable dedupe key from the event: parts joined with ":", every character outside
 * `[A-Za-z0-9._-]` inside a part replaced by "-". Longer than 120 characters: the first 77, ".",
 * and 42 characters of the base64url SHA-256 of the full key, so a retry finds the same key.
 * Build keys from ids only, never from names, addresses or free text (B.4.4).
 */
export function notifyDedupeKey(...parts: Array<string | number>): string {
  const cleaned = parts.map((part) => String(part).replace(/[^A-Za-z0-9._-]/g, "-"));
  let key = cleaned.join(":");
  if (key === "") key = "-";
  if (key.length <= MAX_KEY) return key;
  const hash = createHash("sha256").update(key, "utf8").digest("base64url").slice(0, HASH_CHARS);
  return `${key.slice(0, KEEP)}${SHORTENED_MARK}${hash}`;
}

// --- channel check --------------------------------------------------------------------------

/**
 * Asks the door who of these people would get `type` by e-mail or browser push (B.4.8), before
 * composing something costly (the LeadLab digests). Ids that may not receive the type are
 * absent from the answer. Never throws; same reasons as `notify`.
 */
export async function checkNotificationChannels(
  input: { type: string; organisationId: string; userIds: string[] },
  options?: NotifyOptions,
): Promise<NotifyCheckResult> {
  try {
    return await check(input, options);
  } catch {
    writeLog(options, `notify_check=failed type=- reason=unavailable status=- code=INTERNAL`);
    return failure("unavailable", null, "INTERNAL");
  }
}

async function check(
  input: { type: string; organisationId: string; userIds: string[] },
  options: NotifyOptions | undefined,
): Promise<NotifyCheckResult> {
  const valid =
    isRecord(input) &&
    isTypeKey(input.type) &&
    isUuid(input.organisationId) &&
    Array.isArray(input.userIds) &&
    input.userIds.length >= 1 &&
    input.userIds.length <= MAX_CHECK_IDS &&
    input.userIds.every(isUuid);
  const type = isRecord(input) && typeof input.type === "string" ? input.type : null;
  if (!valid) {
    writeLog(options, `notify_check=failed type=${field(type)} reason=invalid status=- code=VALIDATION`);
    return failure("invalid", null, "VALIDATION");
  }
  const config = resolveDoorConfig(options?.config);
  if (!config) {
    writeLogOnce(options, NOT_CONFIGURED, `notify_check=failed type=${field(type)} reason=not_configured status=- code=${NOT_CONFIGURED}`);
    return failure("not_configured", null, NOT_CONFIGURED);
  }
  const body = { type: input.type, organisationId: input.organisationId, userIds: [...input.userIds] };
  const outcome = await callDoor(config, "POST", "/api/v1/notify/check", body, options);
  if (outcome.kind === "answer" && outcome.status >= 200 && outcome.status < 300) {
    const data = envelopeData(outcome.body);
    if (data && Array.isArray(data.people)) {
      const people: NotifyCheckPerson[] = [];
      for (const entry of data.people) {
        if (
          isRecord(entry) &&
          typeof entry.userId === "string" &&
          typeof entry.email === "boolean" &&
          typeof entry.webpush === "boolean" &&
          typeof entry.timezone === "string"
        ) {
          people.push({ userId: entry.userId, email: entry.email, webpush: entry.webpush, timezone: entry.timezone });
        }
      }
      return { ok: true, people };
    }
    writeLog(options, `notify_check=failed type=${field(type)} reason=unavailable status=${outcome.status} code=BAD_RESPONSE`);
    return failure("unavailable", outcome.status, "BAD_RESPONSE");
  }
  const failed = failureOf(outcome);
  writeLog(options, `notify_check=failed type=${field(type)} reason=${failed.reason} status=${field(failed.status)} code=${field(failed.code)}`);
  return failed;
}

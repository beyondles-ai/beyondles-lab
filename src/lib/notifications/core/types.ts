/**
 * notifications, core: the shapes of the product side of the platform notification door
 * (platform-api `docs/notify.md`, Part B, section B.11.3; Dev #474).
 *
 * Pure module: types and a few constant lists, no I/O.
 */

/** Who gets a notification. The organisation is always the one that OWNS the object of the event. */
export type NotifyRecipient =
  | { kind: "user"; userId: string; organisationId: string }
  | {
      kind: "organisation";
      organisationId: string;
      /** Non-empty subset of owner and admin. `member` does not exist here: no broadcast to everybody. */
      roles: Array<"owner" | "admin">;
      /** At most 50, e.g. "the admins minus the submitter". */
      excludeUserIds?: string[];
    };

export interface NotifyTexts {
  /** 1 to 120 characters, one line, plain text. */
  title: string;
  /** 1 to 1000 characters, newline and tab allowed, plain text (never HTML or Markdown). */
  body: string;
}

/** One language of the rich mail part (B.4.7). */
export interface NotifyMailPart {
  /** 1 to 200000 characters. The product's own template HTML; the door cleans it. */
  html: string;
  /** 1 to 100000 characters. */
  text: string;
}

export type NotifyPriority = "low" | "normal" | "high";

export interface NotifyInput {
  recipient: NotifyRecipient;
  /** `<product>.<area>.<name>`, registered by this product (B.3). */
  type: string;
  /** Both languages, always: the sender never knows the person's language. */
  texts: { en: NotifyTexts; de: NotifyTexts };
  /** Absolute https URL on a product host (B.4.2), or nothing. */
  link?: string | null;
  /** Overrides the type's importance for this one notification. */
  priority?: NotifyPriority;
  /** Built from the event, never from the time of sending: `notifyDedupeKey(...)` (B.4.4). */
  dedupeKey: string;
  /** Rich mail part (B.4.7), both languages. */
  email?: { en: NotifyMailPart; de: NotifyMailPart };
}

export type NotifySkipReason = "no_access" | "not_member" | "organisation_inactive" | "duplicate" | "person_cap";

export interface NotifyChannelCounts {
  inapp: { stored: number };
  email: { queued: number; deferred: number; skipped: number };
  webpush: { queued: number; deferred: number; skipped: number };
}

/**
 * Why a call did not reach a usable answer:
 * - `not_configured`: no `PLATFORM_API_URL` / `PLATFORM_API_KEY` here (logged once per process)
 * - `invalid`: the input broke the contract (checked locally first, or the door's 400): a bug
 * - `refused`: 401, 403, 409, 422, a 404 with the door's own error envelope (a wrong path on the
 *   door) and every other 4xx except 429: a bug or a config error
 * - `rate_limited`: 429
 * - `unavailable`: 5xx, a 404 without the door's envelope (a proxy page, nothing behind the
 *   address yet), network error, time-out, an answer that cannot be read
 *
 * A caller whose event was retried before Dev #474 keeps that retry for `unavailable` and
 * `rate_limited` and sends again later with the SAME `dedupeKey` (B.4.6).
 */
export type NotifyFailureReason = "not_configured" | "invalid" | "refused" | "rate_limited" | "unavailable";

export interface NotifyFailure {
  ok: false;
  reason: NotifyFailureReason;
  /** HTTP status of the door, or null when there was none (local check, network, no config). */
  status: number | null;
  /** The door's error code (`NOTIFY_TYPE_UNKNOWN`), or a local one (`VALIDATION`, `TIMEOUT`, `NETWORK`). */
  code: string | null;
}

export type NotifyResult =
  | {
      ok: true;
      id: string;
      state: "planned";
      deduplicated: boolean;
      recipients: number;
      skipped: Partial<Record<NotifySkipReason, number>>;
      channels: NotifyChannelCounts;
    }
  | { ok: true; id: string; state: "queued"; deduplicated: false; recipients: null; skipped: null; channels: null }
  | NotifyFailure;

export interface NotifyCheckPerson {
  userId: string;
  /** Effective preference, not the outcome (quiet hours, caps and the address are decided at the send). */
  email: boolean;
  webpush: boolean;
  /** The person's profile time zone. */
  timezone: string;
}

export type NotifyCheckResult = { ok: true; people: NotifyCheckPerson[] } | NotifyFailure;

export interface NotifyDoorConfig {
  /** platform-api base URL, e.g. `https://api.beyondles.ai`. */
  platformUrl: string;
  /** The product's own service key. */
  apiKey: string;
}

export interface NotifyOptions {
  /** Default: `PLATFORM_API_URL` / `PLATFORM_API_KEY` from `process.env`, read at call time. */
  config?: NotifyDoorConfig;
  fetchImpl?: typeof fetch;
  /** Per call to the door. Default 5000. */
  timeoutMs?: number;
  /** Default: `console.warn`. Receives one line without texts, addresses or tokens. */
  log?: (line: string) => void;
}

export interface NotifyGroupDefinition {
  /** `[a-z0-9][a-z0-9_-]{0,39}`, unique in the definition. */
  key: string;
  /** 1 to 60 characters each, one line. */
  labels: { en: string; de: string };
}

export interface NotifyTypeDefinition {
  /** `<product>.<area>.<name>`, first segment = the product. */
  key: string;
  /** A `groups[].key` of the same definition. */
  group: string;
  /** 1 to 80 characters each, one line. German uses "Sie". */
  labels: { en: string; de: string };
  /** 1 to 240 characters each, one line. */
  descriptions: { en: string; de: string };
  importance: NotifyPriority;
  /**
   * `email: true` only for a type that is an e-mail today (the door's `MAIL_TODAY_TYPES`);
   * `webpush` is always false. The bell (`inapp`) is never listed: always on.
   */
  defaultChannels: { email: boolean; webpush: boolean };
}

/** A product's whole list of types, kept in ONE file of the product (B.11.3). */
export interface NotifyDefinition {
  /** 1..2147483647, raised by 1 whenever the list changes (B.3.2). */
  definitionVersion: number;
  /** `notifyDefinitionHash({ definitionVersion, groups, types })`, committed next to the list. */
  definitionHash: string;
  groups: NotifyGroupDefinition[];
  types: NotifyTypeDefinition[];
}

export type RegisterResult =
  | { ok: true; created: number; updated: number; unchanged: number; retired: number; revived: number }
  | {
      ok: false;
      status: number | null;
      code: string | null;
      /** True when background attempts were scheduled (5xx, network, time-out, 429 with `retry`). */
      retrying: boolean;
    };

export interface RegisterOptions extends NotifyOptions {
  /** Default true: retry 5xx, network errors and 429 every 60 s, up to 10 times, in the background. */
  retry?: boolean;
}

/** The skip reasons the door answers today, in a fixed order. */
export const NOTIFY_SKIP_REASONS: readonly NotifySkipReason[] = [
  "no_access",
  "not_member",
  "organisation_inactive",
  "duplicate",
  "person_cap",
];

import "server-only";

import { readDoorConfig } from "@/lib/platform/door";
import { purposeFor } from "@/lib/platform/llm";
import { mailDoorMode, mailMustSend } from "@/lib/platform/mail-door";

/**
 * The mail door of the platform: `POST /api/mail/send`.
 *
 * WHY NOT SEND YOURSELF: the platform resolves the sender against the
 * organisation's VERIFIED mail domains, books every message, deduplicates via
 * `idempotencyKey` in a 24 h window and receives the provider's delivery
 * events. Rebuilding that in a Lab means a second place holding a mail key.
 *
 * NEVER REPEAT A SEND WITHOUT AN `idempotencyKey`. A timeout does not mean
 * "not sent" — the platform may already have handed the mail to the
 * provider. Build the key from something stable (`<recordId>:<kind>`, not a
 * timestamp), at most 128 characters. With a key a network error may be
 * retried; without one this function makes exactly ONE attempt.
 *
 * NEVER THROWS. An error comes back as a result so the caller can leave its
 * record untouched and try again in the next run.
 *
 * THE SWITCH (src/lib/platform/mail-door.ts): with the platform door configured,
 * `PLATFORM_MAIL_ENABLED` unset, empty, `true`, `1`, `yes` or `on` sends;
 * `false`, `0`, `no` or `off` is off; any other value is a configuration error
 * and counts as off. `log` (a staging server may set it) answers `ok` with
 * `mode: "skipped"`. Off in a production process answers the failure
 * `MAIL_DOOR_OFF` (never "skipped", so no customer mail is lost silently);
 * off locally or in tests answers "skipped".
 */

export interface MailAddress {
  email: string;
  name?: string;
}

/** The sender: at least one of address and display name (docs/FRAME.md 7c). */
export type MailSender = { email: string; name?: string } | { email?: undefined; name: string };

export interface MailRequest {
  organisationId: string;
  /** The action part; the Lab key is prefixed automatically. */
  action: string;
  to: MailAddress[];
  /** Copies; the door accepts up to 50 each and books them with the message. */
  cc?: MailAddress[];
  /** Blind copies, same rules as `cc`. */
  bcc?: MailAddress[];
  subject: string;
  text?: string;
  html?: string;
  idempotencyKey: string;
  replyTo?: MailAddress;
  /** An own address, a display name alone (sent from the platform address), or both. */
  from?: MailSender;
  /** Fail with 403 instead of sending "via Beyondles" from an unverified domain. */
  strictFrom?: boolean;
  headers?: Record<string, string>;
  metadata?: Record<string, string>;
  /** The acting person, booked with the message by the platform. */
  userId?: string;
  /** Up to 10 files, 7 MB in total (checked by the door), plain file names. */
  attachments?: MailAttachment[];
}

export interface MailAttachment {
  filename: string;
  contentBase64: string;
  contentType: string;
}

export type MailResult =
  | { ok: true; messageId: string | null; mode: string | null }
  | { ok: false; status: number; code: string; message: string };

const TIMEOUT_MS = 15_000;

type DoorEnv = Parameters<typeof readDoorConfig>[0];

export async function sendMail(
  request: MailRequest,
  fetchImpl: typeof fetch = fetch,
  /** The server settings to read the door from; default the process settings (tests and jobs inject theirs). */
  env?: DoorEnv,
): Promise<MailResult> {
  const config = readDoorConfig(env);
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  if (!request.idempotencyKey || request.idempotencyKey.length > 128) {
    return { ok: false, status: 400, code: "VALIDATION", message: "idempotencyKey is required (1–128 characters)." };
  }
  if (request.attachments?.some((a) => !a.filename.trim() || /[/\\]/.test(a.filename))) {
    return { ok: false, status: 400, code: "VALIDATION", message: "An attachment needs a plain file name." };
  }
  const switchMode = mailDoorMode(env);
  if (switchMode !== "on") {
    if ((switchMode === "off" || switchMode === "invalid") && mailMustSend(env)) {
      // The message names the setting only, never an address or a key.
      return {
        ok: false,
        status: 503,
        code: "MAIL_DOOR_OFF",
        message: switchMode === "invalid"
          ? "Mail is off on this server (PLATFORM_MAIL_ENABLED has a value that is not understood); nothing was sent."
          : "Mail is switched off on this server (PLATFORM_MAIL_ENABLED is off); nothing was sent.",
      };
    }
    console.info(`[mail] not sent, mail door ${switchMode}: ${purposeFor(request.action)}`);
    return { ok: true, messageId: null, mode: "skipped" };
  }

  const attempts = 2; // one retry on a network error — the key makes it safe
  let last: MailResult = { ok: false, status: 0, code: "NETWORK", message: "no attempt made" };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let res: Response;
    try {
      res = await fetchImpl(`${config.baseUrl}/api/mail/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": config.apiKey },
        body: JSON.stringify({
          organisationId: request.organisationId,
          purpose: purposeFor(request.action),
          to: request.to,
          cc: request.cc,
          bcc: request.bcc,
          subject: request.subject,
          text: request.text,
          html: request.html,
          idempotencyKey: request.idempotencyKey,
          replyTo: request.replyTo,
          from: request.from,
          strictFrom: request.strictFrom,
          headers: request.headers,
          metadata: request.metadata,
          userId: request.userId,
          attachments: request.attachments,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      last = { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
      continue;
    }

    const envelope = (await res.json().catch(() => null)) as
      | { success?: boolean; data?: { messageId?: unknown; mode?: unknown }; error?: { code?: string; message?: string } }
      | null;

    if (res.ok && envelope?.success === true) {
      const id = envelope.data?.messageId;
      const mode = envelope.data?.mode;
      return {
        ok: true,
        messageId: typeof id === "string" ? id : null,
        mode: typeof mode === "string" ? mode : null,
      };
    }
    last = {
      ok: false,
      status: res.status,
      code: envelope?.error?.code ?? `HTTP_${res.status}`,
      message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
    };
    // 429/503: the platform itself answered, it had not sent. Everything
    // else is final.
    if (res.status !== 429 && res.status !== 503) return last;
  }
  return last;
}

export type MailStatusResult =
  | { ok: true; messageId: string; status: string }
  | { ok: false; status: number; code: string; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The delivery status of one message the Lab sent:
 * `GET /api/mail/status/:messageId` (queued, sent, delivered, bounced, ...).
 * The door shows a Lab only its own messages. Never throws. The platform
 * answers only for a uuid (the `messageId` that `sendMail` returned); any
 * other id is refused here with 400 before a call, as the door would.
 */
export async function getMailStatus(
  messageId: string,
  fetchImpl: typeof fetch = fetch,
  env?: DoorEnv,
): Promise<MailStatusResult> {
  const config = readDoorConfig(env);
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  if (!UUID.test(messageId)) return { ok: false, status: 400, code: "VALIDATION", message: "messageId must be a uuid." };
  try {
    const res = await fetchImpl(`${config.baseUrl}/api/mail/status/${messageId}`, {
      headers: { "X-API-Key": config.apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const envelope = (await res.json().catch(() => null)) as
      | { success?: boolean; data?: { status?: unknown }; error?: { code?: string; message?: string } }
      | null;
    if (res.ok && envelope?.success === true && typeof envelope.data?.status === "string") {
      return { ok: true, messageId, status: envelope.data.status };
    }
    return {
      ok: false,
      status: res.status,
      code: envelope?.error?.code ?? `HTTP_${res.status}`,
      message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
    };
  } catch (error) {
    return { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
  }
}

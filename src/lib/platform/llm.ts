import "server-only";

import { LAB_KEY } from "@/lib/lab";
import { readDoorConfig } from "@/lib/platform/door";

/**
 * The AI door of the platform: `POST /api/llm/complete`.
 *
 * A Lab holds NO provider key and NO provider SDK. The Lab names WHAT it
 * needs (`useCase`, such as `general`, `writing` or `verification`) and HOW
 * GOOD it must be (`level`: `economy`, `workhorse`, `frontier`); the platform
 * picks provider and model from the catalogue, applies the customer's rules
 * (third-country providers off by default), books the cost to the
 * organisation and the purpose, and the Suite shows it — the Lab does nothing
 * for cost reporting. A customer's explicit choice goes as `model` (with
 * `fallback`), never as a provider key.
 *
 * `tier` is the old vocabulary (`fast`/`balanced`/`best`). It still works for
 * existing callers and is translated here into `useCase: "general"` plus the
 * level the platform maps it to (`fast` = economy, `balanced` = workhorse,
 * `best` = frontier, platform-api `src/llm/use-cases.js`); the wire only ever
 * carries `useCase` + `level`. New code passes `useCase` + `level`.
 *
 * Purposes are `<lab>.<action>`, lower-case, stable: they are the ledger key
 * the Suite groups costs by. Renaming one splits a customer's cost history.
 *
 * A message's `content` is a string, or an array of blocks: `text`, `image`
 * and `document` (base64, in user messages only). The door passes a PDF to
 * the model as it is, turns Word, PowerPoint and Excel files into text, and
 * stores nothing (platform-api `src/llm/normalize.js`, `src/llm/files/`). A
 * request with an image or a PDF goes only to a model that reads it; when no
 * allowed model does, the door answers `422 MODEL_NO_FILE_SUPPORT`, so a
 * caller that can live without the file should ask again without it.
 * `complete` refuses what the door would refuse for size and shape before
 * any call (`checkContent`, the `LLM_*` limits below).
 *
 * Retry only on 429/503, never on other 4xx, and never on the door's two
 * refusals (`AI_REFUSAL_CODES`); the error code is surfaced to the caller,
 * never swallowed. Between two attempts the door's own `retryAfterSeconds`
 * (or `Retry-After`) is waited, when it names one (`QUOTA_BUSY`, card #498).
 */

/** The quality levels of the platform's model choice. */
export type LlmLevel = "economy" | "workhorse" | "frontier";

/** @deprecated The old words; use `useCase` + `level`. Kept so existing callers keep working. */
export type LlmTier = "fast" | "balanced" | "best";

/** How an old tier word maps onto a level (the platform's own `LEVEL_ALIASES`). */
export const TIER_TO_LEVEL: Readonly<Record<LlmTier, LlmLevel>> = {
  fast: "economy",
  balanced: "workhorse",
  best: "frontier",
};

/** Text use cases every catalogue answers; the platform accepts further benchmark names. */
export type LlmUseCase = "general" | "coding" | "reasoning" | "writing" | "math" | "verification" | (string & {});

/** Without anything named: a general text task at the workhorse level (what `balanced` was). */
export const DEFAULT_USE_CASE: LlmUseCase = "general";
export const DEFAULT_LEVEL: LlmLevel = "workhorse";

/** The image types the door accepts (platform-api `src/llm/files/validate.js`, `IMAGE_TYPES`). */
export const LLM_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export type LlmImageMediaType = (typeof LLM_IMAGE_TYPES)[number];

/** The document types the door accepts (same file, `DOCUMENT_TYPES`): PDF, Word, PowerPoint, Excel. */
export const LLM_DOCUMENT_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
] as const;
export type LlmDocumentMediaType = (typeof LLM_DOCUMENT_TYPES)[number];

/**
 * The door's limits for files, mirrored so a Lab never sends what the door
 * refuses. Keep in step with platform-api: `src/llm/files/validate.js`
 * (`MAX_IMAGE_BYTES`, `MAX_PDF_BYTES`, `MAX_OFFICE_BYTES`, all 20 MB decoded;
 * `MAX_FILES_PER_REQUEST`; `MAX_NAME_LENGTH`) and `src/server.js`
 * (`LLM_COMPLETE_BODY_LIMIT`, the whole JSON body of `/api/llm/complete`).
 * The door also allows at most 100 PDF pages per request (`MAX_PDF_PAGES`,
 * `src/llm/files/prepare.js`); counting pages needs a PDF parser, so that one
 * is left to the door (`400 VALIDATION`).
 */
export const LLM_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const LLM_MAX_FILES_PER_REQUEST = 20;
export const LLM_MAX_FILE_NAME_LENGTH = 200;
export const LLM_MAX_BODY_BYTES = 50 * 1024 * 1024;

export interface LlmTextBlock {
  type: "text";
  /** Non-empty. */
  text: string;
}

export interface LlmImageBlock {
  type: "image";
  mediaType: LlmImageMediaType;
  /** Plain base64 of the file, without a `data:` prefix or line breaks. */
  data: string;
  /** Optional file name the model may see; at most 200 characters. */
  name?: string;
}

export interface LlmDocumentBlock {
  type: "document";
  mediaType: LlmDocumentMediaType;
  /** Plain base64 of the file, without a `data:` prefix or line breaks. */
  data: string;
  /** Optional file name the model may see; at most 200 characters. */
  name?: string;
}

export type LlmContentBlock = LlmTextBlock | LlmImageBlock | LlmDocumentBlock;

export interface LlmMessage {
  role: "user" | "assistant";
  /** Plain text, or blocks; `image` and `document` blocks only in a `user` message. */
  content: string | LlmContentBlock[];
}

export interface LlmRequest {
  organisationId: string;
  /** The action part; the Lab key is prefixed automatically. */
  action: string;
  messages: LlmMessage[];
  system?: string;
  /** What the call is for. Default `general`. Media use cases have their own door (`media.ts`). */
  useCase?: LlmUseCase;
  /** How good the model must be. Default `workhorse`. */
  level?: LlmLevel;
  /** @deprecated Use `useCase` + `level`; translated by `modelChoice`. */
  tier?: LlmTier;
  /** A model the CUSTOMER chose by name. Overrides `useCase`/`level`/`tier`. */
  model?: string;
  /** With `model` only: may another provider answer when that model's provider is down? Default `auto`. */
  fallback?: "auto" | "none";
  maxTokens?: number;
  temperature?: number;
  /**
   * `batch`: nobody waits for this answer (a background job). The door then waits out a provider rate limit
   * for up to 110 s instead of failing after 3 s (platform-api docs/API.md, `patience`). Omit it for any call
   * a person waits for: the field is then not sent at all. Only `complete` sends it, never a stream.
   */
  patience?: "interactive" | "batch";
  /** The acting person, for the ledger. Omit for worker calls. */
  userId?: string;
  metadata?: Record<string, string>;
  /**
   * Extension point (docs/FRAME.md 7c): `true` only for text that came back from
   * the platform's anonymise door. The door decides what it allows with it;
   * never set it on raw customer text.
   */
  anonymised?: boolean;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  costCents: number;
}

export type LlmResult =
  | {
      ok: true;
      text: string;
      model: string;
      provider: string;
      usage: LlmUsage;
      ledgerId: string | null;
      /**
       * `true` when the model stopped at the output limit and the text is cut
       * (a JSON answer is then usually incomplete). Absent otherwise.
       */
      truncated?: boolean;
      /** The provider's own stop reason (`end_turn`, `max_tokens`, `length`, ...), when the door sent one. */
      stopReason?: string;
    }
  | { ok: false; status: number; code: string; message: string };

const TIMEOUT_MS = 120_000;
const RETRY_STATUSES = new Set([429, 503]);
const MAX_ATTEMPTS = 3;
/**
 * Card #498: when the door says how long to wait (`error.details.retryAfterSeconds`
 * in the envelope, or a `Retry-After` header in seconds), the next attempt waits
 * that long instead of the short fixed pause. The platform answers
 * `503 QUOTA_BUSY` with about 5 seconds when it could not reserve the call's
 * quota in time; nothing ran. A door that names more than this is not asked
 * again (the answer is returned at once), so an odd answer never holds a
 * request for minutes.
 */
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * The door refuses a call on purpose when the organisation's package is used
 * up (`USAGE_LIMIT_REACHED`, HTTP 402) or a spending ceiling is reached
 * (`QUOTA_EXCEEDED`, HTTP 429). Both are a stop, not a crash: repeating the
 * call gets the same answer, so they are never retried, and the person gets
 * the calm message `common.aiUnavailable` (no money, package or limit words;
 * the door's own message can contain amounts and is never shown).
 */
export const AI_REFUSAL_CODES = ["USAGE_LIMIT_REACHED", "QUOTA_EXCEEDED"] as const;

export type AiRefusalCode = (typeof AI_REFUSAL_CODES)[number];

/**
 * The refusal code of a failed door call (a `DoorFailure` / `LlmResult`) or of
 * a thrown error that carries a `code`, or `null` for anything else. Matches
 * the CODE only, never the status: a refusal that arrives inside a stream can
 * carry another status.
 */
export function aiRefusalCode(error: unknown): AiRefusalCode | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (AI_REFUSAL_CODES as readonly string[]).includes(code) ? (code as AiRefusalCode) : null;
}

/**
 * Card #498: the door was busy (`QUOTA_BUSY`, HTTP 503): it could not reserve
 * the call in time and did nothing. `postDoor` has already waited and asked
 * again; when it is still busy, the person gets the friendly
 * `common.aiBusy` ("One moment, please …"), never an error and never the
 * door's own message. Not a refusal: the person may simply try again.
 */
export const AI_BUSY_CODES = ["QUOTA_BUSY"] as const;

export type AiBusyCode = (typeof AI_BUSY_CODES)[number];

/** The busy code of a failed door call or a thrown error, or `null` (the code only, like `aiRefusalCode`). */
export function aiBusyCode(error: unknown): AiBusyCode | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (AI_BUSY_CODES as readonly string[]).includes(code) ? (code as AiBusyCode) : null;
}

/**
 * The model choice of one request as the door expects it: exactly one of
 * `{ model, fallback }` and `{ useCase, level }` (platform-api
 * `validateChoice`). An explicit `level` wins over an old `tier`.
 */
export function modelChoice(
  request: Pick<LlmRequest, "useCase" | "level" | "tier" | "model" | "fallback">,
): { model: string; fallback: "auto" | "none" } | { useCase: string; level: LlmLevel } {
  if (request.model) return { model: request.model, fallback: request.fallback ?? "auto" };
  const level = request.level ?? (request.tier ? TIER_TO_LEVEL[request.tier] : undefined) ?? DEFAULT_LEVEL;
  return { useCase: request.useCase ?? DEFAULT_USE_CASE, level };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_TYPE_SET: ReadonlySet<string> = new Set(LLM_IMAGE_TYPES);
const DOCUMENT_TYPE_SET: ReadonlySet<string> = new Set(LLM_DOCUMENT_TYPES);

/** Decoded byte length of a well-formed base64 string. */
export function base64DecodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

/**
 * What the door would refuse in the message contents, as one sentence, or
 * `null` when they are fine. Mirrors platform-api `validateContent` and
 * `validateFileBlock` for shape and size (the door still checks the file's
 * first bytes against `mediaType`). Never echoes a file's data.
 */
export function checkContent(messages: readonly LlmMessage[]): string | null {
  let files = 0;
  for (const [i, message] of messages.entries()) {
    const content: unknown = message.content;
    if (typeof content === "string") continue;
    const at = `messages[${i}].content`;
    if (!Array.isArray(content) || content.length === 0) return `${at} must be a string or a non-empty array of blocks`;
    for (const [j, raw] of content.entries()) {
      const where = `${at}[${j}]`;
      const block = raw as Partial<Record<string, unknown>> | null;
      if (!block || typeof block !== "object") return `${where} must be a block`;
      if (block.type === "text") {
        if (typeof block.text !== "string" || block.text.trim() === "") return `${where}.text must be a non-empty string`;
        continue;
      }
      if (block.type !== "image" && block.type !== "document") return `${where}: unknown block type; allowed: text, image, document`;
      if (message.role !== "user") return `${where}: ${block.type} blocks are only allowed in user messages`;
      const allowed = block.type === "image" ? IMAGE_TYPE_SET : DOCUMENT_TYPE_SET;
      if (typeof block.mediaType !== "string" || !allowed.has(block.mediaType)) return `${where}.mediaType is not supported for ${block.type} blocks`;
      if (block.name !== undefined && (typeof block.name !== "string" || block.name.trim() === "" || block.name.length > LLM_MAX_FILE_NAME_LENGTH)) {
        return `${where}.name must be a non-empty string of at most ${LLM_MAX_FILE_NAME_LENGTH} characters`;
      }
      const data = block.data;
      if (typeof data !== "string" || data === "") return `${where}.data must be a non-empty base64 string`;
      if (data.length % 4 !== 0 || !BASE64.test(data)) return `${where}.data is not plain base64 (no data: prefix, no line breaks)`;
      if (base64DecodedBytes(data) > LLM_MAX_FILE_BYTES) return `${where}: the file is larger than ${LLM_MAX_FILE_BYTES / (1024 * 1024)} MB`;
      files += 1;
      if (files > LLM_MAX_FILES_PER_REQUEST) return `a request may carry at most ${LLM_MAX_FILES_PER_REQUEST} files`;
    }
  }
  return null;
}

export function purposeFor(action: string): string {
  const clean = action.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `${LAB_KEY}.${clean}`.slice(0, 120);
}

/** A failed door call: the platform's own code, or `DOOR_NOT_CONFIGURED`, `NETWORK`, `BAD_RESPONSE`. */
export interface DoorFailure {
  ok: false;
  /** HTTP status; 0 when the platform did not answer. */
  status: number;
  code: string;
  message: string;
  /** Card #498: how long the door asked to wait before the next attempt, when it named it. */
  retryAfterSeconds?: number;
}

export type DoorAnswer = { ok: true; data: Record<string, unknown> } | DoorFailure;

export interface DoorCallOptions {
  timeoutMs?: number;
  /**
   * May a network error or timeout be retried? Only for calls without a cost
   * or side effect (embeddings). A completion, an image or a transcription
   * may already have run and been billed when the answer got lost.
   */
  retryOnNetworkError?: boolean;
  /**
   * Never repeat the call, not even on 429/503: for a call where a 503 may
   * already have cost money (a video job start, platform-api docs "Video
   * jobs"). The caller repeats it itself with the same idempotency key.
   * `QUOTA_BUSY` is still waited for and asked again: the door answers it
   * before anything runs (card #498).
   */
  noRetry?: boolean;
  /** Fewer attempts than the default three on 429/503 (a `patience: "batch"` completion: the door already waited). */
  maxAttempts?: number;
  /** The door's body limit for this path: a larger JSON body is refused as `VALIDATION` without a call. */
  maxBodyBytes?: number;
  /** Tests: the pause between attempts. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * One JSON call to a door of the platform (`/api/llm/complete`,
 * `/api/media/*`, `/api/embeddings`): the Lab's service key, the platform
 * envelope, retry ONLY where the platform itself said it did nothing (429,
 * 503, but not the refusal codes), at most three attempts, waiting the
 * door's `retryAfterSeconds` between them when it names one. Never throws.
 */
export async function postDoor(
  path: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  options: DoorCallOptions = {},
): Promise<DoorAnswer> {
  const config = readDoorConfig();
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  const sleep = options.sleep ?? wait;
  const payload = JSON.stringify(body);
  if (options.maxBodyBytes !== undefined && Buffer.byteLength(payload, "utf8") > options.maxBodyBytes) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION",
      message: `The request is larger than ${Math.floor(options.maxBodyBytes / (1024 * 1024))} MB; send fewer or smaller files.`,
    };
  }

  let last: DoorFailure = { ok: false, status: 0, code: "NETWORK", message: "no attempt made" };
  const attempts = Math.min(options.maxAttempts ?? MAX_ATTEMPTS, MAX_ATTEMPTS);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let res: Response;
    try {
      res = await fetchImpl(`${config.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": config.apiKey },
        body: payload,
        cache: "no-store",
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (error) {
      // NO retry on a network error or timeout unless the caller says the
      // call is free of side effects: the platform may already have
      // completed and billed it. Only 429/503 (the platform itself answered,
      // it did nothing) are always retried below.
      last = { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
      if (!options.retryOnNetworkError) return last;
      if (attempt < attempts) await sleep(500 * attempt);
      continue;
    }

    const envelope = (await res.json().catch(() => null)) as
      | {
          success?: boolean;
          data?: Record<string, unknown>;
          error?: { code?: string; message?: string; details?: { retryAfterSeconds?: unknown } };
        }
      | null;

    if (res.ok && envelope?.success === true && envelope.data && typeof envelope.data === "object") {
      return { ok: true, data: envelope.data };
    }

    last = {
      ok: false,
      status: res.status,
      code: envelope?.error?.code ?? (res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}`),
      message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
    };
    const retryAfterSeconds = doorRetryAfterSeconds(envelope?.error?.details?.retryAfterSeconds, res.headers.get("retry-after"));
    if (retryAfterSeconds !== null) last.retryAfterSeconds = retryAfterSeconds;
    // A refusal is a decision (see AI_REFUSAL_CODES): the same answer again, never a retry.
    if ((options.noRetry && !aiBusyCode(last)) || !RETRY_STATUSES.has(res.status) || aiRefusalCode(last)) return last;
    // The door named a longer pause than a request waits: asking sooner only gets the same answer.
    if (retryAfterSeconds !== null && retryAfterSeconds * 1000 > MAX_RETRY_AFTER_MS) return last;
    if (attempt < attempts) await sleep(retryAfterSeconds === null ? 500 * attempt : retryAfterSeconds * 1000);
  }
  return last;
}

/**
 * The seconds the door asked to wait: the envelope's `retryAfterSeconds`
 * first, else a `Retry-After` header in seconds (a date form is ignored).
 * `null` when neither names a finite, non-negative number.
 */
function doorRetryAfterSeconds(fromBody: unknown, fromHeader: string | null): number | null {
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody >= 0) return fromBody;
  if (fromHeader !== null && /^\s*\d+(\.\d+)?\s*$/.test(fromHeader)) return Number(fromHeader);
  return null;
}

/**
 * A number from a foreign answer: only finite, non-negative values count.
 * Anything else (`"n/a"`, `null`, NaN, Infinity, negative) is 0, so a NaN
 * never reaches a cost figure.
 */
export function safeNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function complete(
  request: LlmRequest,
  fetchImpl: typeof fetch = fetch,
  options: Pick<DoorCallOptions, "sleep"> = {},
): Promise<LlmResult> {
  // Refused here what the door would refuse anyway: no call, no cost, a clear message.
  const problem = checkContent(request.messages);
  if (problem) return { ok: false, status: 400, code: "VALIDATION", message: problem };
  const answer = await postDoor(
    "/api/llm/complete",
    {
      organisationId: request.organisationId,
      purpose: purposeFor(request.action),
      messages: request.messages,
      system: request.system,
      ...modelChoice(request),
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      userId: request.userId,
      metadata: request.metadata,
      ...(request.patience !== undefined ? { patience: request.patience } : {}),
      ...(request.anonymised === true ? { anonymised: true } : {}),
    },
    fetchImpl,
    {
      timeoutMs: TIMEOUT_MS,
      sleep: options.sleep,
      maxBodyBytes: LLM_MAX_BODY_BYTES,
      // A batch call: the door already waited up to 110 s; one retry stays for a door restart.
      ...(request.patience === "batch" ? { maxAttempts: 2 } : {}),
    },
  );
  if (!answer.ok) return answer;
  const d = answer.data;
  const usage = (d.usage ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    text: String(d.text ?? ""),
    model: String(d.model ?? ""),
    provider: String(d.provider ?? ""),
    usage: {
      inputTokens: safeNumber(usage.inputTokens),
      outputTokens: safeNumber(usage.outputTokens),
      costCents: safeNumber(usage.costCents),
    },
    ledgerId: typeof d.ledgerId === "string" ? d.ledgerId : null,
    ...outputLimitFields(d),
  };
}

/**
 * The streamed answer of the same door (`stream: true`, platform-api
 * `src/routes/llm.js`): every `delta` text goes to `onDelta` the moment it
 * arrives, the `done` event gives the same result as `complete`. Never
 * throws: an `error` event, a JSON refusal before the stream, or a stream
 * that ends without `done` (`STREAM_CUT`) come back as a typed failure.
 * No retry at all: once the stream is open the platform may already have
 * billed the call, and a refusal is a decision.
 */
export async function streamComplete(
  request: LlmRequest,
  onDelta: (text: string) => void,
  fetchImpl: typeof fetch = fetch,
  options: { signal?: AbortSignal } = {},
): Promise<LlmResult> {
  const problem = checkContent(request.messages);
  if (problem) return { ok: false, status: 400, code: "VALIDATION", message: problem };
  const config = readDoorConfig();
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  const payload = JSON.stringify({
    organisationId: request.organisationId,
    purpose: purposeFor(request.action),
    messages: request.messages,
    system: request.system,
    ...modelChoice(request),
    maxTokens: request.maxTokens,
    temperature: request.temperature,
    userId: request.userId,
    metadata: request.metadata,
    ...(request.anonymised === true ? { anonymised: true } : {}),
    stream: true,
  });
  if (Buffer.byteLength(payload, "utf8") > LLM_MAX_BODY_BYTES) {
    return { ok: false, status: 400, code: "VALIDATION", message: "The request is too large; send fewer or smaller files." };
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}/api/llm/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", "X-API-Key": config.apiKey },
      body: payload,
      cache: "no-store",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (error) {
    return { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
  }
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.includes("text/event-stream") || !res.body) {
    const envelope = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    return {
      ok: false,
      status: res.status,
      code: envelope?.error?.code ?? (res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}`),
      message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
    };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        let event = "message";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data) continue;
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (event === "delta") {
          if (typeof parsed.text === "string") onDelta(parsed.text);
        } else if (event === "error") {
          void reader.cancel().catch(() => {
            // The answer is already complete; a failed cancel of the finished stream changes nothing for the caller.
          });
          return { ok: false, status: 502, code: String(parsed.code ?? "STREAM_ERROR"), message: String(parsed.message ?? "") };
        } else if (event === "done") {
          void reader.cancel().catch(() => {
            // The answer is already complete; a failed cancel of the finished stream changes nothing for the caller.
          });
          const usage = (parsed.usage ?? {}) as Record<string, unknown>;
          return {
            ok: true,
            text: String(parsed.text ?? ""),
            model: String(parsed.model ?? ""),
            provider: String(parsed.provider ?? ""),
            usage: {
              inputTokens: safeNumber(usage.inputTokens),
              outputTokens: safeNumber(usage.outputTokens),
              costCents: safeNumber(usage.costCents),
            },
            ledgerId: typeof parsed.ledgerId === "string" ? parsed.ledgerId : null,
            ...outputLimitFields(parsed),
          };
        }
      }
      if (done) break;
    }
  } catch (error) {
    return { ok: false, status: 502, code: "STREAM_CUT", message: error instanceof Error ? error.message : "stream broken" };
  }
  return { ok: false, status: 502, code: "STREAM_CUT", message: "The answer stream ended without a result." };
}

/**
 * The door's word on a cut answer (platform-api docs/API.md, "Cut and empty
 * answers"): `truncated: true` at a token-limit stop with text left, and the
 * provider's `stopReason`. Additive: a field the door did not send stays absent.
 */
export function outputLimitFields(data: Record<string, unknown>): { truncated?: true; stopReason?: string } {
  return {
    ...(data.truncated === true ? { truncated: true as const } : {}),
    ...(typeof data.stopReason === "string" && data.stopReason ? { stopReason: data.stopReason } : {}),
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

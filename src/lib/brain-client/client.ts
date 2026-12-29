/**
 * brain-client: `createBrainClient`, the client of The Brain memory functions (spec #377,
 * sections 4 and 5).
 *
 *   remember  POST /api/memory/remember   throws BrainClientError
 *   recall    POST /api/memory/recall     NEVER throws: an empty list on any failure
 *   context   POST /api/memory/context    NEVER throws; a token of the platform only
 *   outcome   POST /api/memory/outcome    throws; a token of the platform only
 *   forget    POST /api/memory/forget     throws
 *   narrow    forget, then remember       throws only when nothing was sent (`narrow.ts`)
 *   inbox     GET  /api/memory/inbox      throws
 *   review    POST /api/memory/review     throws
 *   share     POST /api/memory/share      throws
 *
 * Why recall and context never throw: they run inside a product's own flow (an idea chat, an advisor
 * answer, an agent's pre-task read). The Brain being down must make that flow poorer, never
 * break it. The behaviour is AdvisorLab's `brainSearch`: minimum query length, time limit, hit
 * and character caps, empty on failure. Unlike `brainSearch`, the empty list says why
 * (`failure`), so a product can show a notice instead of looking like "nothing known".
 *
 * Why remember throws: it runs from an outbox, and the outbox needs the typed reason to decide
 * between retry, backoff, park and edge broken (`retryAdvice` in `errors.ts`).
 *
 * Imports `./types`, `./errors`, `./validate`, `./http` and `./narrow`.
 */

import { BrainClientError, isBrainClientError } from "./errors";
import { brainRequest } from "./http";
import { narrowCircle } from "./narrow";
import {
  BRAIN_KINDS,
  checkContext,
  requireOrigin,
  checkForget,
  checkOutcome,
  checkRemember,
  checkRememberCaller,
  checkReview,
  checkShare,
  contextBody,
  contextHeaders,
  ENTRY_KINDS,
  inboxQueryString,
  invalid,
  onlyWithToken,
  recallBody,
  RECALL_MAX_ITEMS,
} from "./validate";
import type {
  BrainCallContext,
  BrainClient,
  BrainClientOptions,
  BrainKind,
  ContextInput,
  ContextResult,
  EntryId,
  ForgetInput,
  ForgetResult,
  InboxQuery,
  MemoryItem,
  MemoryKind,
  NarrowInput,
  OutcomeInput,
  OutcomeResult,
  RecallFailure,
  RecallResult,
  RememberInput,
  RememberResult,
  ReviewInput,
  ReviewResult,
  ReviewState,
  ShareInput,
  ShareResult,
} from "./types";

/** Time limit of one request. A write from an outbox can wait; a person's click should not hang. */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** Time limit of one recall. The Brain itself stops its fan-out after 4 seconds (spec section 4). */
export const RECALL_TIMEOUT_MS = 5_000;
/** Characters of `snippet` per recalled item. AdvisorLab's `MAX_SNIPPET_CHARS`. */
export const RECALL_SNIPPET_CHARS = 600;
/** Characters of `content` per recalled item, so a prompt cannot grow with every upload. */
export const RECALL_CONTENT_CHARS = 4_000;

/**
 * Hosts that serve The Brain DASHBOARD. The memory functions live on the API host
 * (`api.beyondles.ai` in production). A Lab pointed at the dashboard gets HTML or a login
 * redirect for every call and would look like an outage.
 */
const DASHBOARD_HOST = /^brain(-staging|-admin)?\.beyondles\.(ai|com)$/;
/** Our public domains. Never reached over plain http. */
const PUBLIC_DOMAIN = /(^|\.)beyondles\.(ai|com)$/;

const REVIEW_STATES: readonly string[] = ["proposed", "confirmed", "rejected"];
const STATUSES: readonly string[] = ["created", "updated", "unchanged", "reader_added"];
/** A reason of The Brain is one word (`flow_off`). A sentence is none. */
const REASON_WORD = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;

/**
 * Is this a usable Brain API address? Returns the address without trailing slashes, or the
 * reason it is not one. For a product's health check and contract edge as well as for
 * `createBrainClient`.
 */
export function checkBrainBaseUrl(value: unknown): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: "The Brain API address is not set." };
  const baseUrl = value.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, reason: "The Brain API address is not a URL." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "The Brain API address must start with http:// or https://." };
  }
  if (url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "The Brain API address must not carry a query or a fragment." };
  }
  // `brain.beyondles.ai.` (a trailing dot) is the same host.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (DASHBOARD_HOST.test(host)) {
    return { ok: false, reason: `${url.hostname} is The Brain dashboard, not the Brain API host.` };
  }
  if (url.protocol === "http:" && PUBLIC_DOMAIN.test(host)) {
    // Plain http to a public host would carry the service key or the token in clear text up to
    // the first redirect. http is for the box itself, a container network and local development.
    return { ok: false, reason: `${url.hostname} is a public host: use https://.` };
  }
  if (/\/api$/i.test(url.pathname.replace(/\/+$/, ""))) {
    return { ok: false, reason: "The Brain API address must not end with /api: the client adds the paths." };
  }
  return { ok: true, baseUrl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEntryId(value: unknown): value is EntryId {
  return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value !== "");
}

function stringOr<T>(value: unknown, fallback: T): string | T {
  return typeof value === "string" ? value : fallback;
}

function oneOfOr<T extends string>(value: unknown, allowed: readonly string[], fallback: T | null): T | null {
  return typeof value === "string" && allowed.includes(value) ? (value as T) : fallback;
}

/** At most `max` characters, cut at a word boundary when one is near. */
function cap(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space >= max * 0.8 ? cut.slice(0, space) : cut).trimEnd();
}

function badResponse(what: string): BrainClientError {
  return new BrainClientError("BAD_RESPONSE", `The Brain answered ${what} with a body this client cannot read.`, {
    status: 200,
  });
}

/** The new facts of an item, each only when The Brain said it: an item of today stays as it is. */
function newFacts(value: Record<string, unknown>): Pick<MemoryItem, "nodeId" | "state" | "confidenceLevel"> {
  const facts: Pick<MemoryItem, "nodeId" | "state" | "confidenceLevel"> = {};
  const { nodeId, state, confidenceLevel } = value;
  if (nodeId === null || (typeof nodeId === "string" && nodeId !== "")) facts.nodeId = nodeId;
  if (typeof state === "string" && state !== "") facts.state = state;
  if (confidenceLevel === null || (typeof confidenceLevel === "number" && Number.isFinite(confidenceLevel))) {
    facts.confidenceLevel = confidenceLevel;
  }
  return facts;
}

/**
 * May this item go to the audience of the call? Only the new store knows the word, and only its
 * answers carry a `retrievalId`. The old one ignores it and answers with everything the caller reads,
 * proposals included. The entries of the company are the only ones it can vouch for. For the audience
 * `company` that view is all there can be in either store.
 */
function fitsAudience(item: MemoryItem, audience: unknown, retrievalId: string | undefined): boolean {
  if (audience === undefined) return true;
  if (item.brainKind !== "company") return retrievalId !== undefined && audience !== "company";
  return retrievalId !== undefined || (item.reviewState !== "proposed" && item.reviewState !== "rejected");
}

/** One item of recall or inbox, or `null` when it lacks what every item must have. */
function readItem(value: unknown): MemoryItem | null {
  if (!isRecord(value)) return null;
  if (!isEntryId(value.id) || typeof value.brainId !== "string" || value.brainId === "") return null;
  const content = stringOr(value.content, "");
  const snippet = stringOr(value.snippet, content);
  return {
    id: value.id,
    brainId: value.brainId,
    brainKind: oneOfOr<BrainKind>(value.brainKind, BRAIN_KINDS, null),
    title: cap(stringOr(value.title, ""), 255),
    snippet: cap(snippet, RECALL_SNIPPET_CHARS),
    content: cap(content, RECALL_CONTENT_CHARS),
    source: stringOr(value.source, null),
    sourceRef: stringOr(value.sourceRef, null),
    kind: oneOfOr<MemoryKind>(value.kind, ENTRY_KINDS, null),
    event: stringOr(value.event, null),
    reviewState: oneOfOr<ReviewState>(value.reviewState, REVIEW_STATES, null),
    occurredAt: stringOr(value.occurredAt, null),
    originEntryId: isEntryId(value.originEntryId) ? value.originEntryId : null,
    originBrainId: stringOr(value.originBrainId, null),
    score: typeof value.score === "number" && Number.isFinite(value.score) ? value.score : null,
    tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === "string") : [],
    changed: value.changed === true,
    ...newFacts(value),
  };
}

function readItems(data: Record<string, unknown>, max: number): MemoryItem[] | null {
  if (!Array.isArray(data.items)) return null;
  const items: MemoryItem[] = [];
  for (const entry of data.items) {
    const item = readItem(entry);
    if (item) items.push(item);
    if (items.length >= max) break;
  }
  return items;
}

/**
 * The answer of a write, or `null` when it is none. Without a reason an entry has its id and its
 * brain. With one (`noNodeBecause`) the write is done all the same and the two may be missing: a
 * customer who switches knowledge off must not see a broken connection.
 */
function readRemembered(data: Record<string, unknown>): RememberResult | null {
  const status = oneOfOr<RememberResult["status"]>(data.status, STATUSES, null);
  const reviewState = oneOfOr<ReviewState>(data.reviewState, REVIEW_STATES, null);
  if (!status || !reviewState) return null;
  const because = typeof data.noNodeBecause === "string" && REASON_WORD.test(data.noNodeBecause) ? data.noNodeBecause : null;
  const left = (value: unknown) => because !== null && (value === null || value === undefined);

  const id = isEntryId(data.id) ? data.id : null;
  if (id === null && !left(data.id)) return null;
  const brainId = typeof data.brainId === "string" && data.brainId !== "" ? data.brainId : null;
  if (brainId === null && !left(data.brainId)) return null;

  const result: RememberResult = {
    id,
    brainId,
    // A brain kind this build does not know yet is reported as `other`, not as a failure:
    // the write itself succeeded.
    brainKind: left(data.brainKind) ? null : oneOfOr<BrainKind>(data.brainKind, BRAIN_KINDS, "other"),
    status,
    reviewState,
  };
  if (because !== null) result.noNodeBecause = because;
  for (const name of ["caseId", "nodeId"] as const) {
    const value = data[name];
    if (value === null || (typeof value === "string" && value !== "")) result[name] = value;
  }
  for (const name of ["attached", "provisional", "contested"] as const) {
    const value = data[name];
    if (typeof value === "boolean") result[name] = value;
  }
  if (typeof data.audienceNote === "string" && data.audienceNote !== "") result.audienceNote = data.audienceNote;
  if (Array.isArray(data.warnings)) {
    result.warnings = data.warnings.filter((entry): entry is string => typeof entry === "string");
  }
  return result;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * The answer of a forget, or `null`. A `kept` or a warning this client cannot read is no answer:
 * leaving it out would say that all is gone.
 */
function readForgotten(data: Record<string, unknown>): ForgetResult | null {
  const { deleted, kept, released, warnings } = data;
  if (!isCount(deleted)) return null;
  const result: ForgetResult = { deleted };
  if (kept !== undefined) {
    if (!isCount(kept)) return null;
    result.kept = kept;
  }
  if (isCount(released)) result.released = released;
  if (warnings !== undefined && warnings !== null) {
    if (!Array.isArray(warnings) || !warnings.every((entry): entry is string => typeof entry === "string")) return null;
    result.warnings = warnings;
  }
  return result;
}

/** A context without an answer. */
function noContext(failure?: RecallFailure): ContextResult {
  return { retrievalId: null, expiresAt: null, nodes: [], cases: [], dataBlock: "", ...(failure && { failure }) };
}

/**
 * The answer of a context, or `null`. Without a `retrievalId` nothing shows that this door knew the
 * audience, so none of its text may reach a prompt.
 */
function readContext(data: Record<string, unknown>): ContextResult | null {
  const { retrievalId, expiresAt, nodes, cases = [], dataBlock } = data;
  if (typeof retrievalId !== "string" || retrievalId.trim() === "") return null;
  if (!Array.isArray(nodes) || !Array.isArray(cases) || typeof dataBlock !== "string") return null;
  return { retrievalId, expiresAt: stringOr(expiresAt, null), nodes, cases, dataBlock };
}

function failureOf(error: unknown): RecallFailure {
  return isBrainClientError(error) ? { code: error.code, status: error.status } : { code: "UNREACHABLE", status: 0 };
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * The client. Throws `BrainClientError` (`VALIDATION`) for a configuration that can never work:
 * an address that is not the Brain API, a product key that is none, credentials without a key
 * or without a token helper. A product creates it lazily (on the first call), so a missing
 * setting turns into a visible notice and never stops the product from starting.
 */
export function createBrainClient(options: BrainClientOptions): BrainClient {
  if (!isRecord(options)) throw invalid("createBrainClient needs an options object.");
  const address = checkBrainBaseUrl(options.baseUrl);
  if (!address.ok) throw invalid(address.reason);
  const productKey = options.productKey;
  if (typeof productKey !== "string" || !/^[a-z0-9_]{2,40}$/.test(productKey)) {
    throw invalid("productKey must be the product's registry key (2 to 40 characters a-z, 0-9, _).");
  }
  const credentials = options.credentials;
  if (!isRecord(credentials)) throw invalid("credentials are required.");
  if (credentials.mode === "service-key") {
    if (typeof credentials.apiKey !== "string" || credentials.apiKey.trim() === "") throw invalid("credentials.apiKey is empty.");
    if (typeof credentials.internalKey !== "string" || credentials.internalKey.trim() === "") {
      throw invalid("credentials.internalKey is empty.");
    }
  } else if (credentials.mode === "on-behalf") {
    if (typeof credentials.getToken !== "function") throw invalid("credentials.getToken must be a function.");
  } else if (credentials.mode === "customer-key") {
    if (typeof credentials.apiKey !== "string" || credentials.apiKey.trim() === "") throw invalid("credentials.apiKey is empty.");
  } else {
    throw invalid('credentials.mode must be "on-behalf", "service-key" or "customer-key".');
  }

  const baseUrl = address.baseUrl;
  const timeoutMs = positiveTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const recallTimeoutMs = positiveTimeout(options.recallTimeoutMs, RECALL_TIMEOUT_MS);
  const now = () => Date.now();

  async function call(
    ctx: BrainCallContext,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    limitMs = timeoutMs,
    mayBeNothing = false,
  ): Promise<Record<string, unknown>> {
    requireOrigin(ctx, credentials.mode);
    return brainRequest({
      baseUrl,
      method,
      path,
      body,
      ctx,
      // In on-behalf mode the token carries the context; headers would be a second, unchecked
      // opinion about who calls.
      contextHeaders: credentials.mode === "service-key" ? contextHeaders(ctx) : {},
      credentials,
      timeoutMs: limitMs,
      fetch: options.fetch,
      now,
      mayBeNothing,
    });
  }

  const sendRemember = async (ctx: BrainCallContext, body: RememberInput) => {
    const data = await call(ctx, "POST", "/api/memory/remember", body);
    const result = readRemembered(data);
    if (!result) throw badResponse("remember");
    return { result, rawWarnings: data.warnings };
  };

  const sendForget = async (ctx: BrainCallContext, body: Record<string, unknown>): Promise<ForgetResult> => {
    const result = readForgotten(await call(ctx, "POST", "/api/memory/forget", body));
    if (!result) throw badResponse("forget");
    return result;
  };

  return {
    async remember(ctxInput: BrainCallContext, input: RememberInput): Promise<RememberResult> {
      const ctx = checkContext(ctxInput);
      const body = checkRemember(input, productKey);
      checkRememberCaller(ctx, body, credentials.mode);
      return (await sendRemember(ctx, body)).result;
    },

    async recall(ctxInput: BrainCallContext, input): Promise<RecallResult> {
      try {
        const prepared = recallBody(input);
        if ("refused" in prepared) {
          // Too short: nothing to search, no notice. An unusable filter: a mistake of the
          // product, reported like an invalid context, never sent without the filter.
          return prepared.refused === "too_short" ? { items: [] } : { items: [], failure: { code: "VALIDATION", status: 0 } };
        }
        const body = prepared.body;
        const ctx = checkContext(ctxInput);
        const data = await call(ctx, "POST", "/api/memory/recall", body, recallTimeoutMs);
        const items = readItems(data, Math.min(Number(body.limit), RECALL_MAX_ITEMS));
        if (!items) return { items: [], failure: { code: "BAD_RESPONSE", status: 200 } };
        const retrievalId = typeof data.retrievalId === "string" && data.retrievalId.trim() !== "" ? data.retrievalId : undefined;
        // A Brain that does not know excludeKinds ignores it: the exclusion holds here too.
        const excluded = Array.isArray(body.excludeKinds) ? (body.excludeKinds as string[]) : [];
        const kept = items.filter(
          (item) => !(item.brainKind && excluded.includes(item.brainKind)) && fitsAudience(item, body.audience, retrievalId),
        );
        return retrievalId === undefined ? { items: kept } : { items: kept, retrievalId };
      } catch (error) {
        return { items: [], failure: failureOf(error) };
      }
    },

    async context(ctxInput: BrainCallContext, input: ContextInput): Promise<ContextResult> {
      try {
        onlyWithToken(credentials.mode, "context");
        const ctx = checkContext(ctxInput);
        const body = contextBody(input);
        if (!body) return noContext();
        const result = readContext(await call(ctx, "POST", "/api/memory/context", body, recallTimeoutMs, true));
        if (!result) throw badResponse("context");
        return result;
      } catch (error) {
        return noContext(failureOf(error));
      }
    },

    async outcome(ctxInput: BrainCallContext, input: OutcomeInput): Promise<OutcomeResult> {
      onlyWithToken(credentials.mode, "outcome");
      const ctx = checkContext(ctxInput);
      const data = await call(ctx, "POST", "/api/memory/outcome", checkOutcome(input), timeoutMs, true);
      if (typeof data.recorded !== "boolean") throw badResponse("outcome");
      const warnings = Array.isArray(data.warnings) ? data.warnings.filter((entry): entry is string => typeof entry === "string") : [];
      return { data, warnings };
    },

    async forget(ctxInput: BrainCallContext, input: ForgetInput) {
      const ctx = checkContext(ctxInput);
      return sendForget(ctx, checkForget(input, productKey));
    },

    async narrow(ctxInput: BrainCallContext, input: NarrowInput) {
      return narrowCircle({ productKey, mode: credentials.mode, sendForget, sendRemember }, ctxInput, input);
    },

    async inbox(ctxInput: BrainCallContext, query?: InboxQuery) {
      const ctx = checkContext(ctxInput);
      const data = await call(ctx, "GET", `/api/memory/inbox${inboxQueryString(query)}`, undefined);
      const items = readItems(data, RECALL_MAX_ITEMS);
      if (!items) throw badResponse("inbox");
      return { items };
    },

    async review(ctxInput: BrainCallContext, input: ReviewInput): Promise<ReviewResult> {
      const ctx = checkContext(ctxInput);
      const body = checkReview(input);
      const data = await call(ctx, "POST", "/api/memory/review", body);
      return {
        id: isEntryId(data.id) ? data.id : body.id,
        brainId: typeof data.brainId === "string" && data.brainId !== "" ? data.brainId : body.brainId,
        reviewState: oneOfOr<ReviewState>(data.reviewState, REVIEW_STATES, null),
      };
    },

    async share(ctxInput: BrainCallContext, input: ShareInput): Promise<ShareResult> {
      const ctx = checkContext(ctxInput);
      const body = checkShare(input);
      const data = await call(ctx, "POST", "/api/memory/share", body);
      if (!isEntryId(data.id) || typeof data.brainId !== "string" || data.brainId === "") throw badResponse("share");
      return {
        id: data.id,
        brainId: data.brainId,
        originEntryId: isEntryId(data.originEntryId) ? data.originEntryId : body.id,
        originBrainId: typeof data.originBrainId === "string" && data.originBrainId !== "" ? data.originBrainId : body.brainId,
      };
    },
  };
}

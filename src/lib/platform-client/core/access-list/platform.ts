/**
 * The two ways out of a product for its access lists: platform-api (SPEC-access-core 16.3 to
 * 16.6, 18.3) and the service routes of other products (13.7).
 *
 * Address, key and the function that sends come in. Nothing here reads an environment or knows a
 * global. An answer is either whole or none: whatever does not fit the contract throws
 * `AccessUnavailableError`, and nothing unreadable is ever taken for a yes. Only a refusal that
 * means something to the person comes back as a value.
 *
 * Never call this inside a transaction.
 */
import type { FetchLike } from "../types";
import { isUuid } from "./executor";
import { parsePrincipal } from "./principals";
import {
  AccessUnavailableError,
  AccessUsageError,
  type AccessPlatformClient,
  type AccessProductClient,
  type CapabilityCircle,
  type CheckedPrincipal,
  type ConsentsCheckAnswer,
  type ConsentsRegisterAnswer,
  type EntryInput,
  type FoundPerson,
  type MyRequest,
  type PlatformRefusal,
  type PrincipalCheckCode,
  type Ref,
  type StoredLevel,
  type ThingsSummaryAnswer,
  type ThingsTitlesAnswer,
} from "./types";

const TIMEOUT_MS = 5_000;
/** 16.3, 16.4 and our own parts of `things/summary`. */
const PART = 100;
const CIRCLE_MS = 60_000;
const CIRCLES_MAX = 1_000;
/** Messages to one team are sent side by side, but not all at once. */
const NOTIFY_AT_ONCE = 10;
/** No message is started later than this. The outbox holds an event for a minute, not longer. */
const NOTIFY_MS = 15_000;
/** Messages the door has taken, so that a second try of the same event goes on where the first ended. */
const TAKEN_MAX = 10_000;

const LEVELS: readonly unknown[] = ["see", "use", "change"];
const CHECK_CODES: readonly unknown[] = [
  "NOT_MEMBER",
  "TEAM_UNKNOWN",
  "TEAM_ARCHIVED",
  "ORG_SHARING_OFF",
  "CAPABILITY_UNKNOWN",
  "KIND_NOT_CHECKABLE",
  "UNAVAILABLE",
];
/** 16.6: what the person himself has to hear. Every other refusal is a fault between the services. */
const REQUEST_CODES: readonly string[] = [
  "REQUEST_OPEN",
  "REQUEST_PAUSED",
  "REQUEST_LIMIT",
  "REASON_TOO_LONG",
  "ALREADY_DECIDED",
  "CLAIM_EXPIRED",
  "FORBIDDEN",
  "NOT_FOUND",
  "USER_TOKEN_INVALID",
];
/** 13.4: what the search says about the person who searches. */
const SEARCH_CODES: readonly string[] = ["USER_NOT_MEMBER", "ORGANISATION_INACTIVE", "ORGANISATION_UNKNOWN", "USER_TOKEN_INVALID"];
const REGISTER_CODES: readonly string[] = [
  "NOT_FOUND",
  "FORBIDDEN",
  "PRINCIPAL_NOT_ALLOWED",
  "LEVEL_NOT_OFFERED",
  "VERSION_CONFLICT",
];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const isLevel = (value: unknown): value is StoredLevel => LEVELS.includes(value);
const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function parts<T>(items: readonly T[]): T[][] {
  const made: T[][] = [];
  for (let from = 0; from < items.length; from += PART) made.push(items.slice(from, from + PART));
  return made;
}

/* --------------------------------------------------------------------------------- calling */

interface Request {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: Json;
  timeoutMs: number;
}
type Answer =
  | { kind: "data"; data: Json }
  /** A refusal in the envelope of our services. */
  | { kind: "refused"; status: number; code: string; details?: unknown }
  | { kind: "nothing"; status: number };

/** One call. Never throws, and never carries an address or a key out of here. */
async function call(send: FetchLike, request: Request): Promise<Answer> {
  let status = 0;
  let body: unknown;
  try {
    const response = await send(request.url, {
      method: request.method,
      headers: {
        ...request.headers,
        Accept: "application/json",
        ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      cache: "no-store",
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    status = typeof response.status === "number" ? response.status : 0;
    body = await response.json();
  } catch {
    return { kind: "nothing", status };
  }
  if (!isRecord(body)) return { kind: "nothing", status };
  if (status >= 200 && status < 300) {
    return body.success === true && isRecord(body.data) ? { kind: "data", data: body.data } : { kind: "nothing", status };
  }
  const { error } = body;
  if (status < 400 || status >= 500 || status === 429 || !isRecord(error) || !isText(error.code)) {
    // The one refusal with 429 that is about the person and not about the traffic (16.6).
    if (status === 429 && isRecord(error) && error.code === "REQUEST_LIMIT") {
      return { kind: "refused", status, code: error.code, ...withDetails(error) };
    }
    return { kind: "nothing", status };
  }
  // An older platform has no such route and says so with the code of an unknown thing (22.4).
  if (status === 404 && isText(error.message) && error.message.startsWith("No route for ")) {
    return { kind: "nothing", status };
  }
  return { kind: "refused", status, code: error.code, ...withDetails(error) };
}

function withDetails(error: Json): { details?: unknown } {
  return error.details === undefined ? {} : { details: error.details };
}

function unavailable(what: string, answer: Answer): AccessUnavailableError {
  const reason =
    answer.kind === "refused"
      ? { status: answer.status, code: answer.code }
      : { status: answer.kind === "nothing" ? answer.status : 200 };
  return new AccessUnavailableError(`${what} gave no usable answer.`, reason);
}

function refusal(answer: Extract<Answer, { kind: "refused" }>): PlatformRefusal {
  return {
    ok: false,
    status: answer.status,
    code: answer.code,
    ...(answer.details === undefined ? {} : { details: answer.details }),
  };
}

/* -------------------------------------------------------------------------------- platform */

export interface AccessPlatformClientOptions {
  /** platform-api, for example `https://api.beyondles.ai`. */
  baseUrl: string;
  /** The product's own service key. */
  apiKey: string;
  /** The key of the calling product, as in its registry. */
  product: string;
  fetch: FetchLike;
  /** Per call. Default 5 000. */
  timeoutMs?: number;
  now?: () => number;
}

const NOTHING_KNOWN: CheckedPrincipal = { ok: false, code: "UNAVAILABLE" };

/** One row of 16.3. A row that is not whole is no answer, whatever it says about `ok`. */
function checkedFrom(row: Json): CheckedPrincipal {
  const label = isTextOrNull(row.label) ? row.label : null;
  if (row.ok === false && CHECK_CODES.includes(row.code)) {
    return { ok: false, code: row.code as PrincipalCheckCode, label };
  }
  if (row.ok !== true) return NOTHING_KNOWN;
  const checked: Extract<CheckedPrincipal, { ok: true }> = { ok: true, label };
  for (const name of ["hasProduct", "archived"] as const) {
    if (row[name] === undefined) continue;
    if (typeof row[name] !== "boolean") return NOTHING_KNOWN;
    checked[name] = row[name];
  }
  if (row.circle !== undefined) {
    if (!isTexts(row.circle)) return NOTHING_KNOWN;
    checked.circle = row.circle;
  }
  if (row.ownerUserId !== undefined) {
    if (!isTextOrNull(row.ownerUserId)) return NOTHING_KNOWN;
    checked.ownerUserId = row.ownerUserId;
  }
  return checked;
}

function circleFrom(data: Json): CapabilityCircle | null {
  const { companyShare, entries } = data;
  if (typeof companyShare !== "boolean" || !Array.isArray(entries)) return null;
  const list: EntryInput[] = [];
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry) || !isText(entry.principal) || !isLevel(entry.level)) return null;
    if (parsePrincipal(entry.principal) === null) return null;
    list.push({ principal: entry.principal, level: entry.level });
  }
  return { companyShare, entries: list };
}

/** 18.4. The door keeps a key per person, so two people with the same eight characters do no harm. */
function dedupeKey(eventId: string, userId: string): string {
  return `access:${eventId}:${userId.slice(0, 8)}`;
}

export function createAccessPlatformClient(options: AccessPlatformClientOptions): AccessPlatformClient {
  const send = options.fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const circles = new Map<string, { until: number; circle: CapabilityCircle }>();
  const taken = new Set<string>();
  const WHAT = "The platform";

  const ask = (method: "GET" | "POST", path: string, body?: Json, token?: string): Promise<Answer> =>
    call(send, {
      method,
      url: `${base}${path}`,
      headers: { "X-API-Key": options.apiKey, ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }) },
      ...(body === undefined ? {} : { body }),
      timeoutMs,
    });
  const org = (organisationId: string, path: string): string =>
    `/api/access/orgs/${encodeURIComponent(organisationId)}${path}`;

  const needsToken = (token: string): void => {
    if (isText(token) && token.trim() !== "") return;
    throw new AccessUsageError("OPERATION_NOT_ALLOWED", "This call needs the token of the person who acts.");
  };

  /** What a person does about a request (16.6). `read` turns the data into the answer, or into nothing. */
  async function personal<T>(
    token: string,
    path: string,
    body: Json,
    read: (data: Json) => T | null,
  ): Promise<T | PlatformRefusal> {
    needsToken(token);
    const answer = await ask("POST", path, body, token);
    if (answer.kind === "refused" && REQUEST_CODES.includes(answer.code)) return refusal(answer);
    const result = answer.kind === "data" ? read(answer.data) : null;
    if (result === null) throw unavailable(WHAT, answer);
    return result;
  }
  const requestPath = (organisationId: string, requestId: string, what: string): string =>
    org(organisationId, `/requests/${encodeURIComponent(requestId)}/${what}`);

  async function check(
    organisationId: string,
    actorUserId: string,
    principals: readonly string[],
    labelsOnly: boolean,
  ): Promise<Map<string, CheckedPrincipal>> {
    const checked = new Map<string, CheckedPrincipal>();
    for (const principal of principals) checked.set(principal, NOTHING_KNOWN);
    for (const part of parts([...checked.keys()])) {
      const answer = await ask("POST", org(organisationId, "/principals/check"), {
        product: options.product,
        actorUserId,
        principals: part,
        ...(labelsOnly ? { labelsOnly: true } : {}),
      });
      if (answer.kind !== "data" || !Array.isArray(answer.data.results)) throw unavailable(WHAT, answer);
      for (const row of answer.data.results as unknown[]) {
        if (!isRecord(row) || !isText(row.principal) || !part.includes(row.principal)) continue;
        checked.set(row.principal, checkedFrom(row));
      }
    }
    return checked;
  }

  return {
    checkPrincipals: (input) =>
      check(input.organisationId, input.actorUserId, input.principals, input.labelsOnly === true),

    async memberNames(organisationId, actorUserId, userIds) {
      const ids = [...new Set(userIds)];
      const checked = await check(organisationId, actorUserId, ids.map((id) => `user:${id}`), true);
      return new Map(ids.map((id) => [id, checked.get(`user:${id}`)?.label ?? null]));
    },

    async capabilityCircle(organisationId, capabilityId) {
      const key = `${organisationId}\n${capabilityId}`;
      const known = circles.get(key);
      if (known !== undefined && known.until > now()) return known.circle;
      circles.delete(key);
      const answer = await ask(
        "GET",
        org(organisationId, `/capabilities/${encodeURIComponent(capabilityId)}/circle`),
      );
      if (answer.kind === "refused" && answer.status === 404 && answer.code === "NOT_FOUND") return null;
      const circle = answer.kind === "data" ? circleFrom(answer.data) : null;
      if (circle === null) throw unavailable(WHAT, answer);
      if (circles.size >= CIRCLES_MAX) circles.clear();
      circles.set(key, { until: now() + CIRCLE_MS, circle });
      return circle;
    },

    async searchPeople(organisationId, q, userToken) {
      needsToken(userToken);
      const answer = await ask("GET", org(organisationId, `/people?q=${encodeURIComponent(q)}`), undefined, userToken);
      if (answer.kind === "refused" && SEARCH_CODES.includes(answer.code)) return refusal(answer);
      if (answer.kind !== "data" || !Array.isArray(answer.data.people)) throw unavailable(WHAT, answer);
      const people = (answer.data.people as unknown[]).map((row): FoundPerson => {
        const { userId, name, hasProduct } = isRecord(row) ? row : {};
        if (!isUuid(userId) || typeof name !== "string" || typeof hasProduct !== "boolean") throw unavailable(WHAT, answer);
        return { userId, name, hasProduct };
      });
      return { ok: true, people };
    },

    async teams(organisationId, userToken) {
      needsToken(userToken);
      const answer = await ask("GET", org(organisationId, "/collections"), undefined, userToken);
      if (answer.kind !== "data" || !Array.isArray(answer.data.collections)) throw unavailable(WHAT, answer);
      return (answer.data.collections as unknown[]).map((row) => {
        const { id, name } = isRecord(row) ? row : {};
        if (!isUuid(id) || !isText(name)) throw unavailable(WHAT, answer);
        return { id, name };
      });
    },

    async principalMembers(organisationId, principal) {
      const path = `/principals/members?principal=${encodeURIComponent(principal)}`;
      const answer = await ask("GET", org(organisationId, path));
      if (answer.kind === "refused" && answer.status === 404 && answer.code === "NOT_FOUND") return null;
      const { principal: about, userIds, truncated } = answer.kind === "data" ? answer.data : ({} as Json);
      if (about !== principal || !Array.isArray(userIds) || !userIds.every(isUuid) || typeof truncated !== "boolean") {
        throw unavailable(WHAT, answer);
      }
      return { userIds, truncated };
    },

    async sendEvents(organisationId, events) {
      if (events.length > PART) {
        throw new AccessUsageError("OPERATION_NOT_ALLOWED", `At most ${PART} events go into one call.`);
      }
      if (events.length === 0) return { accepted: [], rejected: [] };
      const answer = await ask("POST", org(organisationId, "/events"), { events: [...events] });
      if (answer.kind !== "data" || !isTexts(answer.data.accepted) || !Array.isArray(answer.data.rejected)) {
        throw unavailable(WHAT, answer);
      }
      const rejected = (answer.data.rejected as unknown[]).filter(
        (row): row is { id: string; code: string } => isRecord(row) && isText(row.id) && isText(row.code),
      );
      return { accepted: answer.data.accepted, rejected: rejected.map(({ id, code }) => ({ id, code })) };
    },

    async notify(notice) {
      const keyOf = (userId: string): string => `${notice.eventId}\n${userId}`;
      const waiting = [...new Set(notice.userIds)].filter((userId) => !taken.has(keyOf(userId)));
      const until = now() + NOTIFY_MS;
      let refused: PlatformRefusal | null = null;
      let failed: Answer | null = null;
      let silent = 0;
      let heard = false;
      // A door that answered nobody of the first round is down. One that is only slow gets its time.
      const goesOn = (): boolean => (heard || silent < NOTIFY_AT_ONCE) && now() < until;
      const worker = async (): Promise<void> => {
        while (goesOn()) {
          const userId = waiting.shift();
          if (userId === undefined) return;
          const answer = await ask("POST", "/api/v1/notify", {
            recipient: { kind: "user", userId, organisationId: notice.organisationId },
            type: notice.type,
            texts: {
              en: { title: notice.title.en, body: notice.body.en },
              de: { title: notice.title.de, body: notice.body.de },
            },
            ...(notice.link === null ? {} : { link: notice.link }),
            dedupeKey: dedupeKey(notice.eventId, userId),
          });
          if (answer.kind === "nothing") {
            failed ??= answer;
            silent += 1;
            continue;
          }
          heard = true;
          if (answer.kind === "refused") {
            refused ??= refusal(answer);
            continue;
          }
          if (taken.size >= TAKEN_MAX) taken.clear();
          taken.add(keyOf(userId));
        }
      };
      await Promise.all(Array.from({ length: NOTIFY_AT_ONCE }, worker));
      if (waiting.length > 0) failed ??= { kind: "nothing", status: 0 };
      if (failed !== null) throw unavailable("The notification door", failed);
      return refused ?? { ok: true };
    },

    createRequest: ({ organisationId, ...input }, userToken) =>
      personal(
        userToken,
        org(organisationId, "/requests"),
        {
          type: input.type,
          id: input.id,
          level: input.level,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          reachedVia: input.reachedVia,
          deciders: [...input.deciders],
        },
        ({ requestId, expiresAt }) =>
          isText(requestId) && isText(expiresAt) ? { ok: true as const, requestId, expiresAt } : null,
      ),

    async openRequests(organisationId, thing) {
      const query = `type=${encodeURIComponent(thing.type)}&id=${encodeURIComponent(thing.id)}`;
      const answer = await ask("GET", org(organisationId, `/requests?${query}`));
      if (answer.kind !== "data" || !Array.isArray(answer.data.requests)) throw unavailable(WHAT, answer);
      return (answer.data.requests as unknown[]).map((row) => {
        const { id, userId, level, reason, createdAt } = isRecord(row) ? row : {};
        if (!isText(id) || !isText(userId) || !isLevel(level) || !isTextOrNull(reason) || !isText(createdAt)) {
          throw unavailable(WHAT, answer);
        }
        return { id, userId, level, reason, createdAt };
      });
    },

    async myRequests(organisationId, userToken) {
      needsToken(userToken);
      const answer = await ask("GET", org(organisationId, "/requests/mine"), undefined, userToken);
      if (answer.kind !== "data" || !Array.isArray(answer.data.requests)) throw unavailable(WHAT, answer);
      const mine: Array<MyRequest & { type: string; objectId: string }> = [];
      for (const row of answer.data.requests as unknown[]) {
        const { id, productKey, type, objectId, level, status, createdAt, expiresAt, againFrom, remindedAt } = isRecord(row) ? row : {};
        const whole = isText(id) && isText(type) && isText(objectId) && isLevel(level) && isText(status);
        if (!whole || !isText(createdAt) || !isText(expiresAt)) throw unavailable(WHAT, answer);
        // For the person who waits, "somebody is deciding right now" is still open. Approved and
        // withdrawn ones have nothing left to say.
        const shown = status === "deciding" ? "open" : status;
        if (shown !== "open" && shown !== "declined" && shown !== "expired") continue;
        mine.push({
          id, type, objectId, level, status: shown, createdAt, expiresAt,
          againFrom: isText(againFrom) ? againFrom : null,
          ...(isTextOrNull(remindedAt) ? { remindedAt } : {}),
          ...(isText(productKey) ? { productKey } : {}),
        });
      }
      return mine;
    },

    claimRequest: (input, userToken) =>
      personal(
        userToken,
        requestPath(input.organisationId, input.requestId, "claim"),
        {
          ...(input.type === undefined ? {} : { type: input.type }),
          ...(input.id === undefined ? {} : { id: input.id }),
          approve: input.approve,
          ...(input.level === undefined ? {} : { level: input.level }),
        },
        ({ claimId, request }) => {
          if (!isText(claimId) || !isRecord(request)) return null;
          const { type, objectId, userId, level } = request;
          return isText(type) && isText(objectId) && isText(userId) && isLevel(level)
            ? { ok: true as const, claimId, request: { type, objectId, userId, level } }
            : null;
        },
      ),

    decideRequest: (input, userToken) =>
      personal(
        userToken,
        requestPath(input.organisationId, input.requestId, "decision"),
        {
          claimId: input.claimId,
          approve: input.approve,
          ...(input.level === undefined ? {} : { level: input.level }),
        },
        () => ({ ok: true as const }),
      ),

    withdrawRequest: (organisationId, requestId, userToken) =>
      personal(userToken, requestPath(organisationId, requestId, "withdraw"), {}, () => ({ ok: true as const })),

    remindRequest: (organisationId, requestId, userToken) =>
      personal(userToken, requestPath(organisationId, requestId, "remind"), {}, () => ({ ok: true as const })),
  };
}

/* ---------------------------------------------------------------------------- other products */

export interface AccessProductClientOptions {
  /**
   * Where a product lives and the on-behalf token for this one call: without a person (`userId`
   * null), or one that names him. `null` = there is no such product here. May throw.
   */
  target(input: {
    product: string;
    organisationId: string;
    userId: string | null;
  }): Promise<{ baseUrl: string; token: string } | null>;
  fetch: FetchLike;
  /** Per call. Default 5 000. */
  timeoutMs?: number;
}

function refFrom(value: unknown): Ref | null {
  if (!isRecord(value)) return null;
  const { product, type, id } = value;
  return isText(product) && isText(type) && isText(id) ? { product, type, id } : null;
}

const CHECK_STATUS: readonly unknown[] = ["covered", "missing", "asked", "declined"];

function checkItem(row: unknown): ConsentsCheckAnswer["items"][number] | null {
  const ref = isRecord(row) ? refFrom(row.ref) : null;
  if (!isRecord(row) || ref === null) return null;
  const { slot, ownerName, actorIsOwner, status, principals, declinedAt } = row;
  const whole = isText(slot) && isTextOrNull(ownerName) && typeof actorIsOwner === "boolean" && isTexts(principals);
  if (!whole || !CHECK_STATUS.includes(status) || (declinedAt !== undefined && !isText(declinedAt))) return null;
  return {
    ref, slot, ownerName, actorIsOwner, principals,
    status: status as ConsentsCheckAnswer["items"][number]["status"],
    ...(declinedAt === undefined ? {} : { declinedAt }),
  };
}

function registerItem(row: unknown): ConsentsRegisterAnswer["items"][number] | null {
  const ref = isRecord(row) ? refFrom(row.ref) : null;
  if (!isRecord(row) || ref === null || !isText(row.slot)) return null;
  const { result } = row;
  return result === "given" || result === "asked" || result === "covered" ? { ref, slot: row.slot, result } : null;
}

function summaryItem(row: unknown): ThingsSummaryAnswer["items"][number] | null {
  if (!isRecord(row) || !isText(row.usedBy) || !isTextOrNull(row.label) || !isTextOrNull(row.ownerName)) return null;
  if (typeof row.people !== "number") return null;
  if (row.morePeople !== undefined && typeof row.morePeople !== "boolean") return null;
  if (row.othersCanUse !== undefined && row.othersCanUse !== null && typeof row.othersCanUse !== "boolean") return null;
  return {
    usedBy: row.usedBy,
    label: row.label,
    ownerName: row.ownerName,
    people: row.people,
    ...(row.morePeople === true ? { morePeople: true as const } : {}),
    ...(row.othersCanUse === undefined ? {} : { othersCanUse: row.othersCanUse }),
  };
}

function titleItem(row: unknown): ThingsTitlesAnswer["items"][number] | null {
  if (!isRecord(row)) return null;
  const { type, id, title } = row;
  return isText(type) && isText(id) && isText(title) ? { type, id, title } : null;
}

/** All rows or nothing: a list with a hole would hide that something is missing. */
function itemsFrom<T>(answer: Answer, read: (row: unknown) => T | null): T[] | null {
  if (answer.kind !== "data" || !Array.isArray(answer.data.items)) return null;
  const items = (answer.data.items as unknown[]).map(read);
  return items.includes(null) ? null : (items as T[]);
}

export function createAccessProductClient(options: AccessProductClientOptions): AccessProductClient {
  const send = options.fetch;
  const ask = async (
    route: string,
    product: string,
    organisationId: string,
    userId: string | null,
    body: object,
  ): Promise<Answer> => {
    let target: { baseUrl: string; token: string } | null;
    try {
      target = await options.target({ product, organisationId, userId });
    } catch {
      return { kind: "nothing", status: 0 };
    }
    if (target === null) return { kind: "nothing", status: 0 };
    return call(send, {
      method: "POST",
      url: `${target.baseUrl.replace(/\/+$/, "")}/api/platform/access/${route}`,
      headers: { Authorization: `Bearer ${target.token}` },
      body: { ...body },
      timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    });
  };

  return {
    async checkConsents(product, organisationId, body) {
      const answer = await ask("consents/check", product, organisationId, null, body);
      if (answer.kind === "refused" && answer.code === "NOT_FOUND") return refusal(answer);
      const items = itemsFrom(answer, checkItem);
      if (items === null) throw unavailable(product, answer);
      return { ok: true, answer: { items } };
    },
    async registerConsents(product, organisationId, userId, body) {
      const answer = await ask("consents/register", product, organisationId, userId, body);
      // With 409 the other product may say a code of its own (24m.7). That is a no, and no outage.
      if (answer.kind === "refused" && (REGISTER_CODES.includes(answer.code) || answer.status === 409)) return refusal(answer);
      const items = itemsFrom(answer, registerItem);
      if (items === null) throw unavailable(product, answer);
      return { ok: true, answer: { items } };
    },
    async endConsents(product, organisationId, body) {
      const answer = await ask("consents/end", product, organisationId, null, body);
      if (answer.kind !== "data" || typeof answer.data.ended !== "number") throw unavailable(product, answer);
      return { ended: answer.data.ended };
    },
    async thingsSummary(product, organisationId, body) {
      const items: ThingsSummaryAnswer["items"] = [];
      for (const usedBy of parts(body.usedBy)) {
        const answer = await ask("things/summary", product, organisationId, null, { ...body, usedBy });
        const part = itemsFrom(answer, summaryItem);
        if (part === null) throw unavailable(product, answer);
        items.push(...part);
      }
      return { items };
    },
    async thingsTitles(product, organisationId, userId, body) {
      const items: ThingsTitlesAnswer["items"] = [];
      for (const refs of parts(body.refs)) {
        const answer = await ask("things/titles", product, organisationId, userId, { refs: refs.map(({ type, id }) => ({ type, id })) });
        const part = itemsFrom(answer, titleItem);
        if (part === null) throw unavailable(product, answer);
        items.push(...part);
      }
      return { items };
    },
    async checkReference(product, organisationId, body) {
      const answer = await ask("references/check", product, organisationId, null, body);
      if (answer.kind !== "data") throw unavailable(product, answer);
      // Anything but a plain yes proves nothing.
      return { refers: answer.data.refers === true };
    },
  };
}

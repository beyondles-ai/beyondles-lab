/**
 * brain-client: checking what a product hands in, before anything is sent or queued.
 *
 * Every check here is one The Brain makes as well. Making it in the client too has two
 * reasons: an outbox must not queue a job that can never succeed (it would be retried for
 * days), and a mistake in a product shows up in its own unit tests instead of as a 400 in a
 * server log nobody reads.
 *
 * Each function returns the normalised value (trimmed ids in lower case, dates as ISO 8601,
 * no `undefined` members) or throws `BrainClientError` with code `VALIDATION` and status 0.
 *
 * Imports `./types`, `./errors` and `./forget-reasons` only.
 */

import { BrainClientError } from "./errors";
import { FORGET_REASONS, isForgetReason, needsDecider } from "./forget-reasons";
import type {
  BrainAgent,
  BrainAudience,
  BrainCallContext,
  BrainOrigin,
  BrainCredentials,
  BrainKind,
  BrainLevel,
  BrainSource,
  ContextInput,
  EntryId,
  InboxQuery,
  MemoryKind,
  OutcomeInput,
  Reader,
  RecallInput,
  RememberInput,
  ReviewInput,
  ShareInput,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A registry product key, as platform-api checks it (`src/routes/on-behalf.js` PRODUCT_KEY). */
const PRODUCT_KEY = /^[a-z0-9_]{2,40}$/;
/** As platform-api checks an agent id: 1 to 128 printable ASCII characters without spaces. */
const AGENT_ID = /^[\x21-\x7e]{1,128}$/;
const ROLE = /^[a-z_]{1,32}$/;
const EVENT = /^[a-z][a-z0-9_]{0,39}$/;

export const BRAIN_LEVELS: readonly BrainLevel[] = ["personal", "team", "company"];
/** The kinds a recall may be narrowed to. */
export const MEMORY_KINDS: readonly MemoryKind[] = ["fact", "decision", "event", "task", "text"];
/** The kinds a write may have and an answer may carry. */
export const ENTRY_KINDS: readonly MemoryKind[] = [...MEMORY_KINDS, "question"];
const RECALL_BRAIN_KINDS: readonly string[] = ["personal", "team", "company", "agent", "other"];
/** Every kind of brain The Brain reports (public.brains.kind). */
export const BRAIN_KINDS: readonly BrainKind[] = ["company", "team", "personal", "agent", "advisor", "other"];
const VISIBILITIES: readonly string[] = ["private", "collection", "organisation"];
const REVIEW_ACTIONS: readonly string[] = ["confirm", "reject", "edit"];

/** `knowledge.title` is `varchar(255)` in the tenant schema. */
export const MAX_TITLE_CHARS = 255;
/** One entry. Longer text is refused, never cut: a cut fact is a wrong fact. */
export const MAX_CONTENT_CHARS = 50_000;
export const MAX_SOURCE_REF_CHARS = 500;
export const MAX_TAGS = 30;
export const MAX_TAG_CHARS = 64;
export const MAX_LINKS = 20;
export const MAX_CATEGORY_CHARS = 100;
/** The most brain ids a recall or forget may name. */
export const MAX_BRAIN_IDS = 50;
export const MAX_READERS = 100;
/** `situation`, `reason`, `condition` and `result`, each. */
const MAX_REASONING_CHARS = 4_000;
/** The id of a step, a run, a task, a conversation or a retrieval. */
const MAX_WORK_ID_CHARS = 200;
/** A shorter prefix could reach far more than one thing. */
const MIN_PREFIX_CHARS = 3;
const MAX_LOCATOR_BYTES = 2_048;
/** The Brain takes a write under this size. */
const MAX_BODY_BYTES = 256 * 1024;
const SOURCE_SYSTEM = /^[a-z][a-z0-9_]{1,39}$/;
const READER = /^(user|team|org):(.+)$/;
const KNOWLEDGE_TYPE = /^[a-z_]{1,40}$/;
/** Everything the door of The Brain takes for a write. */
const REMEMBER_MEMBERS: readonly string[] = [
  "source", "sourceRef", "kind", "event", "title", "content", "target", "object", "occurredAt", "validUntil",
  "tags", "links", "language", "category", "readersMode", "readers", "decidedByUserId", "situation", "reason",
  "condition", "result", "knowledgeType", "capabilityId", "stepId", "runId", "taskId", "conversationId",
  "retrievalId", "dryRun",
];

export function invalid(message: string): BrainClientError {
  return new BrainClientError("VALIDATION", message, { status: 0, retryable: false });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Empty means empty after trimming (the platform-client rule). */
function present(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function uuid(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value.trim().toLowerCase())) {
    throw invalid(`${name} must be a uuid.`);
  }
  return value.trim().toLowerCase();
}

function optionalUuid(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return uuid(value, name);
}

function productKey(value: unknown, name: string): string {
  if (typeof value !== "string" || !PRODUCT_KEY.test(value)) {
    throw invalid(`${name} must be a product key (2 to 40 characters a-z, 0-9, _).`);
  }
  return value;
}

function text(value: unknown, name: string, max: number): string {
  if (!present(value)) throw invalid(`${name} must be a non-empty string.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${name} is longer than ${max} characters.`);
  return trimmed;
}

function isoDate(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw invalid(`${name} must be a Date or an ISO 8601 string.`);
  return new Date(ms).toISOString();
}

function entryId(value: unknown, name: string): EntryId {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (present(value) && value.trim().length <= 64) return value.trim();
  throw invalid(`${name} must be a positive integer or a non-empty string.`);
}

function list<T>(value: unknown, name: string, max: number, item: (entry: unknown, at: string) => T): T[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw invalid(`${name} must be a list.`);
  if (value.length > max) throw invalid(`${name} has more than ${max} entries.`);
  return value.map((entry, index) => item(entry, `${name}[${index}]`));
}

/** The first member nobody knows. `undefined` counts as not given. */
function unknownMember(value: Record<string, unknown>, known: readonly string[]): string | undefined {
  return Object.keys(value).find((name) => value[name] !== undefined && !known.includes(name));
}

/**
 * Refuses a member nobody knows, by name. Dropping it in silence would hide a misspelled `readers`.
 * The value never stands in the message.
 */
function onlyMembers(value: Record<string, unknown>, known: readonly string[], at = ""): void {
  const unknown = unknownMember(value, known);
  if (unknown !== undefined) throw invalid(`${at}${unknown.slice(0, 40)} is not known here.`);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function oneOf<T extends string>(value: unknown, allowed: readonly string[], name: string): T {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw invalid(`${name} must be one of ${allowed.join(", ")}.`);
  }
  return value as T;
}

// --- context ---------------------------------------------------------------------------------

function checkAgent(value: unknown): BrainAgent {
  if (!isRecord(value)) throw invalid("ctx.agent must be an object.");
  if (typeof value.id !== "string" || !AGENT_ID.test(value.id)) {
    throw invalid("ctx.agent.id must be 1 to 128 printable ASCII characters without spaces.");
  }
  const level = oneOf<BrainLevel>(value.level, BRAIN_LEVELS, "ctx.agent.level");
  const agent: BrainAgent = { id: value.id, level };
  // The same pairing platform-api enforces for the token (owner only for a private agent,
  // collection only for a team agent), so both modes refuse the same contexts.
  if (level === "personal") {
    agent.ownerUserId = uuid(value.ownerUserId, "ctx.agent.ownerUserId (required for a personal agent)");
  } else if (value.ownerUserId !== undefined && value.ownerUserId !== null) {
    throw invalid("ctx.agent.ownerUserId is only allowed for a personal agent.");
  }
  if (level === "team") {
    agent.collectionId = uuid(value.collectionId, "ctx.agent.collectionId (required for a team agent)");
  } else if (value.collectionId !== undefined && value.collectionId !== null) {
    throw invalid("ctx.agent.collectionId is only allowed for a team agent.");
  }
  return agent;
}

function checkOrigin(value: unknown): BrainOrigin | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "person") return value;
  if (!isRecord(value)) throw invalid('ctx.origin must be "person" or { keyId, scopes }.');
  const { scopes } = value;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(present)) {
    throw invalid("ctx.origin.scopes must name the words the call needs at The Brain.");
  }
  return { keyId: uuid(value.keyId, "ctx.origin.keyId"), scopes: [...scopes] };
}

/** On-behalf mode: a token for a person needs the origin of the call, and there is no default. */
export function requireOrigin(ctx: BrainCallContext, mode: BrainCredentials["mode"]): void {
  if (mode === "on-behalf" && ctx.userId && !ctx.origin) {
    throw invalid("ctx.origin is missing: say whether the person or a key stands behind the call.");
  }
}

/** The context, normalised. A blank `userId` or `role` is no `userId` or `role`. */
export function checkContext(ctx: unknown): BrainCallContext {
  if (!isRecord(ctx)) throw invalid("ctx must be an object.");
  const organisationId = uuid(ctx.organisationId, "ctx.organisationId");
  const origin = checkOrigin(ctx.origin);
  // Without the person the call would speak for the whole organisation.
  if (origin !== undefined && !present(ctx.userId)) throw invalid("ctx.origin is given, and there is no ctx.userId.");
  if (origin !== undefined && origin !== "person" && ctx.agent !== undefined && ctx.agent !== null) {
    throw invalid("ctx.agent: a key speaks for no agent.");
  }
  // Without an origin only the keys of a core product go on (`requireOrigin`).
  const out = (
    present(ctx.userId)
      ? { organisationId, userId: uuid(ctx.userId, "ctx.userId"), ...(origin === undefined ? {} : { origin }) }
      : { organisationId }
  ) as BrainCallContext;
  if (present(ctx.role)) {
    const role = ctx.role.trim().toLowerCase();
    if (!ROLE.test(role)) throw invalid("ctx.role must be a role name such as owner, admin or member.");
    out.role = role;
  }
  if (ctx.agent !== undefined && ctx.agent !== null) out.agent = checkAgent(ctx.agent);
  return out;
}

/**
 * Service-key mode: the context as the headers of spec section 3B. Only proven values: every
 * id is a checked uuid, so no header can carry a line break.
 */
export function contextHeaders(ctx: BrainCallContext): Record<string, string> {
  const headers: Record<string, string> = { "x-organisation-id": ctx.organisationId };
  if (ctx.userId) headers["x-user-id"] = ctx.userId;
  // A key acts as a member, whatever role its person has.
  if (ctx.role) headers["x-user-role"] = ctx.origin && ctx.origin !== "person" ? "member" : ctx.role;
  if (ctx.agent) {
    headers["x-agent-id"] = ctx.agent.id;
    headers["x-agent-level"] = ctx.agent.level;
    if (ctx.agent.ownerUserId) headers["x-agent-owner-user-id"] = ctx.agent.ownerUserId;
    if (ctx.agent.collectionId) headers["x-agent-collection-id"] = ctx.agent.collectionId;
  }
  return headers;
}

// --- remember --------------------------------------------------------------------------------

function checkTarget(value: unknown): RememberInput["target"] {
  if (value === undefined || value === null || value === "own-level") return "own-level";
  if (!isRecord(value)) throw invalid('target must be "own-level", { brain } or { brainId }.');
  if ("brainId" in value) {
    if (Object.keys(value).length !== 1) throw invalid("target { brainId } takes no other member.");
    return { brainId: uuid(value.brainId, "target.brainId") };
  }
  onlyMembers(value, ["brain", "ownerUserId", "collectionId"], "target.");
  const brain = oneOf<BrainLevel>(value.brain, BRAIN_LEVELS, "target.brain");
  const target: { brain: BrainLevel; ownerUserId?: string; collectionId?: string } = { brain };
  if (brain === "team") {
    target.collectionId = uuid(value.collectionId, "target.collectionId (required for a team brain)");
  } else if (value.collectionId !== undefined) {
    throw invalid("target.collectionId is only allowed for a team brain.");
  }
  if (brain === "personal") {
    const owner = optionalUuid(value.ownerUserId, "target.ownerUserId");
    if (owner) target.ownerUserId = owner;
  } else if (value.ownerUserId !== undefined) {
    throw invalid("target.ownerUserId is only allowed for a personal brain.");
  }
  return target;
}

function checkObject(value: unknown): RememberInput["object"] {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw invalid("object must be an object.");
  onlyMembers(value, ["visibility", "ownerUserId", "collectionId"], "object.");
  const visibility = oneOf<"private" | "collection" | "organisation">(value.visibility, VISIBILITIES, "object.visibility");
  const object: NonNullable<RememberInput["object"]> = { visibility };
  if (visibility === "private") {
    object.ownerUserId = uuid(value.ownerUserId, "object.ownerUserId (required for a private object)");
  } else {
    const owner = optionalUuid(value.ownerUserId, "object.ownerUserId");
    if (owner) object.ownerUserId = owner;
  }
  if (visibility === "collection") {
    object.collectionId = uuid(value.collectionId, "object.collectionId (required for a collection object)");
  }
  return object;
}

function checkSource(value: Record<string, unknown>): BrainSource {
  onlyMembers(value, ["system", "ref", "locator", "version", "passage"], "source.");
  if (typeof value.system !== "string" || !SOURCE_SYSTEM.test(value.system)) {
    throw invalid("source.system must be a lower-case name of the system (2 to 40 characters a-z, 0-9, _).");
  }
  const source: BrainSource = { system: value.system, ref: text(value.ref, "source.ref", 300) };
  if (value.locator !== undefined && value.locator !== null) {
    let json: string | undefined;
    try {
      json = JSON.stringify(value.locator);
    } catch {
      json = undefined;
    }
    if (json === undefined) throw invalid("source.locator must be plain JSON.");
    if (utf8Bytes(json) > MAX_LOCATOR_BYTES) throw invalid(`source.locator is longer than ${MAX_LOCATOR_BYTES} bytes.`);
    source.locator = JSON.parse(json);
  }
  if (value.version !== undefined && value.version !== null) source.version = text(value.version, "source.version", 200);
  if (value.passage !== undefined && value.passage !== null) source.passage = text(value.passage, "source.passage", 2_000);
  return source;
}

/** One reader in the one form that is sent: `user:<id>`, `team:<id>` or `org:<id>`. */
function checkReader(value: unknown, at: string): Reader {
  if (isRecord(value)) {
    onlyMembers(value, ["userId", "teamId"], `${at}.`);
    const userId = optionalUuid(value.userId, `${at}.userId`);
    const teamId = optionalUuid(value.teamId, `${at}.teamId`);
    if (userId !== undefined && teamId === undefined) return `user:${userId}`;
    if (teamId !== undefined && userId === undefined) return `team:${teamId}`;
    throw invalid(`${at} must name exactly one of userId and teamId.`);
  }
  const parts = typeof value === "string" ? READER.exec(value.trim().toLowerCase()) : null;
  if (!parts) throw invalid(`${at} must be user:<id>, team:<id> or org:<id>.`);
  return `${parts[1] as "user" | "team" | "org"}:${uuid(parts[2], at)}`;
}

/**
 * `readers` need `object`, whatever stands in `target`. The old store ignores them, and without
 * `object` it would put the entry into the brain of the company. A target does not help:
 * `{ brain: "company" }` lands there by itself, and `own-level` looks the same whether a product
 * named it or `checkTarget` filled it in.
 */
function checkReaders(value: unknown, body: Pick<RememberInput, "object" | "target">): Reader[] | undefined {
  const readers = list(value, "readers", MAX_READERS, checkReader);
  if (!readers) return undefined;
  if (readers.length === 0) throw invalid("readers must name somebody. To withdraw everybody use forget.");
  if (!body.object) throw invalid("readers need object: without it the entry could reach the whole company.");
  if (body.target !== "own-level") throw invalid('readers take no target other than "own-level".');
  return Array.from(new Set(readers));
}

/**
 * What only a job may say: `readers`, `readersMode: "replace"` and `decidedByUserId`. The Brain
 * refuses them from a person and from a customer key, and the first two from an agent as well.
 */
export function checkRememberCaller(ctx: BrainCallContext, body: RememberInput, mode: BrainCredentials["mode"]): void {
  const replaces = body.readersMode === "replace";
  const caller = mode === "customer-key" ? "with a customer key" : ctx.userId ? "for a person" : null;
  if (caller && body.decidedByUserId) throw invalid(`decidedByUserId is not allowed in a call ${caller}.`);
  const reader = caller ?? (ctx.agent ? "for an agent" : null);
  if (reader && body.readers) throw invalid(`readers are not allowed in a call ${reader}: only a job names them.`);
  if (reader && replaces) throw invalid(`readersMode replace is not allowed in a call ${reader}: only a job replaces a circle.`);
  if (body.readers?.some((entry) => typeof entry === "string" && entry.startsWith("org:") && entry !== `org:${ctx.organisationId}`)) {
    throw invalid("readers must not name another organisation than the one of the call.");
  }
  // The same danger as in `checkReaders`: a circle that was meant to get smaller would land in the
  // brain of the company on the old store, whatever the credentials of the caller are.
  if (replaces && !body.object) {
    throw invalid("readersMode replace needs object: it names the whole circle.");
  }
}

/** The remember input as the body of `POST /api/memory/remember`. `source` defaults to `productKey`. */
export function checkRemember(input: unknown, defaultSource: string): RememberInput & { source: string | BrainSource } {
  if (!isRecord(input)) throw invalid("remember input must be an object.");
  onlyMembers(input, REMEMBER_MEMBERS);
  const source = isRecord(input.source) ? checkSource(input.source) : productKey(input.source ?? defaultSource, "source");
  const kind = oneOf<MemoryKind>(input.kind, ENTRY_KINDS, "kind");
  if (typeof source !== "string" && kind !== "fact") throw invalid("source as an object is only allowed for kind fact.");
  const body: RememberInput & { source: string | BrainSource } = {
    source,
    sourceRef: text(input.sourceRef, "sourceRef", MAX_SOURCE_REF_CHARS),
    kind,
    content: text(input.content, "content", MAX_CONTENT_CHARS),
  };
  if (kind === "event") {
    if (typeof input.event !== "string" || !EVENT.test(input.event)) {
      throw invalid("event is required for kind event: a lower-case name such as signed, booked, won or lost.");
    }
    body.event = input.event;
  } else if (input.event !== undefined && input.event !== null) {
    throw invalid("event is only allowed for kind event.");
  }
  if (input.title !== undefined && input.title !== null) body.title = text(input.title, "title", MAX_TITLE_CHARS);
  body.target = checkTarget(input.target);
  const object = checkObject(input.object);
  if (object) body.object = object;
  const occurredAt = isoDate(input.occurredAt, "occurredAt");
  if (occurredAt) body.occurredAt = occurredAt;
  const validUntil = isoDate(input.validUntil, "validUntil");
  if (validUntil) body.validUntil = validUntil;
  const tags = list(input.tags, "tags", MAX_TAGS, (tag, at) => text(tag, at, MAX_TAG_CHARS));
  if (tags) body.tags = tags;
  const links = list(input.links, "links", MAX_LINKS, (link, at) => {
    if (!isRecord(link)) throw invalid(`${at} must be { source, sourceRef }.`);
    onlyMembers(link, ["source", "sourceRef"], `${at}.`);
    return {
      source: productKey(link.source, `${at}.source`),
      sourceRef: text(link.sourceRef, `${at}.sourceRef`, MAX_SOURCE_REF_CHARS),
    };
  });
  if (links) body.links = links;
  if (input.language !== undefined && input.language !== null) {
    body.language = oneOf<"de" | "en">(input.language, ["de", "en"], "language");
  }
  if (input.category !== undefined && input.category !== null) {
    body.category = text(input.category, "category", MAX_CATEGORY_CHARS);
  }
  if (input.readersMode !== undefined && input.readersMode !== null) {
    body.readersMode = oneOf<"add" | "replace">(input.readersMode, ["add", "replace"], "readersMode");
  }
  const readers = checkReaders(input.readers, body);
  if (readers) body.readers = readers;
  const decidedByUserId = optionalUuid(input.decidedByUserId, "decidedByUserId");
  if (decidedByUserId) body.decidedByUserId = decidedByUserId;
  for (const name of ["situation", "reason", "condition", "result"] as const) {
    if (input[name] !== undefined && input[name] !== null) body[name] = text(input[name], name, MAX_REASONING_CHARS);
  }
  if (input.knowledgeType !== undefined && input.knowledgeType !== null) {
    if (typeof input.knowledgeType !== "string" || !KNOWLEDGE_TYPE.test(input.knowledgeType)) {
      throw invalid("knowledgeType must be a lower-case name such as rule or lesson.");
    }
    body.knowledgeType = input.knowledgeType;
  }
  const capabilityId = optionalUuid(input.capabilityId, "capabilityId");
  if (capabilityId) body.capabilityId = capabilityId;
  for (const name of ["stepId", "runId", "taskId", "conversationId", "retrievalId"] as const) {
    if (input[name] !== undefined && input[name] !== null) body[name] = text(input[name], name, MAX_WORK_ID_CHARS);
  }
  if (input.dryRun !== undefined && input.dryRun !== null) {
    if (typeof input.dryRun !== "boolean") throw invalid("dryRun must be true or false.");
    body.dryRun = input.dryRun;
  }
  if (utf8Bytes(JSON.stringify(body)) >= MAX_BODY_BYTES) throw invalid("The entry as a whole must stay under 256 KB.");
  return body;
}

// --- recall ----------------------------------------------------------------------------------

/** A recall needs this much text; The Brain refuses shorter queries anyway. */
export const RECALL_MIN_QUERY_CHARS = 3;
/** Longer query text is cut: a recall is a search, not a write. */
export const RECALL_MAX_QUERY_CHARS = 1000;
export const RECALL_DEFAULT_LIMIT = 10;
/** The Brain's own maximum per recall (spec section 4). */
export const RECALL_MAX_ITEMS = 50;
/** At most this many tags in a recall's `tags` filter (The Brain refuses more). */
export const RECALL_MAX_TAGS = 10;

/**
 * The `tags` filter: every tag trimmed and lower-cased, duplicates dropped. `null` when the filter
 * is unusable. Unlike the other filters, ONE bad value refuses the whole filter: the tags are an
 * AND (an entry must carry all of them), so dropping one would widen the recall, and a product
 * that gates on a tag must never see entries without it because of a typo.
 */
function recallTags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const tag = entry.trim().toLowerCase();
    if (tag === "" || tag.length > MAX_TAG_CHARS) return null;
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags.length <= RECALL_MAX_TAGS ? tags : null;
}

const RECALL_MEMBERS: readonly string[] = [
  "query", "limit", "brains", "excludeKinds", "brainIds", "sources", "kinds", "since", "includeOwnProposals",
  "includeProposed", "tags", "audience",
];

/** The audience of a reading call as it is sent, or `null` when the value is none. */
export function readAudience(value: unknown): BrainAudience | null {
  if (value === "company") return "company";
  if (!isRecord(value) || unknownMember(value, ["teamId"]) !== undefined) return null;
  const teamId = typeof value.teamId === "string" ? value.teamId.trim().toLowerCase() : "";
  return UUID.test(teamId) ? { teamId } : null;
}

/** Why `recallBody` sends nothing. */
export type RecallRefusal = "too_short" | "unusable_filter";

/**
 * The recall body, or the reason no request is sent. Never throws: the caller of `recall` must
 * never see an exception.
 *
 * A filter only ever NARROWS a recall. So a wrong value inside a filter is dropped while at
 * least one good value remains (the result is narrower than asked, never wider). A filter that
 * was given but has no usable value left is refused as a whole (`unusable_filter`): sending the
 * recall without it would widen it to every readable brain, and a product that asked for
 * `brains: ["company"]` before posting into a shared channel must never get a person's own
 * entries because of a typo. A misspelled filter is refused for the same reason.
 */
export function recallBody(input: RecallInput): { body: Record<string, unknown> } | { refused: RecallRefusal } {
  const query = typeof input?.query === "string" ? input.query.trim() : "";
  if (query.length < RECALL_MIN_QUERY_CHARS) return { refused: "too_short" };
  const requested = typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.trunc(input.limit) : RECALL_DEFAULT_LIMIT;
  const body: Record<string, unknown> = {
    query: query.slice(0, RECALL_MAX_QUERY_CHARS),
    limit: Math.max(1, Math.min(RECALL_MAX_ITEMS, requested)),
  };
  let unusable = unknownMember(input as unknown as Record<string, unknown>, RECALL_MEMBERS) !== undefined;
  const strings = (value: unknown, keep: (entry: string) => boolean): string[] | undefined => {
    if (value === undefined || value === null) return undefined;
    const kept = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && keep(entry)) : [];
    if (kept.length === 0) {
      unusable = true;
      return undefined;
    }
    return Array.from(new Set(kept)).slice(0, MAX_BRAIN_IDS);
  };
  const brains = strings(input.brains, (entry) => RECALL_BRAIN_KINDS.includes(entry));
  if (brains) body.brains = brains;
  // An exclusion is the opposite of a narrowing filter: dropping one bad value would WIDEN the
  // recall. So every value must be a known kind, or nothing is sent.
  if (input.excludeKinds !== undefined && input.excludeKinds !== null) {
    const list: unknown = input.excludeKinds;
    if (!Array.isArray(list) || list.length === 0 || !list.every((k) => typeof k === "string" && (BRAIN_KINDS as readonly string[]).includes(k))) {
      unusable = true;
    } else {
      body.excludeKinds = Array.from(new Set(list as string[]));
    }
  }
  const brainIds = strings(input.brainIds, (entry) => UUID.test(entry.toLowerCase()));
  if (brainIds) body.brainIds = brainIds.map((entry) => entry.toLowerCase());
  const sources = strings(input.sources, (entry) => PRODUCT_KEY.test(entry));
  if (sources) body.sources = sources;
  const kinds = strings(input.kinds, (entry) => (MEMORY_KINDS as readonly string[]).includes(entry));
  if (kinds) body.kinds = kinds;
  if (input.since !== undefined && input.since !== null) {
    const ms = input.since instanceof Date ? input.since.getTime() : Date.parse(String(input.since));
    if (Number.isFinite(ms)) body.since = new Date(ms).toISOString();
    else unusable = true;
  }
  if (input.tags !== undefined && input.tags !== null) {
    const tags = recallTags(input.tags);
    if (tags) body.tags = tags;
    else unusable = true;
  }
  if (input.audience !== undefined) {
    const audience = readAudience(input.audience);
    if (audience) body.audience = audience;
    else unusable = true;
    // The old store knows the view and not the audience. Views without the company stay as they are:
    // an empty list would mean "every view".
    if (audience === "company" && (!brains || brains.includes("company"))) body.brains = ["company"];
  }
  if (unusable) return { refused: "unusable_filter" };
  if (input.includeOwnProposals === true) body.includeOwnProposals = true;
  if (input.includeProposed === true) body.includeProposed = true;
  return { body };
}

// --- context, outcome ------------------------------------------------------------------------

const CONTEXT_MIN_CHARS = 3;
const CONTEXT_MAX_CHARS = 4_000;
const CONTEXT_MAX_ITEMS = 20;
const MAX_USED_NODES = 100;
/** `before` and `after` of a verdict, each. */
const MAX_CHANGED_CHARS = 20_000;
const MAX_VERDICT_SITUATION_CHARS = 2_000;
/** A verdict, a judge, an action class. Which words there are is The Brain's to say. */
const WORD = /^[a-z][a-z_]{0,39}$/;
const CONTEXT_MEMBERS: readonly string[] = ["situation", "limit", "includeCases", "audience", "actionClass"];
const OUTCOME_MEMBERS: readonly string[] = [
  "retrievalId", "verdict", "judgedBy", "seenByHuman", "byUserId", "actionClass", "usedNodeIds", "before", "after",
  "situation", "runId", "taskId", "eventId",
];

function word(value: unknown, name: string): string {
  if (typeof value !== "string" || !WORD.test(value)) throw invalid(`${name} must be one lower-case word.`);
  return value;
}

function optionalFlag(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw invalid(`${name} must be true or false.`);
  return value;
}

/**
 * `context` and `outcome` take a token of the platform and nothing beside it. The Brain refuses a key
 * there, and a key with `x-user-id` would only claim who asks.
 */
export function onlyWithToken(mode: BrainCredentials["mode"], call: string): void {
  if (mode !== "on-behalf") throw invalid(`${call} needs on-behalf credentials: The Brain takes no key there.`);
}

/**
 * The body of a context, or `null` when there is too little to ask about. Everything else that is
 * wrong throws: a dropped audience would put private entries into a text others read.
 */
export function contextBody(input: unknown): (ContextInput & Record<string, unknown>) | null {
  if (!isRecord(input)) throw invalid("context input must be an object.");
  onlyMembers(input, CONTEXT_MEMBERS);
  if (typeof input.situation !== "string") throw invalid("situation must be a string.");
  const body: ContextInput & Record<string, unknown> = { situation: input.situation.trim().slice(0, CONTEXT_MAX_CHARS) };
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== "number" || !Number.isFinite(input.limit)) throw invalid("limit must be a number.");
    body.limit = Math.max(1, Math.min(CONTEXT_MAX_ITEMS, Math.trunc(input.limit)));
  }
  const includeCases = optionalFlag(input.includeCases, "includeCases");
  if (includeCases !== undefined) body.includeCases = includeCases;
  if (input.audience !== undefined) {
    const audience = readAudience(input.audience);
    if (!audience) throw invalid('audience must be "company" or { teamId }.');
    body.audience = audience;
  }
  if (input.actionClass !== undefined && input.actionClass !== null) body.actionClass = word(input.actionClass, "actionClass");
  return body.situation.length < CONTEXT_MIN_CHARS ? null : body;
}

/** The body of an outcome. The same input gives the same body, so a repeated report counts once. */
export function checkOutcome(input: unknown): OutcomeInput {
  if (!isRecord(input)) throw invalid("outcome input must be an object.");
  onlyMembers(input, OUTCOME_MEMBERS);
  const body: OutcomeInput = {
    retrievalId: text(input.retrievalId, "retrievalId", MAX_WORK_ID_CHARS),
    verdict: word(input.verdict, "verdict"),
  };
  for (const name of ["judgedBy", "actionClass"] as const) {
    if (input[name] !== undefined && input[name] !== null) body[name] = word(input[name], name);
  }
  const seenByHuman = optionalFlag(input.seenByHuman, "seenByHuman");
  if (seenByHuman !== undefined) body.seenByHuman = seenByHuman;
  const byUserId = optionalUuid(input.byUserId, "byUserId");
  if (byUserId) body.byUserId = byUserId;
  const usedNodeIds = list(input.usedNodeIds, "usedNodeIds", MAX_USED_NODES, (id, at) => uuid(id, at));
  if (usedNodeIds) body.usedNodeIds = Array.from(new Set(usedNodeIds));
  const limits = {
    before: MAX_CHANGED_CHARS, after: MAX_CHANGED_CHARS, situation: MAX_VERDICT_SITUATION_CHARS,
    runId: MAX_WORK_ID_CHARS, taskId: MAX_WORK_ID_CHARS, eventId: MAX_WORK_ID_CHARS,
  };
  for (const name of ["before", "after", "situation", "runId", "taskId", "eventId"] as const) {
    // A person filled in an empty field: the verdict counts, and an empty text is none.
    if ((name === "before" || name === "after" || name === "situation") && typeof input[name] === "string" && !present(input[name])) continue;
    if (input[name] !== undefined && input[name] !== null) body[name] = text(input[name], name, limits[name]);
  }
  return body;
}

// --- forget, inbox, review, share ------------------------------------------------------------

const FORGET_MEMBERS: readonly string[] = ["source", "sourceRef", "sourceRefPrefix", "brainIds", "reason", "decidedByUserId"];

export function checkForget(input: unknown, defaultSource: string): Record<string, unknown> {
  if (!isRecord(input)) throw invalid("forget input must be an object.");
  const hasRef = input.sourceRef !== undefined && input.sourceRef !== null;
  const hasPrefix = input.sourceRefPrefix !== undefined && input.sourceRefPrefix !== null;
  // A forget without either would mean "everything this product ever wrote". That is a
  // different action (organisation deletion runs through the platform fan-out), never a
  // missing argument.
  if (hasRef === hasPrefix) throw invalid("forget needs exactly one of sourceRef and sourceRefPrefix.");
  const body: Record<string, unknown> = { source: productKey(input.source ?? defaultSource, "source") };
  if (hasRef) body.sourceRef = text(input.sourceRef, "sourceRef", MAX_SOURCE_REF_CHARS);
  else body.sourceRefPrefix = text(input.sourceRefPrefix, "sourceRefPrefix", MAX_SOURCE_REF_CHARS);
  const brainIds = list(input.brainIds, "brainIds", MAX_BRAIN_IDS, (id, at) => uuid(id, at));
  // "In none of the brains" must not be read as "in all of them".
  if (brainIds?.length === 0) throw invalid("brainIds must name a brain, or be left out.");
  if (brainIds) body.brainIds = brainIds;
  // A misspelled brainIds would erase everywhere.
  onlyMembers(input, FORGET_MEMBERS);
  if (hasPrefix && String(body.sourceRefPrefix).length < MIN_PREFIX_CHARS) {
    throw invalid(`sourceRefPrefix must have at least ${MIN_PREFIX_CHARS} characters.`);
  }
  const { reason } = input;
  if (reason === undefined || reason === null) {
    // With `brainIds` as well: to take somebody out of a circle there is `BrainClient.narrow`.
    throw invalid("forget needs a reason: without one The Brain keeps the entry and still counts it as deleted.");
  }
  if (!isForgetReason(reason)) throw invalid(`reason must be one of ${FORGET_REASONS.join(", ")}.`);
  body.reason = reason;
  const decidedByUserId = optionalUuid(input.decidedByUserId, "decidedByUserId");
  if (decidedByUserId) body.decidedByUserId = decidedByUserId;
  else if (needsDecider(reason)) throw invalid(`reason ${reason} needs decidedByUserId.`);
  return body;
}

/** The inbox query string, starting with `?` or empty. */
export function inboxQueryString(query: InboxQuery | undefined): string {
  if (query === undefined || query === null) return "";
  if (!isRecord(query)) throw invalid("inbox query must be an object.");
  const params = new URLSearchParams();
  if (query.brain !== undefined) params.set("brain", oneOf<BrainLevel>(query.brain, BRAIN_LEVELS, "brain"));
  const collectionId = optionalUuid(query.collectionId, "collectionId");
  if (collectionId) params.set("collectionId", collectionId);
  if (query.brain === "team" && !collectionId && query.brainId === undefined) {
    throw invalid("inbox of a team brain needs collectionId or brainId.");
  }
  const brainId = optionalUuid(query.brainId, "brainId");
  if (brainId) params.set("brainId", brainId);
  if (query.limit !== undefined) {
    if (typeof query.limit !== "number" || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > RECALL_MAX_ITEMS) {
      throw invalid(`limit must be an integer from 1 to ${RECALL_MAX_ITEMS}.`);
    }
    params.set("limit", String(query.limit));
  }
  const encoded = params.toString();
  return encoded === "" ? "" : `?${encoded}`;
}

export function checkReview(input: unknown): ReviewInput {
  if (!isRecord(input)) throw invalid("review input must be an object.");
  const action = oneOf<ReviewInput["action"]>(input.action, REVIEW_ACTIONS, "action");
  const body: ReviewInput = { id: entryId(input.id, "id"), brainId: uuid(input.brainId, "brainId"), action };
  if (action === "edit") {
    if (input.title === undefined && input.content === undefined) throw invalid("edit needs a title or a content.");
    if (input.title !== undefined) body.title = text(input.title, "title", MAX_TITLE_CHARS);
    if (input.content !== undefined) body.content = text(input.content, "content", MAX_CONTENT_CHARS);
  } else if (input.title !== undefined || input.content !== undefined) {
    throw invalid("title and content are only allowed for edit.");
  }
  return body;
}

export function checkShare(input: unknown): ShareInput {
  if (!isRecord(input)) throw invalid("share input must be an object.");
  const target = input.target;
  if (!isRecord(target)) throw invalid("share target must be { brain: 'team' | 'company', collectionId? }.");
  // Sharing goes upwards only (spec section 4): never into a personal brain.
  const brain = oneOf<"team" | "company">(target.brain, ["team", "company"], "target.brain");
  const out: ShareInput = { id: entryId(input.id, "id"), brainId: uuid(input.brainId, "brainId"), target: { brain } };
  if (brain === "team") out.target.collectionId = uuid(target.collectionId, "target.collectionId (required for a team brain)");
  else if (target.collectionId !== undefined) throw invalid("target.collectionId is only allowed for a team brain.");
  return out;
}

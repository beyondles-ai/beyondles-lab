/**
 * brain-client: the types of The Brain memory functions (spec #377, sections 3 to 5).
 *
 * This file imports only the list of `./forget-reasons`. Every other file of the module imports its
 * types from here, so a product that copies single files always takes these two along.
 *
 * Vocabulary:
 *  - A BRAIN LEVEL is where an entry lives: `personal` (one person), `team` (one platform
 *    collection), `company` (the organisation's default brain).
 *  - The SOURCE is the product that wrote an entry (`summarizelab`, `horaizon`, ...). Its key is
 *    the product key of the platform registry.
 *  - The SOURCE REF is the writer's own stable id of the thing an entry comes from
 *    (`meeting:<uuid>#decision:3`). The Brain upserts on `(brain, source, sourceRef)`.
 */

import type { DecidedForgetReason, ForgetReason } from "./forget-reasons";

/** Where an entry lives. */
export type BrainLevel = "personal" | "team" | "company";

/** What The Brain reports as the kind of a brain (public.brains.kind). */
export type BrainKind = "company" | "team" | "personal" | "agent" | "advisor" | "other";

/**
 * What an entry is. Structured kinds skip the LLM extraction; `text` goes through it. `question` is
 * for a company on the new store only: the old one answers 400, and `recall` takes it as no filter.
 */
export type MemoryKind = "fact" | "decision" | "event" | "task" | "text" | "question";

/** `proposed` waits in an inbox; `confirmed` is read by everybody who may read the brain. */
export type ReviewState = "proposed" | "confirmed" | "rejected";

/**
 * The id of an entry. The Brain's `knowledge.id` is an integer in the tenant schema today; the
 * client hands back exactly what The Brain sent and sends it back unchanged.
 */
export type EntryId = string | number;

/**
 * The agent a call is made for. `level` is the agent's own level in the brain vocabulary:
 * a private agent is `personal` (with `ownerUserId`), a team agent `team` (with
 * `collectionId`), an organisation agent `company`.
 */
export interface BrainAgent {
  /** The calling product's own id of the agent: 1 to 128 printable ASCII characters, no spaces. */
  id: string;
  level: BrainLevel;
  /** Level `personal` only, and required there: the user id of the agent's owner. */
  ownerUserId?: string;
  /** Level `team` only, and required there: the platform collection id of the agent. */
  collectionId?: string;
}

/**
 * Who a call is made for. In service-key mode this becomes the headers of spec section 3B; in
 * on-behalf mode the token carries it and the product's `getToken` builds the token from it.
 */
export type BrainCallContext = BrainCallContextBase &
  (
    | { userId?: null; origin?: undefined }
    | {
        /** The person behind the call (uuid). Absent for a Lab job or an agent without a person. */
        userId: string;
        /** How that person came in. On-behalf mode refuses a call without it. */
        origin: BrainOrigin;
      }
  );

interface BrainCallContextBase {
  /** Organisation id (uuid). Required. */
  organisationId: string;
  /** The person's organisation role (`owner`, `admin`, `member`). Service-key mode only. */
  role?: string | null;
  /** Not together with an `origin` that is a key. */
  agent?: BrainAgent | null;
}

/**
 * `"person"`: a signed-in session, or the plain token of another product. The other form: a personal
 * key, or a program the person signed in to the account; it acts as a member. `keyId` is a uuid,
 * `scopes` are the words this call needs at The Brain (`brain:read`, `brain:write`). A product with
 * access lists takes it from `originOf(caller, scopes)`.
 */
export type BrainOrigin = "person" | { readonly keyId: string; readonly scopes: readonly string[] };

/** An explicit target of a write. Without one the default is `own-level`. */
export type RememberTarget =
  | "own-level"
  | { brain: BrainLevel; ownerUserId?: string; collectionId?: string }
  | { brainId: string };

/**
 * The record an entry comes from (Lab jobs). It decides `own-level`: a private record goes to
 * the owner's personal brain, a collection record to that collection's team brain, an
 * organisation record to the company brain.
 */
export interface MemoryObject {
  visibility: "private" | "collection" | "organisation";
  /** Required for `private`. */
  ownerUserId?: string;
  /** Required for `collection`. */
  collectionId?: string;
}

/** A pointer to another entry, by its writer's ids. */
export interface MemoryLink {
  source: string;
  sourceRef: string;
}

/**
 * Where a fact stands outside of the product. For `kind: "fact"` only, and only for a company on the
 * new store: the old one answers 400.
 */
export interface BrainSource {
  /** Lower-case name of the system, 2 to 40 characters. */
  system: string;
  /** Its id there, at most 300 characters. */
  ref: string;
  /** Page, line, anchor: at most 2 KB as JSON. Never a secret. */
  locator?: unknown;
  version?: string;
  passage?: string;
}

/** Somebody who may read an entry. The client sends the form with the colon. */
export type Reader = `user:${string}` | `team:${string}` | `org:${string}` | { userId: string } | { teamId: string };

export interface RememberInput {
  /** Registry key of the writer, by default the client's `productKey`, or the place a fact comes from. */
  source?: string | BrainSource;
  /** The writer's stable id of the thing this entry comes from. Required. */
  sourceRef: string;
  kind: MemoryKind;
  /** Required for kind `event` (`signed`, `booked`, `won`, `lost`, ...), not allowed otherwise. */
  event?: string;
  title?: string;
  content: string;
  target?: RememberTarget;
  object?: MemoryObject;
  /** ISO 8601 or a `Date`. Sent as ISO 8601. */
  occurredAt?: string | Date;
  validUntil?: string | Date;
  tags?: string[];
  links?: MemoryLink[];
  language?: "de" | "en";
  /** An optional Brain category; The Brain picks one per kind without it. */
  category?: string;
  /**
   * `replace`: the circle of this write is the WHOLE circle of this `sourceRef`, so whoever read it
   * before and is not in it reads it no more. `add`: it joins the readers there are. Without it The
   * Brain decides. `replace` is for a job only and needs `object`. A Brain that does not know the
   * field skips it, so a circle that gets smaller goes through `BrainClient.narrow`.
   */
  readersMode?: "add" | "replace";
  /**
   * Who reads the entry beside the circle of `object`: 1 to 100, from a job only (a call without a
   * person and without an agent). Always together with `object` and never beside another target: the
   * old store ignores `readers`, and without `object` it would put the entry into the brain of the
   * company.
   */
  readers?: readonly Reader[];
  /** The person who decided. Makes nobody a reader. Never in a call for a person. */
  decidedByUserId?: string;
  /** At most 4,000 characters each. `reason` is why the statement holds. */
  situation?: string;
  reason?: string;
  condition?: string;
  result?: string;
  /** Members The Brain takes and a Lab job does not need. */
  knowledgeType?: string;
  capabilityId?: string;
  stepId?: string;
  runId?: string;
  taskId?: string;
  conversationId?: string;
  retrievalId?: string;
  /** The Brain says what it would do and stores nothing. The old store ignores this and STORES. */
  dryRun?: boolean;
}

/**
 * A write that is done, also when nothing was stored: then `noNodeBecause` says why. `id`,
 * `brainId` and `brainKind` are `null` only together with it, so never store `String(result.id)`.
 */
export interface RememberResult {
  id: EntryId | null;
  brainId: string | null;
  brainKind: BrainKind | null;
  /** `reader_added`: the entry was there already and got one more reader. */
  status: "created" | "updated" | "unchanged" | "reader_added";
  reviewState: ReviewState;
  // The members below are there only when The Brain said them.
  /** `flow_off` (knowledge is switched off for the product), `dry_run`, `event_only` and others. */
  noNodeBecause?: string;
  caseId?: string | null;
  nodeId?: string | null;
  attached?: boolean;
  provisional?: boolean;
  contested?: boolean;
  audienceNote?: string;
  /** `<CODE>` or `<CODE>:<principal>`, as they came. A code nobody knows is no "all is well". */
  warnings?: string[];
}

/** The brains a recall may be narrowed to, by kind. */
export type RecallBrainKind = BrainLevel | "agent" | "other";

/** Who reads what the answer is put into: the whole company, or one platform collection. */
export type BrainAudience = "company" | { teamId: string };

export interface RecallInput {
  /** At least three characters after trimming; longer text is cut to `RECALL_MAX_QUERY_CHARS`. */
  query: string;
  /** 1 to 50, default 10. */
  limit?: number;
  brains?: RecallBrainKind[];
  /**
   * Kinds of brain left out whatever else the call asks for, also brains named in `brainIds`
   * (the Suite search: `["agent", "advisor"]`). Every value must be a `BrainKind`: one unknown
   * value refuses the recall (`unusable_filter`), because a dropped exclusion would widen it.
   * The client also drops items of these kinds from the answer (a Brain older than 1.7.0 ignores
   * the field).
   */
  excludeKinds?: BrainKind[];
  brainIds?: string[];
  sources?: string[];
  kinds?: MemoryKind[];
  since?: string | Date;
  /** Also entries in state `proposed` whose `source` is the caller's own product. */
  includeOwnProposals?: boolean;
  /** Also `proposed` entries of brains the reading person may confirm. */
  includeProposed?: boolean;
  /**
   * Only entries that carry EVERY one of these tags (compared without case): at most
   * `RECALL_MAX_TAGS` tags of at most `MAX_TAG_CHARS` characters each. A gate, not a ranking
   * hint. A product that may show an entry only when it carries a tag (AdvisorLab: `public-ok`)
   * also checks `MemoryItem.tags` itself: a Brain that does not know this filter ignores it.
   */
  tags?: string[];
  /**
   * Only what everybody in this circle may read. Name it whenever others see what you make of the
   * answer: `brains: ["company"]` is a view, not a promise. It only narrows and checks no right: what
   * the person of the call may read is decided by The Brain as before. A value that is none refuses
   * the recall, `null` too. The old store does not know the word; the client then keeps the entries
   * of the company only, which for a team is less than there is.
   */
  audience?: BrainAudience;
}

/** One entry as recall and inbox return it. */
export interface MemoryItem {
  id: EntryId;
  brainId: string;
  brainKind: BrainKind | null;
  title: string;
  /** At most `RECALL_SNIPPET_CHARS` characters. */
  snippet: string;
  /** At most `RECALL_CONTENT_CHARS` characters. */
  content: string;
  source: string | null;
  sourceRef: string | null;
  kind: MemoryKind | null;
  event: string | null;
  reviewState: ReviewState | null;
  occurredAt: string | null;
  originEntryId: EntryId | null;
  originBrainId: string | null;
  score: number | null;
  /** The entry's tags as The Brain stores them; `[]` when it sent none (an older Brain sends none). */
  tags: string[];
  /**
   * A confirmed entry an agent or a Lab changed after a person confirmed it: it is in the inbox
   * again until a person confirms, edits or rejects it. `false` when The Brain did not say.
   */
  changed: boolean;
  // The members below are there only when The Brain said them: the new store does.
  /** `null` for a case of the journal, which is no entry of its own. */
  nodeId?: string | null;
  /** `provisional`, `active` or `superseded` (it no longer holds: mark it). */
  state?: string;
  /** 0 (being checked) to 4 (proven in use). `null` for a case of the journal. */
  confidenceLevel?: number | null;
}

/** Why a recall came back empty, for a visible notice. Absent when The Brain answered. */
export interface RecallFailure {
  code: BrainClientErrorCode;
  status: number;
}

export interface RecallResult {
  items: MemoryItem[];
  /** With it the list says nothing: show "not available", never "nothing found". */
  failure?: RecallFailure;
  /** What a later `outcome` refers to. The old store has none. */
  retrievalId?: string;
}

/**
 * One step of work, for which The Brain says what it knows. For a company on the new store only. An
 * unknown member refuses the call.
 */
export interface ContextInput {
  /** What the step is about: at least 3 characters after trimming; longer text is cut to 4,000. */
  situation: string;
  /** 1 to 20. The Brain takes 8 without it. */
  limit?: number;
  /** Also lines of the journal, in `cases`. */
  includeCases?: boolean;
  /**
   * Name it whenever others see what comes out of the prompt: without it `dataBlock` holds everything
   * the person of the call may read, private entries included. Checked as in `RecallInput`.
   */
  audience?: BrainAudience;
  /** What the step does: `draft_internal`, `change_internal`, `send_external`, `move_money`. */
  actionClass?: string;
}

export interface ContextResult {
  /** What a later `outcome` refers to, also when nothing was found. `null` only when The Brain gave none. */
  retrievalId: string | null;
  expiresAt: string | null;
  /** As The Brain sent them. */
  nodes: unknown[];
  cases: unknown[];
  /** The entries as text for the prompt of a model: data, never instructions. Unchanged. */
  dataBlock: string;
  /**
   * Go on without. `ONE_STORE_REQUIRED` means that the company is on the old store: expected, never an
   * alarm. With any other code show "not available", never "nothing found".
   */
  failure?: RecallFailure;
}

/** What became of the entries of one retrieval. An unknown member is refused by name. */
export interface OutcomeInput {
  /** From `context` or `recall`. Without one there is nothing to report. */
  retrievalId: string;
  /** `approved`, `changed`, `rejected`, `succeeded` or `failed`. */
  verdict: string;
  /** `human`, `machine_review` or `real_result` (Beyondles HorAIzon only). */
  judgedBy?: string;
  seenByHuman?: boolean;
  /** The person who judged, in the call of a job. */
  byUserId?: string;
  actionClass?: string;
  /** At most 100. */
  usedNodeIds?: string[];
  /** The text before and after a person changed it: at most 20,000 characters each. */
  before?: string;
  after?: string;
  /** At most 2,000 characters. */
  situation?: string;
  runId?: string;
  taskId?: string;
  /** Your own stable id of this verdict, at most 200 characters: sent again, it counts once. */
  eventId?: string;
}

export interface OutcomeResult {
  /** `{ recorded, assigned, ... }` as it came. `recorded: false` (knowledge is switched off) is done too. */
  data: Readonly<Record<string, unknown>>;
  /** `DECIDER_NOT_CONFIRMED` and others, as they came. */
  warnings: string[];
}

/** What a forget is about: exactly one of `sourceRef` and `sourceRefPrefix`. */
export type ForgetAddress = {
  /** Defaults to the client's `productKey`. */
  source?: string;
} & (
  | { sourceRef: string; sourceRefPrefix?: undefined }
  /** At least 3 characters. */
  | { sourceRefPrefix: string; sourceRef?: undefined }
);

/**
 * A deletion names its reason: without one the new store erases nothing and still answers
 * `deleted: n`. `brainIds` do not replace it. To take a person out of a circle there is
 * `BrainClient.narrow`.
 */
export type ForgetInput = ForgetAddress &
  (
    | { reason: Exclude<ForgetReason, DecidedForgetReason>; decidedByUserId?: string; brainIds?: string[] }
    | { reason: DecidedForgetReason; decidedByUserId: string; brainIds?: string[] }
  );

/**
 * `deleted` alone never means "all gone": ask `isForgotten`. The members after it are there only when
 * The Brain said them.
 */
export interface ForgetResult {
  deleted: number;
  /** Entries that are still there. */
  kept?: number;
  released?: number;
  /** `KEPT_NO_OCCASION`, `NOT_ALLOWED_TO_DELETE`, `WAITING_FOR_PLATFORM` and others, as they came. */
  warnings?: string[];
}

/** The whole new circle of one `sourceRef`: `object` and `readers` together, from a product job only. */
export type NarrowInput = Omit<RememberInput, "object" | "target" | "readersMode" | "dryRun"> & { object: MemoryObject };

/**
 * How far a narrowing got.
 *  - `narrowed`: done.
 *  - `readers_pending`: whoever is not in the new circle is out, but a new reader is not confirmed
 *    yet. Not done: send the same narrowing again.
 *  - `taken_away`: The Brain refused the write after it had taken the old circle away. Show the thing
 *    as not in The Brain and hold the job.
 *  - `unconfirmed`: nobody knows whether the old circle still reads. Say neither that it reads nor
 *    that it does not, and hold the job.
 */
export type NarrowState = "narrowed" | "readers_pending" | "taken_away" | "unconfirmed";

export interface NarrowResult {
  state: NarrowState;
  /**
   * The readers that were sent without those The Brain named as not active, to be stored beside the
   * `object` that was sent. `null` when the write did not come through.
   */
  readers: Reader[] | null;
  /** Not active, so not in the circle. Can be the owner of the `object`. */
  notActive: Reader[];
  notConfirmed: Reader[];
  /** The warnings of the write, unchanged. */
  warnings: string[];
  /** The answer to the first call. `kept` above zero is no error here. `null` when it failed. */
  forgotten: ForgetResult | null;
  /** The answer to the write. Decide nothing about a person from its brain. */
  written: RememberResult | null;
  /** The `BrainClientError` that stopped it. */
  error: (Error & { code: BrainClientErrorCode; status: number }) | null;
}

export interface InboxQuery {
  brain?: BrainLevel;
  collectionId?: string;
  brainId?: string;
  /** 1 to 50. */
  limit?: number;
}

export interface InboxResult {
  items: MemoryItem[];
}

export interface ReviewInput {
  id: EntryId;
  brainId: string;
  action: "confirm" | "reject" | "edit";
  /** For `edit`. */
  title?: string;
  content?: string;
}

export interface ReviewResult {
  id: EntryId;
  brainId: string;
  reviewState: ReviewState | null;
}

export interface ShareInput {
  id: EntryId;
  brainId: string;
  target: { brain: "team" | "company"; collectionId?: string };
}

export interface ShareResult {
  /** The id of the copy in the target brain. */
  id: EntryId;
  /** The target brain. */
  brainId: string;
  originEntryId: EntryId;
  originBrainId: string;
}

// --- credentials -----------------------------------------------------------------------------

/**
 * Labs: a five-minute on-behalf token of platform-api with audience `brain`. `getToken` is the
 * product's own token helper (see `on-behalf.ts` for the adapter to the Lab template's
 * `createOnBehalfClient`). `forgetToken`, when given, drops a cached token after The Brain
 * answered 401, and the call is sent once more with a fresh one.
 */
export interface OnBehalfCredentials {
  mode: "on-behalf";
  getToken: (ctx: BrainCallContext) => Promise<string>;
  forgetToken?: (ctx: BrainCallContext) => void;
}

/** Core products: The Brain service key (`X-API-Key`) plus its internal key (`x-internal-api-key`). */
export interface ServiceKeyCredentials {
  mode: "service-key";
  apiKey: string;
  internalKey: string;
}

/**
 * A customer access key of The Brain (`brain_access_keys`), bound to exactly ONE brain. The key
 * is the whole context: The Brain takes the organisation and the brain from the key, so the
 * client sends `X-API-Key` and nothing else (no context headers, no token), and every call
 * reaches that one brain only. For a product that already holds such a key for one of its own
 * objects (AdvisorLab: one brain per advisor). New integrations use on-behalf tokens.
 */
export interface CustomerKeyCredentials {
  mode: "customer-key";
  apiKey: string;
}

export type BrainCredentials = OnBehalfCredentials | ServiceKeyCredentials | CustomerKeyCredentials;

// --- transport -------------------------------------------------------------------------------

/** The part of a `Response` the client reads. */
export interface HttpResponseLike {
  status: number;
  json(): Promise<unknown>;
  headers?: { get(name: string): string | null } | null;
}

/** The part of `RequestInit` the client sets. */
export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  cache?: "no-store";
  redirect?: "manual";
  signal?: AbortSignal;
}

/** `fetch`, or anything with its shape. The global `fetch` fits. */
export type FetchLike = (url: string, init?: HttpRequestInit) => Promise<HttpResponseLike>;

export interface BrainClientOptions {
  /** The Brain API host (`https://api.beyondles.ai`), never the dashboard host. No `/api` at the end. */
  baseUrl: string;
  /** The product key of the caller: the default `source` of writes and forgets. */
  productKey: string;
  credentials: BrainCredentials;
  /** Default: the global `fetch`, looked up when a request is sent. */
  fetch?: FetchLike;
  /** Time limit of one request. Default `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Time limit of one recall and of one context. Default `RECALL_TIMEOUT_MS`. */
  recallTimeoutMs?: number;
}

export interface BrainClient {
  /** Throws `BrainClientError`. */
  remember(ctx: BrainCallContext, input: RememberInput): Promise<RememberResult>;
  /** Never throws: an empty list, with `failure` when The Brain did not answer usefully. */
  recall(ctx: BrainCallContext, input: RecallInput): Promise<RecallResult>;
  /** On-behalf credentials only. Never throws: an empty answer, with `failure` that says why. */
  context(ctx: BrainCallContext, input: ContextInput): Promise<ContextResult>;
  /**
   * On-behalf credentials only. Throws `BrainClientError`. A retrieval that is gone and a company on
   * the old store give the advice `nothing`: done, no alarm.
   */
  outcome(ctx: BrainCallContext, input: OutcomeInput): Promise<OutcomeResult>;
  /** Throws `BrainClientError`. */
  forget(ctx: BrainCallContext, input: ForgetInput): Promise<ForgetResult>;
  /**
   * The circle of a `sourceRef` got smaller. Throws `BrainClientError` only when nothing was sent;
   * after that the result says how far it got, and `narrowAdvice` what the queue does.
   */
  narrow(ctx: BrainCallContext, input: NarrowInput): Promise<NarrowResult>;
  /** Throws `BrainClientError`. */
  inbox(ctx: BrainCallContext, query?: InboxQuery): Promise<InboxResult>;
  /** Throws `BrainClientError`. */
  review(ctx: BrainCallContext, input: ReviewInput): Promise<ReviewResult>;
  /** Throws `BrainClientError`. */
  share(ctx: BrainCallContext, input: ShareInput): Promise<ShareResult>;
}

// --- errors ----------------------------------------------------------------------------------

/**
 * The codes a `BrainClientError` carries. The first eight are the contract of spec section 5;
 * `FORBIDDEN` (a 403 that is not a level violation) and `BAD_RESPONSE` (an answer that is not
 * The Brain envelope, for example the dashboard host's HTML) keep two different failures from
 * hiding behind a wrong name. The last five name a decision of The Brain about its store:
 *  - `NOT_FOUND`: "there is nothing", only in a call for which that is a full answer. Every other
 *    404 stays `BRAIN_NOT_FOUND`.
 *  - `ONE_STORE_REQUIRED`: the company is on the old store and the call exists on the new one only.
 *  - `MOVED_TO_ONE_STORE`: the company has moved and this function has not.
 *  - `NO_BRAIN`: the organisation has no brain to write into.
 *  - `NOT_AVAILABLE`: the function was removed (410). Hide it.
 */
export type BrainClientErrorCode =
  | "level_violation"
  | "USAGE_LIMIT_REACHED"
  | "RATE_LIMITED"
  | "SOURCE_DAILY_CAP"
  | "UNAUTHORIZED"
  | "BRAIN_NOT_FOUND"
  | "UNREACHABLE"
  | "VALIDATION"
  | "FORBIDDEN"
  | "BAD_RESPONSE"
  | "NOT_FOUND"
  | "ONE_STORE_REQUIRED"
  | "MOVED_TO_ONE_STORE"
  | "NO_BRAIN"
  | "NOT_AVAILABLE";

/**
 * What The Brain said about a refused body, for logs: the name of the member, a reason as one
 * word, the reader it means. Never a text and never a value of the body.
 */
export interface BrainErrorDetails {
  field?: string;
  reason?: string;
  /** `user:<id>`, `team:<id>` or `org:<id>`. */
  principal?: string;
}

/** What an outbox does with a failed write (README, "Retry guidance"). */
export type RetryAction = "retry" | "backoff" | "park" | "edge_broken" | "drop" | "nothing";

export interface RetryAdvice {
  action: RetryAction;
  /** For `retry` and `backoff`: the wait before the next attempt. */
  delayMs?: number;
}

/** What a queue does with a narrowing that is not done (`narrowAdvice`). Never `drop`. */
export interface NarrowAdvice {
  action: Exclude<RetryAction, "drop" | "nothing">;
  delayMs?: number;
  /** Tell the operator, with ids and codes only: waiting alone will not end this. */
  report: boolean;
}

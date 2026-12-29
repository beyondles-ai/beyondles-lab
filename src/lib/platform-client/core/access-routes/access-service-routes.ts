/**
 * platform-client, the access routes other SERVICES call (SPEC-access-core 13.7,
 * 18.1), and the small HTTP kit both route files share.
 *
 * Nobody here is a person in front of a screen. Each route has one kind of proof and takes no
 * other: the reassign key, the read key, a token of a product without a person, or a token that
 * names one. The organisation always comes from the token where there is one.
 *
 * How a proof is checked belongs to the product (it holds the keys and the public keys of the
 * tokens), so the checks come in through `service`. Without it all of these answer 404, exactly
 * as if they were not mounted.
 *
 * Web `Request` and `Response` only, no framework (24m.5).
 */
import {
  AccessRefusedError,
  AccessUnavailableError,
  P,
  accessOutboxHealth,
  applyChange,
  checkConsents,
  endConsentsFor,
  levelOf,
  loadNames,
  loadThing,
  offboardingExecute,
  offboardingInventory,
  offboardingReinstate,
  ownedSharedThings,
  registerConsents,
  summarizeThings,
  usedByConsents,
  type AccessHealth,
  type AccessViewSources,
  type Caller,
  type HandoverAnswer,
  type ItemOwner,
  type LeavingStep,
  type Log,
  type OffboardingExecuteBody,
  type OffboardingInventoryBody,
  type OffboardingReinstateBody,
  type Ref,
  type SqlExecutor,
  type ThingRef,
  type ThingsSummaryBody,
} from "../access-list/index";
import { rethrowSignal } from "./signals";

/* ---------------------------------------------------------------------------------- HTTP */

type Params = Record<string, string | string[] | undefined>;
/**
 * Required, and a promise: `next build` (15.5) refuses a re-exported handler with an optional
 * context or with `params` that may be a plain object. Next 14 hands over the plain object and
 * does not check it; the handlers wait for either.
 */
export type RouteContext = { params: Promise<Params> };
export type RouteHandler = (request: Request, context: RouteContext) => Promise<Response>;
export interface RouteHandlers {
  GET: RouteHandler;
  POST: RouteHandler;
  PUT: RouteHandler;
  DELETE: RouteHandler;
}
export type Method = keyof RouteHandlers;

export interface RouteCall {
  request: Request;
  /** What stands in the place of `:name` in the pattern. */
  at: Record<string, string>;
}
export interface Route {
  method: Method;
  /** Below the base, `:name` for one segment. */
  pattern: string;
  run(call: RouteCall): Promise<Response>;
}

const MAX_BODY_BYTES = 64 * 1024;
/** One patch may name 100 principals of 300 characters, a service call 5,000 of a circle. */
export const MAX_SERVICE_BODY_BYTES = 1024 * 1024;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
export const good = (data: unknown, status = 200): Response => json(status, { success: true, data });

/** English, for a log or a developer. The screen translates by `code` (13). */
const MESSAGES: Readonly<Record<string, string>> = {
  UNAUTHENTICATED: "Sign in first.",
  HUMAN_ONLY: "Only a person at the screen can do this.",
  FORBIDDEN: "Your level is too low for this.",
  NOT_FOUND: "Not found.",
  ACCESS_REQUIRED: "You need access to open this.",
  NOT_AVAILABLE: "This is not available to you.",
  VALIDATION: "The request is not well formed.",
  VERSION_CONFLICT: "Somebody else changed this in the meantime.",
  CONFIRM_REQUIRED: "This has to be confirmed first.",
  ALREADY_DECIDED: "This was decided already.",
  RATE_LIMITED: "Too many requests. Try again in a moment.",
  ACCESS_UNAVAILABLE: "Access cannot be checked right now.",
  INVENTORY_REQUIRED: "Ask for the inventory first. Nothing was handed over.",
  CALLER_NOT_ALLOWED: "This service may not ask for that.",
  PAYLOAD_TOO_LARGE: "The request is too large.",
};
export function problem(status: number, code: string, details?: unknown, headers?: Record<string, string>): Response {
  const message = MESSAGES[code] ?? "The request was refused.";
  return json(status, { success: false, error: { code, message, ...(details === undefined ? {} : { details }) } }, headers);
}
/** One answer for an unknown id, a foreign organisation, no level, the trash and a lock (13.5). */
export const notFound = (): Response => problem(404, "NOT_FOUND");

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** A body with these members and no others. */
export function hasOnly(value: unknown, members: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((member) => members.includes(member));
}
export const isText = (value: unknown, max = 300): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

function match(segments: readonly string[], pattern: string): Record<string, string> | null {
  const parts = pattern.split("/");
  if (parts.length !== segments.length) return null;
  const values: Record<string, string> = {};
  for (const [index, part] of parts.entries()) {
    const segment = segments[index] as string;
    if (part.startsWith(":")) values[part.slice(1)] = segment;
    else if (part !== segment) return null;
  }
  return values;
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    rethrowSignal(error);
    return segment;
  }
}
async function segmentsOf(request: Request, context: RouteContext, basePath: string): Promise<string[]> {
  // A server of a product's own may call without one, whatever the type says.
  const params = await (context as RouteContext | undefined)?.params;
  // The catch-all file of 13. A product with one file per route has other names: then the address counts.
  if (Array.isArray(params?.path)) return params.path.map(String);
  const { pathname } = new URL(request.url);
  const base = basePath.replace(/\/+$/, "");
  if (!pathname.startsWith(`${base}/`)) return [];
  return pathSegments(pathname.slice(base.length + 1));
}
/** The parts of a path as a catch-all file gets them. */
export const pathSegments = (pathname: string): string[] =>
  pathname.split("/").filter((segment) => segment !== "").map(decoded);

/** The handlers of some routes. Everything they do not know is the ordinary 404. */
export function handlersOf(routes: readonly Route[], options: { basePath: string; log: Log }): RouteHandlers {
  const handle =
    (method: Method): RouteHandler =>
    async (request, context) => {
      try {
        const segments = await segmentsOf(request, context, options.basePath);
        const found = routes.flatMap((route) => {
          const at = match(segments, route.pattern);
          return at === null ? [] : [{ route, at }];
        });
        if (found.length === 0) return notFound();
        const hit = found.find(({ route }) => route.method === method);
        if (hit !== undefined) return await hit.route.run({ request, at: hit.at });
        const Allow = [...new Set(found.map(({ route }) => route.method))].join(", ");
        return problem(405, "METHOD_NOT_ALLOWED", undefined, { Allow });
      } catch (error) {
        rethrowSignal(error);
        if (error instanceof AccessUnavailableError) return problem(503, "ACCESS_UNAVAILABLE");
        if (error instanceof AccessRefusedError) return problem(error.status, error.code);
        options.log({
          level: "error",
          code: "ACCESS_ROUTE_FAILED",
          message: "An access route failed.",
          detail: { method, error: error instanceof Error ? error.name : "unknown", reason: codeOf(error) },
        });
        return problem(500, "INTERNAL");
      }
    };
  return { GET: handle("GET"), POST: handle("POST"), PUT: handle("PUT"), DELETE: handle("DELETE") };
}
/** The code of our own errors and of a database driver. Never a message: it may quote a row. */
function codeOf(error: unknown): string | null {
  const code = isRecord(error) || error instanceof Error ? (error as { code?: unknown }).code : null;
  return typeof code === "string" ? code : null;
}

/** Read chunk by chunk and given up at the limit. `null` = too large. */
async function readText(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The JSON of a body, or the refusal. An empty body reads as `{}`. */
export async function readBody(
  request: Request,
  limit = MAX_BODY_BYTES,
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const text = await readText(request, limit);
  if (text === null) return { ok: false, response: problem(413, "PAYLOAD_TOO_LARGE") };
  if (text.trim() === "") return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch (error) {
    rethrowSignal(error);
    return { ok: false, response: problem(400, "VALIDATION") };
  }
}

/* -------------------------------------------------------------------------------- limits */

/** Counts one call. A shared store may be put in its place; the numbers of 18.6 stay here. */
export interface AccessRateLimiter {
  take(
    key: string,
    limit: number,
    windowMs: number,
  ): RateLimitResult | Promise<RateLimitResult>;
}
export type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

const COUNTERS_MAX = 10_000;

/** Per process, fixed windows. Several processes together allow a multiple of the numbers. */
export function memoryRateLimiter(now: () => number = Date.now): AccessRateLimiter {
  const counters = new Map<string, { until: number; used: number }>();
  return {
    take(key, limit, windowMs) {
      const at = now();
      const found = counters.get(key);
      if (found !== undefined && found.until > at) {
        found.used += 1;
        if (found.used <= limit) return { ok: true };
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((found.until - at) / 1_000)) };
      }
      if (counters.size >= COUNTERS_MAX) {
        for (const [name, counter] of counters) if (counter.until <= at) counters.delete(name);
        // Still full: the oldest goes, so that memory has an end.
        const oldest = counters.keys().next();
        if (counters.size >= COUNTERS_MAX && !oldest.done) counters.delete(oldest.value);
      }
      counters.delete(key);
      counters.set(key, { until: at + windowMs, used: 1 });
      return { ok: true };
    },
  };
}
export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** `null`, or the 429 with `Retry-After`. */
export async function limited(
  limiter: AccessRateLimiter,
  key: string,
  limit: number,
  windowMs = MINUTE,
): Promise<Response | null> {
  const taken = await limiter.take(key, limit, windowMs);
  return taken.ok ? null : problem(429, "RATE_LIMITED", undefined, { "Retry-After": String(taken.retryAfterSeconds) });
}

/* ------------------------------------------------------------------------------- service */

/**
 * What only the product can check (13.7). A check that cannot be made throws
 * `AccessUnavailableError`; a proof that is wrong is `false` or `null`.
 */
export interface AccessServiceConfig {
  /** `X-API-Key` against `PLATFORM_REASSIGN_KEY`, in constant time. An unset key refuses everybody. */
  reassignKey(presented: string): boolean | Promise<boolean>;
  /** `X-API-Key` against `PLATFORM_EXPORT_KEY`, in constant time. An unset key refuses everybody. */
  readKey(presented: string): boolean | Promise<boolean>;
  /**
   * A classic on-behalf token WITHOUT a person, `aud` = this product. `null` for every other
   * token, above all for one with a `sub`. `callingProduct` is its `cp`.
   */
  serviceToken(token: string): Promise<{ organisationId: string; callingProduct: string } | null>;
  /**
   * An on-behalf token that NAMES a person: his caller and the `cp`. The caller is built from the
   * verified claims with `callerFromClaims`, as at every other door. A classic token of
   * Beyondles HorAIzon then carries no admin role of its person (8.2, 24z.22 m).
   */
  personToken(token: string): Promise<{ caller: Caller; callingProduct: string } | null>;
  /** The person's own Suite token from `X-User-Token` (`principalsOf`, mode `token`). */
  userToken(token: string): Promise<Caller | null>;
  /** A person as the rule sees him now. `null` = no active member, or without this product. */
  callerOf(organisationId: string, userId: string): Promise<Caller | null>;
  /**
   * Does `ref`, a thing of this product, hold a STORED reference to `target` (13.5)? Only one that
   * was stored after a check of `use`, never an id in a free text. Whether the person sees `ref`
   * is checked before. Without it nothing refers to anything.
   */
  refers?(tx: SqlExecutor, question: { ref: ThingRef; target: Ref }): Promise<boolean>;
  /** The three numbers of the health answer the tables do not hold. */
  health(): Promise<{ lastOutboxRunAt: Date | null; keysDrift: number; lastReconcileAt: Date | null }>;
  /** Did the person have this product when he left? Default: what the tables show (18.1). */
  personHadAccess?(organisationId: string, userId: string): Promise<boolean>;
  /** The product's own step when a person leaves: numbers, its own rows, or a refusal with a code. */
  leaving?: LeavingStep;
}

export interface ServiceRoutesInput {
  sources: AccessViewSources;
  service: AccessServiceConfig | undefined;
  limiter: AccessRateLimiter;
  onChanged(): void;
}

const SERVICE_PER_MINUTE = 300;
const HANDOVER_ITEMS_MAX = 200;
const SUMMARY_MAX = 100;
const TITLES_MAX = 100;

const isId = (value: unknown): value is string => isText(value, 128);
const isVersion = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const plainRef = (value: unknown): value is { type: string; id: string } =>
  hasOnly(value, ["type", "id"]) && isText(value.type, 40) && isId(value.id);

/** The members of a body that hold an id of the platform: a company, a person, a case. */
const PLATFORM_IDS = ["caseId", "organisationId", "userId", "soleUserId", "actorUserId", "adminUserId", "successorUserId"];

/**
 * The platform compares these ids without regard to case, the lists compare them exactly and hold them in
 * lower case. So they get that spelling here, where they come in, and a departure never stops at a capital.
 */
const inOneSpelling = (body: unknown): unknown =>
  isRecord(body)
    ? Object.fromEntries(
        Object.entries(body).map(([name, value]) => [
          name,
          typeof value === "string" && PLATFORM_IDS.includes(name) ? value.toLowerCase() : value,
        ]),
      )
    : body;

const bearerOf = (request: Request): string | null =>
  /^Bearer ([^\s]{1,8192})$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
const unproven = (): Response => problem(401, "UNAUTHENTICATED");

/** The groups `service` (`/api/platform/access`) and `offboarding` (`/api/platform/offboarding`). */
export function serviceRoutes(input: ServiceRoutesInput): { service: Route[]; offboarding: Route[] } {
  const { sources, service, limiter, onChanged } = input;
  if (service === undefined) return { service: [], offboarding: [] };
  const { registry, transaction, log } = sources;
  const now = sources.now ?? (() => new Date());

  const withKey = async (request: Request, check: (key: string) => boolean | Promise<boolean>): Promise<boolean> => {
    const key = request.headers.get("x-api-key");
    return key !== null && key !== "" && (await check(key)) === true;
  };
  const read = async (request: Request) => {
    const sent = await readBody(request, MAX_SERVICE_BODY_BYTES);
    return sent.ok ? { ...sent, body: inOneSpelling(sent.body) } : sent;
  };

  /** A route for the token of a product without a person. */
  const forService =
    (work: (from: { organisationId: string; callingProduct: string }, body: unknown) => Promise<Response>): Route["run"] =>
    async ({ request }) => {
      const token = bearerOf(request);
      const from = token === null ? null : await service.serviceToken(token);
      if (from === null) return unproven();
      const key = `service|${from.callingProduct}|${from.organisationId}`;
      const stopped = await limited(limiter, key, SERVICE_PER_MINUTE);
      if (stopped !== null) return stopped;
      const sent = await read(request);
      return sent.ok ? work(from, sent.body) : sent.response;
    };

  /**
   * Questions one product asks another (13.7: "every registered product"). The platform signs its
   * own calls as `platform`. It is no product, asks neither of these, and would see across all.
   */
  const forProduct = (work: Parameters<typeof forService>[0]): Route["run"] =>
    forService(async (from, body) => (from.callingProduct === "platform" ? problem(403, "CALLER_NOT_ALLOWED") : work(from, body)));

  /**
   * Owners' names for the items of an answer. The ids behind them never leave the product. `actorUserId`
   * asks the platform, `reader` is whom the answer is for: `null` when no person reads it.
   */
  const named = async <T extends { ownerName: string | null }>(
    organisationId: string,
    actorUserId: string,
    reader: Caller | null,
    items: readonly T[],
    owners: readonly ItemOwner[],
  ): Promise<T[]> => {
    if (items.length === 0) return [];
    const names = await loadNames(sources, {
      organisationId,
      actorUserId,
      language: "en",
      reader,
      principals: owners.map(({ ownerUserId, managedBy }) => (ownerUserId === null ? managedBy : P.user(ownerUserId))),
    });
    return items.map((item, at) => ({ ...item, ownerName: names.ownerOf(owners[at] as ItemOwner) }));
  };

  const check = forService(async ({ organisationId, callingProduct }, body) => {
    const actorUserId = isRecord(body) ? body.actorUserId : undefined;
    if (!isId(actorUserId)) return problem(400, "VALIDATION");
    const actor = await service.callerOf(organisationId, actorUserId);
    if (actor === null) return notFound();
    const answer = await transaction((tx) => checkConsents(tx, registry, { organisationId, callingProduct, actor, body }));
    if (!answer.ok) return problem(answer.status, answer.code);
    return good({ items: await named(organisationId, actorUserId, actor, answer.answer.items, answer.owners) });
  });

  const register: Route["run"] = async ({ request }) => {
    const token = bearerOf(request);
    const from = token === null ? null : await service.personToken(token);
    if (from === null) return unproven();
    const { caller, callingProduct } = from;
    const stopped = await limited(limiter, `service|${callingProduct}|${caller.organisationId}`, SERVICE_PER_MINUTE);
    if (stopped !== null) return stopped;
    const sent = await read(request);
    if (!sent.ok) return sent.response;
    const answer = await transaction((tx) => registerConsents(tx, registry, { caller, callingProduct, body: sent.body, now: now() }));
    if (!answer.ok) return problem(answer.status, answer.code, answer.details);
    onChanged();
    return good(answer.answer);
  };

  const end = forService(async ({ organisationId, callingProduct }, body) => {
    const answer = await transaction((tx) => endConsentsFor(tx, registry, { organisationId, callingProduct, body, now: now() }));
    if (!answer.ok) return problem(answer.status, answer.code);
    if (answer.answer.ended > 0) onChanged();
    return good(answer.answer);
  });

  const used = forService(async ({ organisationId, callingProduct }, body) => {
    const answer = await transaction((tx) => usedByConsents(tx, registry, { organisationId, callingProduct, body }));
    if (!answer.ok) return problem(answer.status, answer.code);
    // No person asks here, and the platform wants one: the owner of the first thing speaks for himself.
    const asker = answer.owners.find((owner) => owner.ownerUserId !== null)?.ownerUserId;
    if (asker == null) return good(answer.answer);
    return good({ items: await named(organisationId, asker, null, answer.answer.items, answer.owners) });
  });

  const summary = forProduct(async ({ organisationId }, body) => {
    const fits =
      hasOnly(body, ["userId", "usedBy", "soleUserId"]) &&
      isId(body.userId) &&
      (body.soleUserId === undefined || isId(body.soleUserId)) &&
      Array.isArray(body.usedBy) &&
      body.usedBy.length <= SUMMARY_MAX &&
      body.usedBy.every((name) => isText(name));
    if (!fits) return problem(400, "VALIDATION");
    const question = body as unknown as ThingsSummaryBody;
    const reader = await service.callerOf(organisationId, question.userId);
    return good(await summarizeThings(sources, { organisationId, reader, body: question, language: "en" }));
  });

  /**
   * 24m.8: the titles behind the history the Beyondles Suite shows an administrator. He is no owner
   * here: he reads what he has a level on himself, as on the page of the thing. A ref that is
   * missing in the answer says nothing about why, so nothing else is said either.
   */
  const titles: Route["run"] = async ({ request }) => {
    const token = bearerOf(request);
    const from = token === null ? null : await service.personToken(token);
    if (from === null) return unproven();
    const { caller, callingProduct } = from;
    if (callingProduct !== "suite") return problem(403, "CALLER_NOT_ALLOWED");
    const { organisationId, context } = caller;
    const isPerson = caller.callerKind === "human" && caller.personUserId !== null && caller.keyId === null;
    const isAdmin =
      caller.principals.includes(P.orgAdmins(organisationId)) || context?.orgRole === "owner" || context?.orgRole === "admin";
    if (!isPerson || !isAdmin) return problem(403, "FORBIDDEN");
    const stopped = await limited(limiter, `service|${callingProduct}|${organisationId}`, SERVICE_PER_MINUTE);
    if (stopped !== null) return stopped;
    const sent = await read(request);
    if (!sent.ok) return sent.response;
    const { body } = sent;
    if (!hasOnly(body, ["refs"]) || !Array.isArray(body.refs)) return problem(400, "VALIDATION");
    if (body.refs.length > TITLES_MAX) return problem(413, "PAYLOAD_TOO_LARGE");
    if (!body.refs.every(plainRef)) return problem(400, "VALIDATION");
    const refs = new Map(body.refs.map(({ type, id }) => [`${type}/${id}`, { type, id }]));
    const known = [...refs.values()].filter(({ type }) => Object.prototype.hasOwnProperty.call(registry.types, type));
    const items: Array<{ type: string; id: string; title: string }> = [];
    if (known.length === 0) return good({ items });
    await transaction(async (tx) => {
      for (const { type, id } of known) {
        const found = await loadThing(tx, registry, { type, id, organisationId }, {
          title: ({ thing, parent }) => levelOf(thing, organisationId, caller, parent) !== null,
        });
        if (found === null || found.title === null || found.title === "") continue;
        items.push({ type, id, title: found.title });
      }
    });
    return good({ items });
  };

  const references = forProduct(async ({ organisationId, callingProduct }, body) => {
    const fits = hasOnly(body, ["userId", "ref", "target"]) && isId(body.userId) && plainRef(body.ref) && plainRef(body.target);
    if (!fits) return problem(400, "VALIDATION");
    const { userId, ref, target } = body as unknown as { userId: string; ref: Ref; target: Ref };
    return good({
      refers: await holdsReference(sources, service, {
        ref: { type: ref.type, id: ref.id, organisationId },
        // Only for its own things: the product is the caller, whatever the body says.
        target: { product: callingProduct, type: target.type, id: target.id },
        reader: () => service.callerOf(organisationId, userId),
      }),
    });
  });

  /** Both proofs of "Hand over my things": the platform's key and the person's own token. */
  const twice = async (request: Request): Promise<{ person: Caller; body: Record<string, unknown> } | Response> => {
    if (!(await withKey(request, service.reassignKey))) return unproven();
    const token = request.headers.get("x-user-token");
    const person = token === null || token === "" ? null : await service.userToken(token);
    if (person === null || person.personUserId === null) return unproven();
    if (person.callerKind !== "human" || person.keyId !== null) return problem(403, "HUMAN_ONLY");
    const sent = await read(request);
    if (!sent.ok) return sent.response;
    if (!isRecord(sent.body)) return problem(400, "VALIDATION");
    // The ids of the body are a cross-check. What counts stands in the token.
    const { organisationId, userId } = sent.body;
    // One spelling from here on: the rows hold the small one, and in a text column capitals find nothing.
    const proven = { ...person, organisationId: person.organisationId.toLowerCase(), personUserId: person.personUserId.toLowerCase() };
    if (organisationId !== proven.organisationId || userId !== proven.personUserId) return problem(403, "CALLER_NOT_ALLOWED");
    return { person: proven, body: sent.body };
  };

  const ownedShared: Route["run"] = async ({ request }) => {
    const proven = await twice(request);
    if (proven instanceof Response) return proven;
    if (!hasOnly(proven.body, ["organisationId", "userId"])) return problem(400, "VALIDATION");
    const { organisationId, personUserId } = proven.person;
    const { items } = await ownedSharedThings({
      transaction, registry, organisationId, log,
      userId: personUserId as string,
      products: sources.products ?? null,
      platform: sources.platform,
      ...(sources.membersOf === undefined ? {} : { membersOf: sources.membersOf }),
    });
    // platform-api takes a text only. A type without titles sends an empty one.
    return good({ items: items.map((item) => ({ ...item, title: item.title ?? "" })) });
  };

  const handover: Route["run"] = async ({ request }) => {
    const proven = await twice(request);
    if (proven instanceof Response) return proven;
    const { body } = proven;
    const itemRef = (value: unknown): value is Ref =>
      hasOnly(value, ["product", "type", "id"]) &&
      (value.product === undefined || value.product === registry.productKey) &&
      isText(value.type, 40) &&
      isId(value.id);
    const fits =
      hasOnly(body, ["organisationId", "userId", "successorUserId", "items"]) &&
      isId(body.successorUserId) &&
      Array.isArray(body.items) &&
      body.items.length > 0 &&
      body.items.length <= HANDOVER_ITEMS_MAX &&
      body.items.every((item) => hasOnly(item, ["ref", "version"]) && itemRef(item.ref) && isVersion(item.version));
    if (!fits) return problem(400, "VALIDATION");
    const { organisationId, personUserId } = proven.person;
    const stopped = await limited(limiter, `handover|${organisationId}|${personUserId}`, 10, HOUR);
    if (stopped !== null) return stopped;

    // The one place where the word of the platform stands for a present human (18.1). It reaches
    // `transferTo` and nothing else.
    const caller: Caller = { ...proven.person, humanPresent: true };
    const successor = P.user(body.successorUserId as string);
    const question = { organisationId, actorUserId: personUserId as string, principals: [successor] };
    const checked = await sources.platform.checkPrincipals(question);
    const answer = checked.get(successor);
    if (answer === undefined || (!answer.ok && answer.code === "UNAVAILABLE")) throw new AccessUnavailableError();
    const once: AccessViewSources = {
      ...sources,
      platform: { ...sources.platform, checkPrincipals: async () => checked },
    };
    const items: HandoverAnswer["items"] = [];
    for (const { ref, version } of body.items as Array<{ ref: Ref; version: number }>) {
      const written = Object.prototype.hasOwnProperty.call(registry.types, ref.type)
        ? await applyChange(once, {
            caller,
            ref: { type: ref.type, id: ref.id, organisationId },
            patch: { expectedVersion: version, transferTo: successor },
          })
        : { ok: false as const, code: "NOT_FOUND" };
      const result = written.ok ? "done" : written.code === "VERSION_CONFLICT" ? "changed" : "refused";
      items.push({ ref: { product: registry.productKey, type: ref.type, id: ref.id }, result });
    }
    if (items.some((item) => item.result === "done")) onChanged();
    return good({ items } satisfies HandoverAnswer);
  };

  const health: Route["run"] = async ({ request }) => {
    if (!(await withKey(request, service.readKey))) return unproven();
    const { outboxDue, oldestDueSeconds } = await transaction((tx) => accessOutboxHealth(tx, now()));
    const { lastOutboxRunAt, keysDrift, lastReconcileAt } = await service.health();
    return good({
      outboxDue,
      oldestDueSeconds,
      lastOutboxRunAt: lastOutboxRunAt?.toISOString() ?? null,
      keysDrift,
      lastReconcileAt: lastReconcileAt?.toISOString() ?? null,
    } satisfies AccessHealth);
  };

  /** The steps of a case. `perHour` = 18.6; the inventory is repeated by the platform and has none. */
  const caseStep =
    (
      members: readonly string[],
      perHour: number | null,
      work: (body: Record<string, unknown>) => Promise<{ ok: true; answer: unknown } | { ok: false; status: number; code: string }>,
    ): Route["run"] =>
    async ({ request }) => {
      if (!(await withKey(request, service.reassignKey))) return unproven();
      const sent = await read(request);
      if (!sent.ok) return sent.response;
      const { body } = sent;
      const fits = hasOnly(body, members) && isId(body.caseId) && isId(body.organisationId) && isId(body.userId);
      if (!fits) return problem(400, "VALIDATION");
      const stopped = perHour === null ? null : await limited(limiter, `offboarding|${String(body.organisationId)}`, perHour, HOUR);
      if (stopped !== null) return stopped;
      const answer = await work(body);
      if (!answer.ok) return problem(answer.status, answer.code);
      onChanged();
      return good(answer.answer);
    };
  const CASE = ["caseId", "organisationId", "userId"];

  const own = service.leaving === undefined ? {} : { leaving: service.leaving };
  const inventory = caseStep([...CASE, "adminUserId", "ordinaryMember"], null, async (sent) => {
    if (!isId(sent.adminUserId) || typeof sent.ordinaryMember !== "boolean") return { ok: false, status: 400, code: "VALIDATION" };
    const body = sent as unknown as OffboardingInventoryBody;
    // An admin without this product sees no titles. The list is his all the same.
    const admin = await service.callerOf(body.organisationId, body.adminUserId);
    const hadAccess = await service.personHadAccess?.(body.organisationId, body.userId);
    return offboardingInventory({
      transaction, registry, body, admin, now, log,
      products: sources.products ?? null,
      platform: sources.platform,
      ...(sources.membersOf === undefined ? {} : { membersOf: sources.membersOf }),
      ...(hadAccess === undefined ? {} : { personHadAccess: hadAccess }),
      ...own,
    });
  });
  const execute = caseStep([...CASE, "successorUserId", "selfSelected"], 10, async (sent) => {
    const fits =
      (sent.successorUserId === null || isId(sent.successorUserId)) &&
      (sent.selfSelected === undefined || typeof sent.selfSelected === "boolean");
    if (!fits) return { ok: false, status: 400, code: "VALIDATION" };
    return offboardingExecute({ transaction, registry, body: sent as unknown as OffboardingExecuteBody, now, log, ...own });
  });
  const reinstate = caseStep(CASE, 10, (sent) =>
    offboardingReinstate({ transaction, registry, body: sent as unknown as OffboardingReinstateBody, now, log, ...own }),
  );

  const post = (pattern: string, run: Route["run"]): Route => ({ method: "POST", pattern, run });
  return {
    service: [
      post("consents/check", check),
      post("consents/register", register),
      post("consents/end", end),
      post("consents/used", used),
      post("things/summary", summary),
      post("things/titles", titles),
      post("references/check", references),
      post("owned-shared", ownedShared),
      post("handover", handover),
      { method: "GET", pattern: "health", run: health },
    ],
    offboarding: [post("inventory", inventory), post("execute", execute), post("reinstate", reinstate)],
  };
}

/** 13.5: sees the person the referencing thing, and does it really refer? Every doubt is a no. */
export async function holdsReference(
  sources: Pick<AccessViewSources, "registry" | "transaction" | "log">,
  service: Pick<AccessServiceConfig, "refers"> | undefined,
  question: { ref: ThingRef; target: Ref; reader(): Promise<Caller | null> },
): Promise<boolean> {
  const { registry } = sources;
  const { ref, target } = question;
  if (service?.refers === undefined || !Object.prototype.hasOwnProperty.call(registry.types, ref.type)) return false;
  try {
    const reader = await question.reader();
    if (reader === null) return false;
    return await sources.transaction(async (tx) => {
      const loaded = await loadThing(tx, registry, ref);
      if (loaded === null || levelOf(loaded.thing, ref.organisationId, reader, loaded.parent) === null) return false;
      return (await service.refers?.(tx, { ref, target })) === true;
    });
  } catch (error) {
    rethrowSignal(error);
    sources.log({
      level: "warn",
      code: "ACCESS_REFERENCE_UNKNOWN",
      message: "A reference could not be checked. It counts as none.",
      detail: { type: ref.type, id: ref.id },
    });
    return false;
  }
}

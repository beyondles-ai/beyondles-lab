/**
 * platform-client, the access routes every product exposes (SPEC-access-core 13, 14, 15.1). They
 * take a web `Request` and answer a `Response`, and know no framework (24m.5): `next/access-routes`
 * exports them for Next 14 and 15, `express/access-routes` mounts them on a router of Express. In
 * Next they are handlers for `app/api/access/[...path]/route.ts`:
 *
 *   const routes = createAccessRoutes({ registry, caller, transaction, platform, linkSecret, … });
 *   export const { GET, POST, PUT, DELETE } = routes.all;
 *
 * and, for other services, `routes.service` in `app/api/platform/access/[...path]/route.ts` and
 * `routes.offboarding` in `app/api/platform/offboarding/[...path]/route.ts`.
 *
 * This file is HTTP only: who asks, may this request write, how often, which status. What the
 * answers say is in `core/access-list/view.ts`.
 *
 * Three rules hold for every route here:
 * - A write needs a person at the screen of THIS site. A token or a key next to the cookie, or
 *   another origin, ends the request before anything is read: no session, no body, no row.
 * - Whoever has no level gets one and the same 404, whatever the reason.
 * - Taking access away never waits for another service.
 */
import { createHmac, hkdfSync } from "node:crypto";

import {
  AccessUnavailableError,
  AccessUsageError,
  COMPANY_WORDS,
  accessBody,
  accessLinks,
  allowedLevel,
  applyMove,
  confirmedChange,
  applyChange,
  can,
  consentDecidedBy,
  decideConsent,
  decidersOf,
  emergencyCaller,
  endConsent,
  eraseThing,
  isUuid,
  levelOf,
  levelsOffered,
  loadDialogFacts,
  loadLockedFacts,
  keptAmong,
  loadThing,
  lockedDetails,
  mayShareWithCompany,
  ownerLabels,
  P,
  parseAccessPatch,
  parsePrincipal,
  parseVia,
  prepareChange,
  previewBody,
  recordAccessEvent,
  refreshWaiting,
  seesTeam,
  trashPage,
  writeAccess,
  type AccessLanguage,
  type AccessViewSources,
  type Caller,
  type DialogReader,
  type LockedFacts,
  type PendingConsent,
  type PersonResult,
  type PreparedChange,
  type PlatformRefusal,
  type PreviewWarning,
  type PrincipalKind,
  type ReachedVia,
  type StoredLevel,
  type ThingRef,
  type TrashAnswer,
  type TrashCursor,
  type WriteAccessResult,
} from "../access-list/index";
import {
  MINUTE,
  good,
  handlersOf,
  hasOnly,
  holdsReference,
  isRecord,
  isText,
  limited,
  memoryRateLimiter,
  notFound,
  problem,
  readBody,
  serviceRoutes,
  type AccessRateLimiter,
  type AccessServiceConfig,
  type Method,
  type Route,
  type RouteCall,
  type RouteHandlers,
} from "./access-service-routes";
import { rethrowSignal } from "./signals";

export type { AccessRateLimiter, AccessServiceConfig, RouteHandlers } from "./access-service-routes";

/** One hit of the search field, as the product or the platform found it. */
export interface PeopleHit {
  /** `user:`, `team:` or `cap:`. */
  principal: string;
  label: string;
  /** Persons: may he open this product? */
  hasProduct?: boolean;
}

/** A group of the product as the search offers it. */
export interface GroupHit {
  /** `group:<product>:<name>:<organisation>[:<id>]` */
  principal: string;
  label: string;
}

/** The members of the contract first (13), then what it leaves open. */
export interface AccessRoutesConfig extends Omit<AccessViewSources, "log"> {
  /** Session or machine door, with its gates. `null` = nobody is signed in. */
  caller(request: Request): Promise<Caller | null>;
  /** 13.5. At least 32 characters; anything shorter makes no proof and accepts none. */
  linkSecret: string;
  /** Starts the deliverer: `() => loop.kick()`. */
  onChanged?(): void;

  /** The person's own Suite token, from the same cookie as the session. Without it: no requests, no search. */
  userToken?(request: Request): Promise<string | null>;
  /**
   * 13.3: `emergencyCaller(context, session)`, past the gate of the product. Default: the context
   * of `caller`, which an admin WITHOUT the product does not get through his gate.
   */
  emergency?(request: Request): Promise<Caller | null>;
  /**
   * 13.4: a source of its own INSTEAD of the platform's: persons, teams and the capabilities the
   * person sees in Beyondles HorAIzon, for `q`. No product needs one. Without it the platform is
   * asked for persons and teams, with `userToken`. The route adds the whole company, drops teams he
   * may not know, sorts and cuts.
   */
  people?(question: { caller: Caller; q: string; limit: number }): Promise<readonly PeopleHit[]>;
  /**
   * The groups of the product whose name fits `q`, only those this caller may know. Asked when the
   * search names a type whose `allowed` has `lab_group`, and never without a type. It gives names, no
   * right: saving asks `checkLabGroups`, so a product hands in both.
   */
  labGroups?(question: { caller: Caller; q: string; limit: number; type: string }): Promise<readonly GroupHit[]>;
  /** The language of kinds and places in the answers. Default: `Accept-Language`, else English. */
  language?(request: Request): AccessLanguage | Promise<AccessLanguage>;
  /** 13.7. Without it the groups `service` and `offboarding` answer 404. */
  service?: AccessServiceConfig;
  /** 18.6. Default: one per process, in memory. */
  limiter?: AccessRateLimiter;
  /** Where the browser's routes are mounted. Default `/api/access`. */
  basePath?: string;
  log?: AccessViewSources["log"];
}

export type AccessRouteGroup =
  | "access"
  | "preview"
  | "move"
  | "emergency"
  | "trash"
  | "trashItem"
  | "request"
  | "requestItem"
  | "consent"
  | "people"
  | "labels"
  | "service"
  | "offboarding";
/** `all`: every group a browser uses, for one catch-all file. */
export type AccessRoutes = Record<AccessRouteGroup | "all", RouteHandlers>;

/** First segments below the base that are no types. */
const RESERVED = ["trash", "consents", "people", "labels"];
const PEOPLE_MAX = 20;
const PEOPLE_TEXT_MAX = 100;
/** So many of the places are kept for groups that fit: 20 persons called "Hr" would hide the group "HR". */
const GROUPS_KEPT = 5;
const LABELS_MAX = 100;
const REASON_MAX = 500;
const RANK: Readonly<Record<string, number>> = { see: 1, use: 2, change: 3, owner: 4 };
const isLevel = (value: unknown): value is StoredLevel => value === "see" || value === "use" || value === "change";

/** Does the search offer this kind? Without a type: every kind it knows. */
type Offers = (kind: PrincipalKind) => boolean;
const personsOf = (people: ReadonlyArray<{ userId: string; name: string; hasProduct: boolean }>): PeopleHit[] =>
  people.map(({ userId, name, hasProduct }) => ({ principal: P.user(userId), label: name, hasProduct }));

/** The body or the refusal a step ended with. */
type Step<T> = T | Response;

/**
 * The secret behind "Copy link" (24.6): derived from the key the product has for the platform, so
 * there is no setting to forget. The label keeps it apart from every other use of the key, and
 * nobody can go back from it. A new key makes old links ordinary ones, it opens nothing.
 */
export function linkSecretFrom(platformServiceKey: string | undefined): string {
  const key = platformServiceKey?.trim() ?? "";
  if (key === "") return "";
  return Buffer.from(hkdfSync("sha256", key, "", LINK_SECRET_LABEL, 32)).toString("base64url");
}

export function createAccessRoutes(config: AccessRoutesConfig): AccessRoutes {
  const { registry, transaction, platform } = config;
  for (const name of RESERVED) {
    if (Object.prototype.hasOwnProperty.call(registry.types, name)) {
      throw new AccessUsageError("REGISTRY_INVALID", `A type cannot be called "${name}": it is a route.`);
    }
  }
  const log = config.log ?? toConsole;
  const sources: AccessViewSources = { ...config, log };
  const limiter = config.limiter ?? memoryRateLimiter();
  const links = accessLinks({
    secret: config.linkSecret,
    hmac: (secret, message) => createHmac("sha256", secret).update(message, "utf8").digest(),
  });
  const onChanged = (): void => config.onChanged?.();
  const now = (): Date => config.now?.() ?? new Date();

  /* ------------------------------------------------------------------------- who asks */

  const languageOf = async (request: Request): Promise<AccessLanguage> =>
    (await config.language?.(request)) ?? (/^\s*de\b/i.test(request.headers.get("accept-language") ?? "") ? "de" : "en");
  const tokenOf = async (request: Request): Promise<string | null> => (await config.userToken?.(request)) || null;
  const readerOf = async (request: Request, caller: Caller): Promise<DialogReader> => ({
    caller,
    language: await languageOf(request),
    userToken: caller.humanPresent ? await tokenOf(request) : null,
  });

  /** Somebody who reads. He has to be a person, because names are asked in his name. */
  const reading = async (request: Request): Promise<Step<Caller>> => {
    const caller = await config.caller(request);
    if (caller === null) return problem(401, "UNAUTHENTICATED");
    if (caller.personUserId === null) return problem(403, "HUMAN_ONLY");
    return carriesProof(request) ? { ...caller, humanPresent: false } : caller;
  };
  /** Somebody who sits at the screen, and the page is ours (8.1). */
  const present = async (request: Request, write: boolean): Promise<Step<Caller>> => {
    if (carriesProof(request) || (write && !sameOrigin(request))) return problem(403, "HUMAN_ONLY");
    const caller = await reading(request);
    if (caller instanceof Response) return caller;
    return caller.humanPresent && caller.callerKind === "human" ? caller : problem(403, "HUMAN_ONLY");
  };
  const limit = (kind: string, caller: Caller, perMinute: number): Promise<Response | null> =>
    limited(limiter, `${kind}|${caller.organisationId}|${caller.personUserId ?? ""}`, perMinute, MINUTE);
  /** A present human, within his number, with a readable body. */
  const writing = async (
    request: Request,
    kind: string,
    perMinute: number,
  ): Promise<Step<{ caller: Caller; body: unknown }>> => {
    const caller = await present(request, true);
    if (caller instanceof Response) return caller;
    const stopped = await limit(kind, caller, perMinute);
    if (stopped !== null) return stopped;
    const sent = await readBody(request);
    return sent.ok ? { caller, body: sent.body } : sent.response;
  };

  const refOf = (at: Record<string, string>, caller: Caller): ThingRef | null => {
    const { type = "", id = "" } = at;
    const known = Object.prototype.hasOwnProperty.call(registry.types, type) && isText(id, 128);
    return known ? { type, id, organisationId: caller.organisationId } : null;
  };

  /* ---------------------------------------------------------------------- the dialog */

  /** The body of 13.1, or `null` without a level. */
  const stateOf = async (request: Request, caller: Caller, ref: ThingRef, written: boolean): Promise<object | null> => {
    const load = () => transaction((tx) => loadDialogFacts(tx, sources, caller, ref));
    let facts = await load();
    if (facts === null) return null;
    if (!written && caller.humanPresent && (await refreshWaiting(sources, facts))) {
      onChanged();
      facts = await load();
      if (facts === null) return null;
    }
    const reader = await readerOf(request, caller);
    return accessBody(sources, facts, written ? { ...reader, written: true } : reader);
  };

  const get = async ({ request, at }: RouteCall): Promise<Response> => {
    const caller = await reading(request);
    if (caller instanceof Response) return caller;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    const body = await stateOf(request, caller, ref, false);
    if (body !== null) return good(body);
    const { searchParams } = new URL(request.url);
    const locked = await lockedThing(caller, ref, { via: searchParams.get("via"), al: searchParams.get("al") });
    if (locked instanceof Response) return locked;
    return problem(403, "ACCESS_REQUIRED", await lockedDetails(sources, locked.facts, await readerOf(request, caller)));
  };

  /** 13.5: the thing behind a proven way, or the answer that says nothing more than it has to. */
  const lockedThing = async (
    caller: Caller,
    ref: ThingRef,
    way: { via: string | null; al: string | null },
  ): Promise<Step<{ facts: LockedFacts; reachedVia: ReachedVia }>> => {
    // Nobody without this product has principals (3.4). For him there is nothing to ask for.
    if ((way.via === null && way.al === null) || !caller.humanPresent || caller.principals.length === 0) return notFound();
    if ((await limit("locked", caller, 30)) !== null) return notFound();
    const reachedVia = await proofOf(caller, ref, way);
    if (reachedVia === null) return notFound();
    const facts = await transaction((tx) => loadLockedFacts(tx, registry, ref));
    if (facts === null) return notFound();
    if (registry.types[ref.type]?.locked === "unavailable") return problem(403, "NOT_AVAILABLE");
    return { facts, reachedVia };
  };
  const proofOf = async (
    caller: Caller,
    ref: ThingRef,
    { via, al }: { via: string | null; al: string | null },
  ): Promise<ReachedVia | null> => {
    if (links.proves(ref, al)) return { kind: "link" };
    const from = parseVia(via, registry.productKey);
    if (from === null) return null;
    const { product, type, id } = from;
    const target = { product: registry.productKey, type: ref.type, id: ref.id };
    if (product === registry.productKey) {
      const holder = { type, id, organisationId: ref.organisationId };
      const refers = await holdsReference(sources, config.service, { ref: holder, target, reader: async () => caller });
      return refers ? { kind: "block", ...from } : null;
    }
    try {
      const body = { userId: caller.personUserId as string, ref: { type, id }, target: { type: ref.type, id: ref.id } };
      const answer = await config.products?.checkReference?.(product, ref.organisationId, body);
      return answer?.refers === true ? { kind: "block", ...from } : null;
    } catch (error) {
      rethrowSignal(error);
      // No answer is no proof.
      return null;
    }
  };

  /** What a refused write says, with names where the contract wants them (13.2). */
  const refusal = async (
    request: Request,
    caller: Caller,
    ref: ThingRef,
    refused: { status: number; code: string; details?: Record<string, unknown> },
  ): Promise<Response> => {
    const { status, code, details } = refused;
    if (status === 404) return notFound();
    if (code === "VERSION_CONFLICT") {
      const current = await stateOf(request, caller, ref, true);
      return current === null ? notFound() : problem(status, code, { current });
    }
    if (code === "CONFIRM_REQUIRED" && Array.isArray(details?.warnings)) {
      const reader = { caller, language: await languageOf(request) };
      const { warnings } = await previewBody(
        sources, ref, { warnings: details.warnings as PreviewWarning[], pending: [] }, reader,
      );
      return problem(status, code, { warnings });
    }
    if (code === "CONSENT_REQUIRED") {
      // Whose yes is missing, by name. For whom, the reader may not know: it came with the parent.
      const waitingFor = details?.waitingFor as PendingConsent["waitingFor"];
      const pending = [{ principal: P.user(caller.personUserId as string), level: "use" as const, waitingFor }];
      const shown = await previewBody(sources, ref, { warnings: [], pending }, { caller, language: await languageOf(request) });
      return problem(status, code, { waitingFor: shown.pending[0]?.waitingFor ?? [] });
    }
    return problem(status, code, details);
  };
  /**
   * The new state after a write that is committed. Whoever took away his own access is told what
   * every later question tells him: not found. The write stands.
   */
  const written = async (request: Request, caller: Caller, ref: ThingRef, result: WriteAccessResult): Promise<Response> => {
    if (!result.ok) return refusal(request, caller, ref, result);
    if (result.changed) onChanged();
    const body = await stateOf(request, caller, ref, true);
    return body === null ? notFound() : good(body);
  };

  const put = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "put", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    const parsed = parseAccessPatch(body);
    if (!parsed.ok) return problem(400, parsed.code, { reason: parsed.message });
    return written(request, caller, ref, await applyChange(sources, { caller, ref, patch: parsed.patch }));
  };

  const preview = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "preview", 120);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    const parsed = parseAccessPatch(body);
    if (!parsed.ok) return problem(400, parsed.code, { reason: parsed.message });
    const ready = await prepareChange(sources, { caller, ref, patch: parsed.patch });
    if (!ready.ok) return refusal(request, caller, ref, ready);
    const { warnings, pending } = ready.plan;
    return good(await previewBody(sources, ref, { warnings, pending }, { caller, language: await languageOf(request) }));
  };

  const move = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "bin", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null || registry.types[ref.type]?.parent === undefined) return notFound();
    const fits =
      hasOnly(body, ["toParentId", "expectedVersion", "confirm"]) &&
      (body.toParentId === null || isText(body.toParentId, 128)) &&
      isVersion(body.expectedVersion) &&
      isConfirm(body.confirm);
    if (!fits) return problem(400, "VALIDATION");
    const { toParentId, expectedVersion, confirm } = body as { toParentId: string | null; expectedVersion: number; confirm?: string[] };
    const result = await applyMove(sources, { caller, ref, toParentId, expectedVersion, ...(confirm === undefined ? {} : { confirm }) });
    return written(request, caller, ref, result);
  };

  /** 13.3. Says "done" to every admin, and nothing about the thing. */
  const emergency = async ({ request, at }: RouteCall): Promise<Response> => {
    if (carriesProof(request) || !sameOrigin(request)) return problem(403, "HUMAN_ONLY");
    const admin = await emergencyOf(request);
    if (admin instanceof Response) return admin;
    const stopped = await limit("emergency", admin, 10);
    if (stopped !== null) return stopped;
    const sent = await readBody(request);
    if (!sent.ok) return sent.response;
    if (!hasOnly(sent.body, ["organisationWide"]) || sent.body.organisationWide !== true) return problem(400, "VALIDATION");
    const done = good({ done: true });
    const ref = refOf(at, admin);
    if (ref === null) return done;
    // Moved to another parent between two looks: look again, in a transaction of its own, so that
    // locks are always taken from the parent down. Nobody moves a thing that often in a row. If it
    // happened, "done" would be untrue, and an emergency has to know.
    for (let tries = 0; tries < EMERGENCY_TRIES; tries += 1) {
      const result = await transaction((tx) => writeAccess(tx, registry, { ref, caller: admin, now: now(), op: "emergency-unshare" }));
      if (result.ok && result.changed) onChanged();
      // Anything but a conflict is no such thing, and gets the same answer.
      if (result.ok || result.status !== 409) return done;
    }
    return problem(503, "ACCESS_UNAVAILABLE");
  };
  const emergencyOf = async (request: Request): Promise<Step<Caller>> => {
    if (config.emergency !== undefined) {
      const admin = await config.emergency(request);
      if (admin === null) return problem(401, "UNAUTHENTICATED");
      return admin.emergency === true ? admin : problem(403, "FORBIDDEN");
    }
    const caller = await present(request, true);
    if (caller instanceof Response) return caller;
    if (caller.context === null) return problem(403, "FORBIDDEN");
    return emergencyCaller(caller.context, {
      userId: caller.personUserId as string,
      organisationId: caller.organisationId,
      email: caller.context.email,
      role: caller.context.orgRole,
    });
  };

  /* ------------------------------------------------------------------------- the trash */

  const trash = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "bin", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    const fits = hasOnly(body, ["expectedVersion"]) && (body.expectedVersion === undefined || isVersion(body.expectedVersion));
    if (!fits) return problem(400, "VALIDATION");
    const { expectedVersion } = body as { expectedVersion?: number };
    const { result, kept } = await transaction(async (tx) => {
      const written = await writeAccess(tx, registry, {
        ref, caller, now: now(), op: "trash", ...(expectedVersion === undefined ? {} : { expectedVersion }),
      });
      return { result: written, kept: written.ok && (await keptAmong(tx, registry, ref.type, [ref.id])).has(ref.id) };
    });
    if (!result.ok) return refusal(request, caller, ref, result);
    if (result.changed) onChanged();
    // The row keeps its date. What is never erased is promised no day (as in the list of the trash).
    const purgeAfter = kept ? null : (result.purgeAfter?.toISOString() ?? null);
    return good({ version: result.version, purgeAfter } satisfies TrashAnswer);
  };

  const trashList = async ({ request }: RouteCall): Promise<Response> => {
    const caller = await reading(request);
    if (caller instanceof Response) return caller;
    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type");
    if (type !== null && !Object.prototype.hasOwnProperty.call(registry.types, type)) return problem(400, "VALIDATION");
    const cursor = searchParams.get("cursor");
    const after = cursor === null ? null : readCursor(cursor);
    if (cursor !== null && after === null) return problem(400, "VALIDATION");
    const { page, next } = await trashPage(sources, { type, after }, { caller, language: await languageOf(request) });
    return good({ ...page, nextCursor: next === null ? null : writeCursor(next) });
  };

  const restore = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "bin", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    if (!hasOnly(body, [])) return problem(400, "VALIDATION");
    const result = await transaction((tx) => writeAccess(tx, registry, { ref, caller, now: now(), op: "restore" }));
    if (!result.ok) return refusal(request, caller, ref, result);
    if (result.changed) onChanged();
    // A product that names no name but an id gets neutral words on the screen.
    return good({ stopped: (result.stopped ?? []).map((name) => ({ label: isUuid(name) ? null : name })) });
  };

  const purge = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "bin", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    if (!hasOnly(body, ["confirm"]) || (body.confirm !== undefined && typeof body.confirm !== "boolean")) {
      return problem(400, "VALIDATION");
    }
    const confirm = body.confirm === true ? { confirm: true as const } : {};
    const result = await eraseThing({ transaction, registry, ref, caller, now: now(), log, ...confirm });
    if (!result.ok) {
      // Nothing is erased yet, but the check may have written a line in the protocol (24y.5).
      if (result.code === "ERASE_LATER") onChanged();
      return refusal(request, caller, ref, result);
    }
    onChanged();
    return good({ done: true });
  };

  /* -------------------------------------------------------------------------- requests */

  const asPlatform = (refused: PlatformRefusal): Response => problem(refused.status, refused.code, refused.details);
  /** The person's token for the platform. Without one the product cannot ask in his name. */
  const personal = async (request: Request): Promise<Step<string>> => (await tokenOf(request)) ?? problem(401, "UNAUTHENTICATED");

  const ask = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "request", 10);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    if (ref === null) return notFound();
    const optional = (value: unknown, max: number): boolean => value === undefined || (typeof value === "string" && value.length <= max);
    const fits =
      hasOnly(body, ["level", "reason", "via", "al"]) && isLevel(body.level) && optional(body.via, 300) && optional(body.al, 300);
    if (!fits) return problem(400, "VALIDATION");
    if (!optional(body.reason, REASON_MAX)) return problem(400, "REASON_TOO_LONG");
    const { level, reason, via, al } = body as { level: StoredLevel; reason?: string; via?: string; al?: string };

    const found = await transaction(async (tx) => {
      const loaded = await loadThing(tx, registry, ref);
      const has = loaded === null ? null : levelOf(loaded.thing, ref.organisationId, caller, loaded.parent);
      return has === null ? null : { has, facts: await loadLockedFacts(tx, registry, ref) };
    });
    let facts = found?.facts ?? null;
    let reachedVia: ReachedVia = { kind: "level" };
    if (found === null) {
      const locked = await lockedThing(caller, ref, { via: via ?? null, al: al ?? null });
      if (locked instanceof Response) return locked;
      ({ facts, reachedVia } = locked);
    }
    if (facts === null) return problem(409, "NO_OWNER");
    if (!levelsOffered(registry, ref.type).includes(level)) return problem(400, "LEVEL_NOT_OFFERED");
    if (found !== null && (RANK[found.has] ?? 0) >= (RANK[level] ?? 0)) return problem(409, "ALREADY_HAS_ACCESS");
    const token = await personal(request);
    if (token instanceof Response) return token;
    const person = caller.personUserId as string;
    const deciders = await decidersOf(sources, facts, person);
    if (deciders.length === 0) return problem(409, "NO_OWNER");
    const why = reason?.trim();
    const answer = await platform.createRequest(
      { ...ref, level, reachedVia, deciders, ...(why ? { reason: why } : {}) },
      token,
    );
    if (!answer.ok) return asPlatform(answer);
    const { requestId, expiresAt } = answer;
    try {
      const after = { requestId, level };
      await transaction((tx) => recordAccessEvent(tx, ref, { action: "access.requested", actorUserId: person, after, now: now() }));
      onChanged();
    } catch (error) {
      rethrowSignal(error);
      // The request stands on the platform. Asking a second time would only be refused.
      log({ level: "error", code: "ACCESS_REQUEST_NOT_RECORDED", message: "A request has no line in the protocol.", detail: { requestId } });
    }
    return good({ requestId, expiresAt }, 201);
  };

  /** Withdraw and remind: the platform knows whose request it is, from the token. */
  const ownRequest =
    (act: (organisationId: string, requestId: string, token: string) => Promise<{ ok: true } | PlatformRefusal>) =>
    async ({ request, at }: RouteCall): Promise<Response> => {
      const caller = await present(request, true);
      if (caller instanceof Response) return caller;
      const stopped = await limit("decision", caller, 60);
      if (stopped !== null) return stopped;
      if (refOf(at, caller) === null || !isUuid(at.requestId)) return notFound();
      const token = await personal(request);
      if (token instanceof Response) return token;
      const answer = await act(caller.organisationId, at.requestId, token);
      if (!answer.ok) return answer.status === 404 ? notFound() : asPlatform(answer);
      return good({ done: true });
    };

  /** Claim, write, close (16.6). A run that dies in between leaves the request open again. */
  const decide = async ({ request, at }: RouteCall): Promise<Response> => {
    const sent = await writing(request, "decision", 60);
    if (sent instanceof Response) return sent;
    const { caller, body } = sent;
    const ref = refOf(at, caller);
    const requestId = at.requestId;
    if (ref === null || !isUuid(requestId)) return notFound();
    const fits =
      hasOnly(body, ["approve", "level", "confirm", "slotChoices"]) &&
      typeof body.approve === "boolean" &&
      (body.level === undefined || isLevel(body.level)) &&
      (body.approve || (body.confirm === undefined && body.slotChoices === undefined));
    if (!fits) return problem(400, "VALIDATION");
    const { approve, level: chosen } = body as { approve: boolean; level?: StoredLevel };
    const answers = Object.fromEntries(["confirm", "slotChoices"].flatMap((name) => (body[name] === undefined ? [] : [[name, body[name]]])));
    // The same reading as of a patch: the answers to the warnings of 13.8 mean the same here.
    const patchFor = (userId: string, level: StoredLevel, expectedVersion: number) =>
      parseAccessPatch({ expectedVersion, set: [{ principal: P.user(userId), level }], ...answers });
    if (approve) {
      const parsed = patchFor(caller.personUserId as string, chosen ?? "see", 1);
      if (!parsed.ok) return problem(400, parsed.code, { reason: parsed.message });
    }
    const { organisationId } = ref;

    // Whoever may not change the list does not answer who gets in, with a no as little as with a yes.
    const [needed, needs] = registry.types[ref.type]?.listChangedBy === "owner" ? (["own", "owner"] as const) : (["change", "change"] as const);
    const look = () =>
      transaction(async (tx) => {
        const loaded = await loadThing(tx, registry, ref);
        const level = loaded === null ? null : levelOf(loaded.thing, organisationId, caller, loaded.parent);
        if (loaded === null || level === null) return null;
        return { version: loaded.thing.accessVersion, mayDecide: can(loaded.thing, organisationId, caller, needed, loaded.parent) };
      });
    let seen = await look();
    if (seen === null) return notFound();
    if (!seen.mayDecide) return problem(403, "FORBIDDEN", { needs });
    if (chosen !== undefined && !levelsOffered(registry, ref.type).includes(chosen)) return problem(400, "LEVEL_NOT_OFFERED");
    const token = await personal(request);
    if (token instanceof Response) return token;

    // Too much is refused before anybody's request is held for two minutes.
    const open = (await platform.openRequests(organisationId, ref)).find((one) => one.id === requestId);
    const tooHigh = (asked: StoredLevel): boolean => chosen !== undefined && (RANK[chosen] ?? 0) > (RANK[asked] ?? 0);
    if (open !== undefined && tooHigh(open.level)) return problem(400, "LEVEL_NOT_OFFERED");
    const wish = chosen ?? open?.level;
    let ready: PreparedChange | undefined;
    if (approve && open !== undefined && wish !== undefined) {
      const parsed = patchFor(open.userId, wish, seen.version);
      if (!parsed.ok) return problem(400, parsed.code);
      // Whatever stands against it, above all a question the person has to answer first, is found
      // before the claim. A refusal must not keep the other deciders waiting (16.6).
      const checked = await confirmedChange(sources, { caller, ref, patch: parsed.patch, raiseOnly: true });
      if (!checked.ok && checked.code !== "VERSION_CONFLICT") return refusal(request, caller, ref, checked);
      if (checked.ok) ready = checked;
    }
    // A yes always needs a level (16.6). Without a chosen one, a request that is not among the open
    // ones is asked with the lowest: the platform then says who was faster or how it ended. What is
    // written comes from the request in the answer. The claim names the thing of this path, so the platform does
    // not find a request of another thing: nobody holds it, or learns how it ended, from here (24z.22 i).
    const claim = await platform.claimRequest(
      { organisationId, requestId, type: ref.type, id: ref.id, approve, ...(approve ? { level: wish ?? "see" } : {}) },
      token,
    );
    if (!claim.ok) {
      if (claim.status === 404) return notFound();
      return claim.code === "ALREADY_DECIDED" ? decidedBefore(caller, claim.details) : asPlatform(claim);
    }
    const about = claim.request;
    // The second lock, for a platform that does not compare. The request names the thing and the person, never this address.
    if (about.type !== ref.type || about.objectId !== ref.id) return notFound();
    if (tooHigh(about.level)) return problem(400, "LEVEL_NOT_OFFERED");
    const level = chosen ?? about.level;

    if (approve) {
      let result: WriteAccessResult | null = null;
      for (let tries = 0; tries < 3 && seen !== null; tries += 1) {
        const parsed = patchFor(about.userId, level, seen.version);
        if (!parsed.ok) return problem(400, parsed.code);
        const same = tries === 0 && open?.userId === about.userId && wish === level;
        result = await applyChange(sources, { caller, ref, patch: parsed.patch, requestId }, same ? ready : undefined);
        if (result.ok || result.code !== "VERSION_CONFLICT") break;
        // Somebody else saved the list a moment ago. The answer to this request is still the same.
        seen = await look();
      }
      if (result === null) return notFound();
      if (!result.ok) return refusal(request, caller, ref, result);
    } else {
      const after = { requestId, level: about.level, approve: false };
      const actorUserId = caller.personUserId;
      await transaction((tx) => recordAccessEvent(tx, ref, { action: "access.request_decided", actorUserId, after, now: now() }));
    }
    onChanged();
    try {
      await platform.decideRequest({ organisationId, requestId, claimId: claim.claimId, approve, ...(approve ? { level } : {}) }, token);
    } catch (error) {
      rethrowSignal(error);
      // The event of the write closes it, too (16.6).
      log({ level: "warn", code: "ACCESS_REQUEST_NOT_CLOSED", message: "A decided request is closed by its event.", detail: { requestId } });
    }
    return good({ done: true });
  };
  const decidedBefore = async (caller: Caller, details: unknown): Promise<Response> => {
    // Beside the person the platform tells the `status`. Withdrawn or expired: nobody decided.
    const by = isRecord(details) ? details.decidedBy : null;
    return problem(409, "ALREADY_DECIDED", { decidedBy: isUuid(by) ? await nameOf(caller, by) : null });
  };
  /** A name that is missing never holds an answer back that is about something else. */
  const nameOf = async (caller: Caller, userId: string): Promise<string | null> => {
    try {
      return (await platform.memberNames(caller.organisationId, caller.personUserId as string, [userId])).get(userId) ?? null;
    } catch (error) {
      rethrowSignal(error);
      return null;
    }
  };

  /* -------------------------------------------------------------------------- consents */

  const isFingerprint = (value: unknown): boolean => value === undefined || (typeof value === "string" && value.length <= 200);
  const consent =
    (does: "decide" | "end") =>
    async ({ request, at }: RouteCall): Promise<Response> => {
      const sent = await writing(request, "decision", 60);
      if (sent instanceof Response) return sent;
      const { caller, body } = sent;
      const consentId = at.consentId ?? "";
      const fits = does === "end" ? hasOnly(body, []) : hasOnly(body, ["approve", "fingerprint"]) && typeof body.approve === "boolean" && isFingerprint(body.fingerprint);
      if (!fits) return problem(400, "VALIDATION");
      const answer = await transaction((tx) =>
        does === "end"
          ? endConsent(tx, registry, { caller, consentId, now: now() })
          : decideConsent(tx, registry, {
              caller,
              consentId,
              approve: (body as { approve: boolean }).approve,
              // `null` and not left out: a yes that does not say which question was read counts for none (24z.22 p).
              fingerprint: (body as { fingerprint?: string }).fingerprint ?? null,
              now: now(),
            }),
      );
      if (answer.ok) {
        if (answer.changed) onChanged();
        return good({ done: true });
      }
      if (answer.status === 404) return notFound();
      if (answer.code !== "ALREADY_DECIDED") return problem(answer.status, answer.code, "details" in answer ? answer.details : undefined);
      const reader = { caller, language: await languageOf(request) };
      try {
        return problem(409, "ALREADY_DECIDED", { decidedBy: await consentDecidedBy(sources, consentId, reader) });
      } catch (error) {
        rethrowSignal(error);
        return problem(409, "ALREADY_DECIDED", { decidedBy: null });
      }
    };

  /* ----------------------------------------------------------------- people and labels */

  /** Persons and teams from the platform, in the name of the person who searches (24f.1). */
  const fromPlatform = async (request: Request, caller: Caller, q: string, offers: Offers): Promise<Step<PeopleHit[]>> => {
    const token = await personal(request);
    if (token instanceof Response) return token;
    const found = offers("user") ? await platform.searchPeople(caller.organisationId, q, token) : { ok: true as const, people: [] };
    if (!found.ok) return asPlatform(found);
    if (!offers("team")) return personsOf(found.people);
    // An admin is not in every team he may share with. Everybody else brings his own along.
    const all = caller.principals.includes(P.orgAdmins(caller.organisationId));
    const teams = all ? await platform.teams(caller.organisationId, token) : (caller.context?.collections ?? []);
    const folded = (text: string): string => text.normalize("NFC").toLowerCase();
    return [
      ...personsOf(found.people),
      ...teams.filter(({ name }) => folded(name).includes(folded(q))).map(({ id, name }) => ({ principal: P.team(id), label: name })),
    ];
  };

  /** The groups of the product that fit. Sorted out here: what is no group of this product and this organisation. */
  const groupsOf = async (caller: Caller, q: string, type: string, language: AccessLanguage): Promise<PersonResult[]> => {
    if (config.labGroups === undefined || allowedLevel(registry, type, "lab_group") === null) return [];
    let hits: unknown;
    try {
      hits = await config.labGroups({ caller, q, limit: PEOPLE_MAX, type });
      if (!Array.isArray(hits)) throw new TypeError("labGroups answered no list.");
    } catch (error) {
      rethrowSignal(error);
      log({
        level: "error",
        code: "ACCESS_GROUPS_UNAVAILABLE",
        message: "The groups of the product could not be searched.",
        detail: { type, error: error instanceof Error ? error.name : "unknown" },
      });
      throw new AccessUnavailableError("The product did not name its groups.");
    }
    const groups = new Map<string, PersonResult>();
    let dropped = 0;
    for (const hit of hits as unknown[]) {
      const { principal, label } = isRecord(hit) ? hit : {};
      const parsed = parsePrincipal(principal);
      const own = parsed?.kind === "lab_group" && parsed.productKey === registry.productKey && parsed.organisationId === caller.organisationId;
      if (!own || typeof label !== "string" || label === "") dropped += 1;
      else if (!groups.has(parsed.principal)) {
        groups.set(parsed.principal, { principal: parsed.principal, kind: "lab_group", label, noProductAccess: false });
      }
    }
    if (dropped > 0) {
      log({
        level: "error",
        code: "ACCESS_GROUPS_DROPPED",
        message: "The search left out what is no group of this product and this organisation.",
        detail: { type, dropped },
      });
    }
    return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label, language));
  };

  const people = async ({ request }: RouteCall): Promise<Response> => {
    const caller = await present(request, false);
    if (caller instanceof Response) return caller;
    const stopped = await limit("people", caller, 60);
    if (stopped !== null) return stopped;
    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type");
    if (type !== null && !Object.prototype.hasOwnProperty.call(registry.types, type)) return problem(400, "VALIDATION");
    const offers: Offers = (kind) => type === null || allowedLevel(registry, type, kind) !== null;
    // By whole characters: half an emoji cannot be sent on.
    const q = [...(searchParams.get("q") ?? "").trim()].slice(0, PEOPLE_TEXT_MAX).join("");
    if (q === "" || caller.principals.length === 0) return good({ results: [] });
    const language = await languageOf(request);
    const fromSource = (): Promise<Step<readonly PeopleHit[]>> =>
      config.people === undefined ? fromPlatform(request, caller, q, offers) : config.people({ caller, q, limit: PEOPLE_MAX });
    // Whoever has nothing this type takes is not asked. The platform gives no capabilities.
    const gives: readonly PrincipalKind[] = config.people === undefined ? ["user", "team"] : ["user", "team", "cap"];
    const hits = gives.some(offers) ? await fromSource() : [];
    if (hits instanceof Response) return hits;
    const results: PersonResult[] = [];
    for (const hit of hits) {
      const parsed = parsePrincipal(hit.principal);
      if (parsed === null || !["user", "team", "cap"].includes(parsed.kind) || !offers(parsed.kind) || hit.label === "") continue;
      if (parsed.kind === "team" && !seesTeam(caller, parsed.id ?? "")) continue;
      results.push({
        principal: parsed.principal,
        kind: parsed.kind,
        // Somebody without a name is listed by his address. Only its first part is shown.
        label: hit.label.replace(/^([^\s@]+)@[^\s@]+$/, "$1"),
        noProductAccess: parsed.kind === "user" && hit.hasProduct === false,
      });
    }
    if (offers("org") && Object.values(COMPANY_WORDS).some((words) => words.toLowerCase().includes(q.toLowerCase()))) {
      results.push({
        principal: P.org(caller.organisationId),
        kind: "org",
        label: COMPANY_WORDS[language],
        noProductAccess: false,
        ...(mayShareWithCompany(caller) ? {} : { disabledReason: "ORG_SHARING_OFF" }),
      });
    }
    const order = ["user", "team", "org", "cap"];
    const known = new Set<string>();
    const sorted = results
      .filter(({ principal }) => !known.has(principal) && known.add(principal))
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.label.localeCompare(b.label, language));
    const groups = type === null ? [] : await groupsOf(caller, q, type, language);
    const first = sorted.slice(0, PEOPLE_MAX - Math.min(groups.length, GROUPS_KEPT));
    return good({ results: [...first, ...groups].slice(0, PEOPLE_MAX) });
  };

  const labels = async ({ request }: RouteCall): Promise<Response> => {
    const caller = await reading(request);
    if (caller instanceof Response) return caller;
    const stopped = await limit("labels", caller, 120);
    if (stopped !== null) return stopped;
    const sent = await readBody(request);
    if (!sent.ok) return sent.response;
    const { body } = sent;
    const fits =
      hasOnly(body, ["refs"]) &&
      Array.isArray(body.refs) &&
      body.refs.length <= LABELS_MAX &&
      body.refs.every((ref) => hasOnly(ref, ["type", "id"]) && isText(ref.type, 40) && isText(ref.id, 128));
    if (!fits) return problem(400, "VALIDATION");
    const refs = body.refs as Array<{ type: string; id: string }>;
    return good(await ownerLabels(sources, refs, { caller, language: await languageOf(request) }));
  };

  /* ------------------------------------------------------------------------- the table */

  const route = (method: Method, pattern: string, run: Route["run"]): Route => ({ method, pattern, run });
  const browser = {
    trash: [route("GET", "trash", trashList)],
    trashItem: [route("POST", "trash/:type/:id/restore", restore), route("POST", "trash/:type/:id/purge", purge)],
    consent: [route("POST", "consents/:consentId/decision", consent("decide")), route("DELETE", "consents/:consentId", consent("end"))],
    people: [route("GET", "people", people)],
    labels: [route("POST", "labels", labels)],
    access: [route("GET", ":type/:id", get), route("PUT", ":type/:id", put)],
    preview: [route("POST", ":type/:id/preview", preview)],
    move: [route("POST", ":type/:id/move", move)],
    emergency: [route("POST", ":type/:id/emergency-unshare", emergency)],
    request: [route("POST", ":type/:id/requests", ask)],
    requestItem: [
      route("DELETE", ":type/:id/requests/:requestId", ownRequest((...input) => platform.withdrawRequest(...input))),
      route("POST", ":type/:id/requests/:requestId/remind", ownRequest((...input) => platform.remindRequest(...input))),
      route("POST", ":type/:id/requests/:requestId/decision", decide),
    ],
  };
  // The contract names no group for "put into the trash": it belongs to the thing (14).
  browser.trashItem.push(route("POST", ":type/:id/trash", trash));

  const { service, offboarding } = serviceRoutes({ sources, service: config.service, limiter, onChanged });
  const at = (basePath: string, routes: readonly Route[]): RouteHandlers => handlersOf(routes, { basePath, log });
  const base = config.basePath ?? "/api/access";
  return {
    trash: at(base, browser.trash),
    trashItem: at(base, browser.trashItem),
    consent: at(base, browser.consent),
    people: at(base, browser.people),
    labels: at(base, browser.labels),
    access: at(base, browser.access),
    preview: at(base, browser.preview),
    move: at(base, browser.move),
    emergency: at(base, browser.emergency),
    request: at(base, browser.request),
    requestItem: at(base, browser.requestItem),
    all: at(base, Object.values(browser).flat()),
    service: at("/api/platform/access", service),
    offboarding: at("/api/platform/offboarding", offboarding),
  };
}

/* --------------------------------------------------------------------------- the request */

/** A token or a key next to the cookie: the request comes from a program (8.1). */
function carriesProof(request: Request): boolean {
  return ["authorization", "x-user-token", "x-api-key"].some((name) => request.headers.has(name));
}

/**
 * Does this write come from a page of this site? `Sec-Fetch-Site` decides, and for a browser
 * without it an `Origin` that is this site's. Behind the proxy the address of the request is the
 * inner one, so the outer one is built from the headers the proxy sets.
 */
function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const claimed = originOf(request.headers.get("origin") ?? "");
  if (claimed === null) return false;
  const first = (name: string): string => request.headers.get(name)?.split(",")[0]?.trim().toLowerCase() ?? "";
  const scheme = first("x-forwarded-proto") === "http" ? "http" : "https";
  const own = [request.url, ...["host", "x-forwarded-host"].map((name) => `${scheme}://${first(name)}`)];
  return own.some((address) => originOf(address) === claimed);
}
function originOf(address: string): string | null {
  try {
    const { origin } = new URL(address);
    return origin === "null" ? null : origin.toLowerCase();
  } catch (error) {
    rethrowSignal(error);
    return null;
  }
}

const LINK_SECRET_LABEL = "beyondles access link v1";
const EMERGENCY_TRIES = 100;
/** The names of warnings, as in a patch (10.2). */
const isConfirm = (value: unknown): value is string[] | undefined =>
  value === undefined || (Array.isArray(value) && value.length <= 100 && value.every((name) => isText(name)));
const isVersion = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The cursor holds what the page showed anyway: a time, a type and an id. */
const writeCursor = ({ at, type, id }: TrashCursor): string =>
  Buffer.from(JSON.stringify([at, type, id]), "utf8").toString("base64url");
function readCursor(text: string): TrashCursor | null {
  try {
    const value = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [at, type, id] = value as unknown[];
    return Number.isSafeInteger(at) && isText(type, 40) && isText(id, 128) ? { at: at as number, type, id } : null;
  } catch (error) {
    rethrowSignal(error);
    return null;
  }
}

const toConsole: AccessViewSources["log"] = ({ level, code, message, detail }) =>
  console[level](`[access] ${code}: ${message}`, detail ?? {});

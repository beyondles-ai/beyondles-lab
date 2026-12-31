import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import { hashApiKey, hashEquals } from "@/lib/api-keys";
import { ApiError, type ApiErrorCode } from "@/lib/api-errors";
import { readCredential } from "@/lib/credential";
import { AccessUnavailableError, coveredCapability, type Caller } from "@/lib/platform-client/core/access-list";
import { MACHINE_DENY_STATUS } from "@/lib/platform-client/core/types";
import { API_KEY_PREFIX, LAB_KEY } from "@/lib/lab";
import { organisationIdOf } from "@/lib/organisation-id";
import { ensureOrganisationById } from "@/lib/rbac";
import {
  companyKeyCaller,
  getApiKeyAccessContext,
  getTokenAccess,
  localFallbackAllowed,
  personCaller,
  type AccessContext,
  type MachineDenyReason,
} from "@/lib/platform/access";
import { labEnvironment } from "@/lib/platform/memory";
import {
  clientAddressOf,
  exchangeBeyondlesKey,
  looksLikeBeyondlesKey,
} from "@/lib/tool-door/key-exchange";
import {
  checkOnBehalfToken,
  oboDoorState,
  onBehalfRateSubject,
} from "@/lib/tool-door/obo-door";
import { checkLabReleased } from "@/lib/tool-door/release-gate";
import { checkRateLimit, type RateCredential, type RateDoor } from "@/lib/rate-limit";
import { discoveryChallenge, type BearerVerifier } from "@/lib/bearer-door";
import { BEARER_VERIFIERS } from "@/lib/bearer-verifiers";
import { ALL_SCOPES, BASE_SCOPES, missingScopesFor, scopesFromClaims, type GrantedScopes, type Scope } from "@/lib/scopes";
import type { AreaScopedFunction } from "@/lib/doors/scopes";
import { areaScope, isAreaId } from "@/lib/doors/areas";

/**
 * The door for machines (door contract: `src/lib/doors/door-contract.md`).
 * It accepts TWO credentials:
 *
 *  1. `x-api-key` — a key. Three kinds:
 *     - USER   — a key this Lab issued for a PERSON. Acts in her view of
 *                TODAY: the Lab asks the platform per request what she may
 *                see. Lost access = dead key (403), not "then only
 *                organisation-wide".
 *     - WORKER — a key this Lab issued for the ORGANISATION. It acts for no
 *                person: only organisation-wide rows, nothing private. The row
 *                knows who made it, and nobody here hears that: it gives no
 *                right, it only stops the key with that person (Dev #453).
 *     - BEYONDLES KEY (`bk_...`, created by a person in the Suite, Settings,
 *                Access) — exchanged at the platform for a key token
 *                (`src/lib/tool-door/key-exchange.ts`), which then takes the
 *                token path below: its owner's view, its `scp` are the scopes.
 *     A key whose creator left can be FROZEN (Dev #453): `401 key_frozen` until
 *     an admin decides or the person returns.
 *     Every key also passes the RELEASE GATE: it works only for organisations
 *     the Lab is released for in the Suite (src/lib/tool-door/release-gate.ts).
 *
 *  2. `Authorization: Bearer <on-behalf token>` — a token the platform
 *     signed for audience = this Lab. Two types:
 *     - classic: another Beyondles product (Beyondles HorAIzon, another Lab)
 *       calling on behalf of an organisation, a person or an agent. The view
 *       follows the agent: organisation agent = worker view, collection
 *       agent = its collection, private agent = its owner, no agent = the
 *       person (`sub`), neither = worker view. Scopes: the fallback rule
 *       (`onBehalfScopes`).
 *     - key token (`typ: beyondles-obo-key+jwt`): a Beyondles key the client
 *       had exchanged. A key in every respect: release gate, rate limit per
 *       key, exactly the scopes of its `scp`.
 *     - the four types of the access lists (Dev #453): a chat for a person
 *       (`via`), a run of a capability (`cap`), a thing that acts itself
 *       (`thing`), a company key (`orgkey`). Scopes: exactly `scp`.
 *     Every named person is checked at the platform (floor, membership,
 *     product access).
 *
 * After the credential: the RATE LIMIT (`src/lib/rate-limit.ts`, 429 with
 * `Retry-After`) per key or per calling product, and the SCOPES the
 * credential carries (`src/lib/scopes.ts`); each route asks for the scopes of
 * its function with `requireScope` (through `src/server/machine-door.ts`).
 *
 * Both together are refused (`400 ambiguous_credential`). People keep coming
 * through the Suite cookie (`src/lib/rbac.ts`). The middleware lets `/api/v1`
 * and `/api/mcp` through without a cookie; the security boundary is THIS
 * file, running in the Node process with database access.
 */

export interface OnBehalfCaller {
  /** `claims.cp` */
  callingProduct: string;
  /** `claims.sub` */
  userId: string | null;
  role: "owner" | "admin" | "member" | null;
  agent: { id: string; level: "private" | "collection" | "organisation"; owner?: string; col?: string } | null;
  /** `claims.jti` */
  tokenId: string;
  issuedAt: Date;
}

export interface ApiKeyContext {
  organisationId: string;
  /** For a classic token: `obo:<jti>`. For a Beyondles key in either form: `bk:<key id>`. */
  keyId: string;
  /** For a classic token: the calling product. For a Beyondles key: `Beyondles key`. */
  keyName: string;
  /** For a token: the person whose view applies, or `null`. */
  createdByUserId: string | null;
  /**
   * For a token: `user` with a person, `worker` without one. For a token the
   * kind never chooses the view, and a route reserved for WORKER KEYS must
   * also require `via === "api-key"`.
   */
  kind: "user" | "worker";
  access: AccessContext;
  /** Who asks, for the access lists (Dev #453). */
  caller: Caller;
  /** `bearer`: a token of a registered verifier (`src/lib/bearer-verifiers.ts`), acting as a USER key of its person. */
  via: "api-key" | "on-behalf" | "bearer";
  onBehalf: OnBehalfCaller | null;
  /** Set only for `via === "bearer"`: which verifier accepted which token. */
  bearer?: { verifier: string; tokenId: string; clientId: string | null } | null;
  /** Key: the stored scopes (`*` = legacy full access). Token: `scopesFromClaims`. */
  scopes: GrantedScopes;
  /** The Beyondles key behind the request (sent as `x-api-key` or as a key token), else `null`. */
  beyondlesKeyId: string | null;
}

/**
 * What a Lab's describe rule may read about the caller (src/lib/describe-extra.ts).
 * `via: "api-key"` with a `beyondlesKeyId` is a Beyondles key sent as it is, which
 * this door exchanged: a Lab whose own door exchanges none answers "no" for it.
 */
export type DescribeCaller = Readonly<
  Pick<
    ApiKeyContext,
    "via" | "kind" | "createdByUserId" | "access" | "scopes" | "beyondlesKeyId"
  >
>;

/**
 * 403 `insufficient_scope` unless the credential covers the function's scopes:
 * every scope in `fn.scopes`, where the area scope `<area>:read` / `:write`
 * stands in for the base scope `read` / `write` of a function in that area
 * (card #495, `missingScopesFor`). Pass the manifest entry itself.
 */
/**
 * Dev #496: the `sub` of the tool-door call log (contract 2.4) is the token's
 * own `sub` for an on-behalf token: a private agent's owner is never logged
 * as if they had signed the call, and without a token `sub` the log says `-`.
 * A key (own or Beyondles key) logs the person it belongs to, as before.
 */
export function callLogSub(key: Pick<ApiKeyContext, "onBehalf" | "createdByUserId">): string | null {
  return key.onBehalf ? key.onBehalf.userId : key.createdByUserId;
}

/**
 * Dev #496: the MCP kill switch. `MCP_ENABLED=false` (any case) closes the
 * MCP door and its describe route with `503 mcp_disabled`; unset or any
 * other value keeps it open. It only narrows: REST and screens stay as they are.
 */
export function mcpEnabled(): boolean {
  return process.env.MCP_ENABLED?.trim().toLowerCase() !== "false";
}

export const MCP_DISABLED_MESSAGE = "The MCP door of this Lab is switched off.";

export function requireScope(key: Pick<ApiKeyContext, "scopes">, fn: AreaScopedFunction<Scope>): void {
  const missing = missingScopesFor(key.scopes, fn);
  if (missing.length > 0) {
    // Name the area scope that would also do, so a Beyondles key holder knows
    // what to tick in the Suite. Only for a base verb in a valid area, exactly
    // the substitution `missingScopesFor` applies; extras are named alone.
    const area = isAreaId(fn.area) ? fn.area : null;
    const named = missing.map((scope) =>
      area !== null && (scope === "read" || scope === "write") && BASE_SCOPES.includes(scope)
        ? `${scope} (or ${areaScope(area, scope)})`
        : scope,
    );
    throw new ApiError(
      403,
      "insufficient_scope",
      area === null
        ? `This credential lacks the scope(s) ${named.join(", ")}. A product admin creates a key with them in the Lab's settings.`
        : `This credential lacks the scope(s) ${named.join(", ")}. A product admin creates a Lab key with them in the Lab's settings; a Beyondles key gets them in the Beyondles Suite.`,
    );
  }
}

function doorOf(request: Request): RateDoor {
  try {
    return new URL(request.url).pathname.startsWith("/api/mcp") ? "mcp" : "v1";
  } catch {
    return "v1";
  }
}

function enforceRateLimit(request: Request, credential: RateCredential, subject: string): void {
  const decision = checkRateLimit({ door: doorOf(request), credential, subject });
  if (!decision.allowed) {
    throw new ApiError(429, "rate_limited", "Too many requests for this credential. Wait and try again.", undefined, {
      "Retry-After": String(decision.retryAfterSeconds),
    });
  }
}

const LAST_USED_GRANULARITY_MS = 60_000;

/** The status of each refusal is the access contract's (policy P3); the texts are this Lab's. */
const DENIALS: Record<MachineDenyReason, string> = {
  KEY_OWNER_NO_ACCESS:
    "The person who created this key has no access to this Lab. The key never sees more than they do.",
  KEY_REVOKED:
    "This key was issued before its creator's access was revoked and is no longer valid. Create a new one.",
  PERSON_GONE:
    "The person who created this key is no longer a member of the organisation. Create a new key.",
  KEY_CHECK_UNAVAILABLE:
    "The access of this key could not be checked right now. Unchecked is not served — try again later.",
};

/**
 * No reason and no person: whoever holds a key learns nothing about who left.
 * Exported so that a door of a Lab's own says the same.
 */
export const KEY_FROZEN =
  "This key is frozen. A product admin of your organisation can create a new one in the Lab's settings.";

/**
 * Reads the `environment` a Lab may keep on its keys; the template keeps none. A
 * key of staging is no key of production, and the other way round. A deployment
 * that cannot name its own environment refuses nobody by it.
 */
function keyOfOtherEnvironment(row: object): boolean {
  const named = (row as { environment?: unknown }).environment;
  if (typeof named !== "string") return false;
  const here = labEnvironment();
  return here !== "unknown" && named !== here;
}

/** The Lab's own groups could not be read: "we could not ask" is a 503, never a caller without groups. */
async function orUnavailable<T>(build: () => Promise<T>, code: ApiErrorCode, message: string): Promise<T> {
  try {
    return await build();
  } catch (error) {
    if (error instanceof AccessUnavailableError) throw new ApiError(503, code, message);
    throw error;
  }
}

const INVALID_TOKEN_CHALLENGE = { "WWW-Authenticate": 'Bearer error="invalid_token"' } as const;
const REFUSED_TOKEN_MESSAGE = "The on-behalf token is not valid for this service.";

/**
 * The discovery challenge of the registered OAuth door that serves this door
 * (src/lib/bearer-verifiers.ts), for a request without any credential; else
 * no header. Never decides anything: the answer stays 401.
 */
function noTokenChallenge(request: Request): Record<string, string> {
  const value = discoveryChallenge(BEARER_VERIFIERS, doorOf(request));
  return value ? { "WWW-Authenticate": value } : {};
}

/**
 * The challenge of a 401 for a token of a registered verifier: the refusal
 * challenge of the registered OAuth door that serves this door (with
 * `resource_metadata`, so an agent finds where to sign in again), else the
 * plain invalid_token challenge. A Lab without an OAuth door answers as before.
 */
function refusedTokenChallenge(request: Request, verifier: BearerVerifier): Record<string, string> {
  const door = doorOf(request);
  if (verifier.doors.includes(door) && verifier.refusedTokenChallenge) {
    const own = verifier.refusedTokenChallenge();
    if (/(^|[\s,])resource_metadata=/.test(own)) return { "WWW-Authenticate": own };
  }
  const discovery = discoveryChallenge(BEARER_VERIFIERS, door);
  if (discovery) return { "WWW-Authenticate": `${discovery}, error="invalid_token"` };
  return { ...INVALID_TOKEN_CHALLENGE };
}

/**
 * Reads the credential, checks it and returns organisation plus view.
 * Key path: 401 for missing, unknown, revoked or of another environment (they
 * answer the same, so a guessed key learns nothing). 403/503 only after that.
 */
export async function requireApiKey(request: Request): Promise<ApiKeyContext> {
  // The one reader of the credential (src/lib/credential.ts, check 35a).
  const credential = readCredential(request);
  if (credential.kind === "on-behalf") return requireOnBehalf(request, credential.token, "bearer");
  if (credential.kind === "registered-bearer") {
    return requireRegisteredBearer(request, credential.token, credential.verifier);
  }
  if (credential.kind === "none") {
    throw new ApiError(401, "unauthorized", "Header x-api-key is missing.", undefined, noTokenChallenge(request));
  }
  const plaintext = credential.value;

  // A Beyondles key: exchanged at the platform, then the token path. The
  // shapes do not overlap (a Lab key starts with `<labkey>_`, a Beyondles key
  // with `bk_` and has another length); the prefix check keeps it so after a
  // rename.
  if (looksLikeBeyondlesKey(plaintext) && !plaintext.startsWith(API_KEY_PREFIX)) {
    return requireBeyondlesKey(request, plaintext);
  }

  // A value without this Lab's prefix was never issued here: refused like an
  // unknown key, before any database lookup.
  if (!plaintext.startsWith(API_KEY_PREFIX)) throw new ApiError(401, "unauthorized", "API key invalid.");

  const hash = hashApiKey(plaintext);
  // The whole row: a Lab may keep columns of its own on a key (`keyOfOtherEnvironment`).
  const row = await db.apiKey.findUnique({ where: { keyHash: hash } });

  if (!row || row.revokedAt || !hashEquals(row.keyHash, hash) || keyOfOtherEnvironment(row)) {
    throw new ApiError(401, "unauthorized", "API key invalid.");
  }
  // Only whoever holds the right key reads this.
  if (row.frozenAt) throw new ApiError(401, "key_frozen", KEY_FROZEN);

  // Door contract, section 2: release gate first, then the rate limit, so a key of an
  // organisation the Lab is not released for always gets 403 and never spends its window.
  // Level 1 for machines: the Suite's release switch, asked through the platform.
  const release = await checkLabReleased(row.organisationId, { localMode: localFallbackAllowed() });
  if (!release.ok) throw new ApiError(release.status, release.code, release.message);

  enforceRateLimit(request, "key", `key:${row.id}`);

  // The kind is the row's. A USER row without a creator stays a user key and
  // is refused (policy P3); only a WORKER row acts for nobody.
  const kind: "user" | "worker" = row.kind === "WORKER" ? "worker" : "user";

  const access = await getApiKeyAccessContext({
    keyId: row.id,
    organisationId: row.organisationId,
    createdByUserId: row.createdByUserId,
    mintedAt: row.createdAt,
    kind,
  });
  if (!access.ok) {
    throw new ApiError(MACHINE_DENY_STATUS[access.reason], access.reason, DENIALS[access.reason]);
  }

  const caller = await orUnavailable(
    async () =>
      kind === "worker"
        ? companyKeyCaller({ id: row.id, organisationId: row.organisationId, scopes: row.scopes })
        : personCaller(access.context, { mode: "key", keyId: row.id, scopes: row.scopes }),
    "KEY_CHECK_UNAVAILABLE",
    DENIALS.KEY_CHECK_UNAVAILABLE,
  );

  await rememberUse(row.id, row.lastUsedAt);

  return {
    organisationId: row.organisationId,
    keyId: row.id,
    keyName: row.name,
    // The maker of a company key is not the person of the call: no log line and no caller names him.
    createdByUserId: kind === "worker" ? null : row.createdByUserId,
    kind,
    access: contextOf(caller) ?? access.context,
    caller,
    via: "api-key",
    onBehalf: null,
    scopes: row.scopes,
    beyondlesKeyId: null,
  };
}

/**
 * The person as this caller may act: a key of an admin is a member. A service
 * that still reads `access` must not find more there than the lists allow.
 */
function contextOf(caller: Caller): AccessContext | null {
  return caller.context as AccessContext | null;
}

const KEY_TOKEN_UNVERIFIED =
  "The token the platform issued for this Beyondles key could not be checked; try again later.";

/**
 * A Beyondles key sent as `x-api-key` (door contract, section 4): exchanged
 * at the platform (shape filter, caches, per-address limit in
 * `key-exchange.ts`), then the token path with the key token.
 */
async function requireBeyondlesKey(request: Request, plaintext: string): Promise<ApiKeyContext> {
  // The token could not be verified here: do not spend an exchange on it.
  if (oboDoorState() !== "ok") {
    throw new ApiError(
      503,
      "not_configured",
      "Beyondles keys are not configured on this server (ON_BEHALF_ISSUER or PLATFORM_API_URL is missing).",
    );
  }
  const exchanged = await exchangeBeyondlesKey(plaintext, { clientAddress: clientAddressOf(request) });
  if (!exchanged.ok) {
    throw new ApiError(
      exchanged.status,
      exchanged.code,
      exchanged.message,
      undefined,
      exchanged.retryAfterSeconds !== undefined ? { "Retry-After": String(exchanged.retryAfterSeconds) } : {},
    );
  }
  return requireOnBehalf(request, exchanged.token, "x-api-key");
}

/**
 * Steps 1 to 6 of the token path (connection layer contract, stage 6, 2.4).
 * `source`: how the token arrived. `bearer` = the client sent it;
 * `x-api-key` = this Lab exchanged a Beyondles key for it.
 */
async function requireOnBehalf(
  request: Request,
  token: string,
  source: "bearer" | "x-api-key",
): Promise<ApiKeyContext> {
  const fromKey = source === "x-api-key";
  const check = await checkOnBehalfToken(token, LAB_KEY);
  if (!check.ok) {
    if (fromKey && check.status === 401) {
      // The platform just issued this token for this Lab: a refusal is not the client's fault.
      console.error("[api-auth] the token exchanged for a Beyondles key did not verify (check ON_BEHALF_ISSUER).");
      throw new ApiError(503, "key_check_unavailable", KEY_TOKEN_UNVERIFIED);
    }
    const headers: Record<string, string> =
      check.status === 401
        ? { ...INVALID_TOKEN_CHALLENGE }
        : check.retryAfterSeconds !== undefined
          ? { "Retry-After": String(check.retryAfterSeconds) }
          : {};
    throw new ApiError(check.status, check.code, check.message, undefined, headers);
  }

  const { claims } = check;
  const keyId = "key" in claims ? claims.key ?? null : null;
  if (fromKey && keyId === null) {
    // A classic token would get the fallback scopes: never for a key.
    console.error("[api-auth] the platform exchanged a Beyondles key for a token without a key claim.");
    throw new ApiError(503, "key_check_unavailable", KEY_TOKEN_UNVERIFIED);
  }
  // No credential at any machine door, and the answer of a token that did not verify.
  if (isTokenForNobody(claims)) {
    throw new ApiError(401, "unauthorized", REFUSED_TOKEN_MESSAGE, undefined, INVALID_TOKEN_CHALLENGE);
  }

  // A key token is a key: through the release gate like every key, then counted per key
  // (door contract, section 2: release gate before rate limit).
  if (keyId !== null) {
    const release = await checkLabReleased(claims.org, { localMode: localFallbackAllowed() });
    if (!release.ok) throw new ApiError(release.status, release.code, release.message);
  }
  const rate = onBehalfRateSubject(claims);
  enforceRateLimit(request, rate.credential, rate.subject);

  const issuedAt = new Date(claims.iat * 1000);
  const access = await getTokenAccess(claims, {
    // Never cached: a consent that ended works at the next request.
    coveredCapability: (organisationId, capabilityId, starter) =>
      withAccessTx((sql) => coveredCapability(sql, accessRegistry, organisationId, capabilityId, starter)),
  });
  if (!access.ok) {
    // A Beyondles key sent as x-api-key answers like this Lab's own keys.
    if (fromKey) {
      throw new ApiError(MACHINE_DENY_STATUS[access.reason], access.reason, DENIALS[access.reason]);
    }
    switch (access.reason) {
      case "KEY_REVOKED":
        throw new ApiError(401, "unauthorized", REFUSED_TOKEN_MESSAGE, undefined, INVALID_TOKEN_CHALLENGE);
      case "PERSON_GONE":
        throw new ApiError(
          401,
          "person_gone",
          "The person named by this token is no longer a member of the organisation.",
          undefined,
          INVALID_TOKEN_CHALLENGE,
        );
      case "KEY_OWNER_NO_ACCESS":
        throw new ApiError(403, "no_product_access", "The person named by this token has no access to this Lab.");
      default:
        throw new ApiError(
          503,
          "token_check_unavailable",
          "The person named by this token could not be checked right now; try again later.",
        );
    }
  }

  // The organisation mirror row, created on first use by a token before a write.
  if (isWrite(request)) await ensureOrganisationById(claims.org);

  const person = access.context.userId || null;
  return {
    organisationId: claims.org,
    keyId: keyId !== null ? `bk:${keyId}` : `obo:${claims.jti}`,
    keyName: keyId !== null ? "Beyondles key" : claims.cp,
    createdByUserId: person,
    kind: person ? "user" : "worker",
    access: access.context,
    caller: access.caller,
    via: fromKey ? "api-key" : "on-behalf",
    onBehalf: fromKey
      ? null
      : {
          callingProduct: claims.cp,
          userId: "sub" in claims ? claims.sub ?? null : null,
          role: "role" in claims ? claims.role ?? null : null,
          agent: access.agent,
          tokenId: claims.jti,
          issuedAt,
        },
    // A key token and the newer types: exactly their `scp` for this Lab, prefix stripped. A classic
    // token: the fallback rule.
    scopes: scopesFromClaims(
      isClassic(claims.typ) ? claims : { aud: claims.aud, scp: claims.scp ?? [] },
      { personUserId: person },
    ),
    beyondlesKeyId: keyId,
  };
}

/** The one type of token that may come without `scp` (17.5): only there the fallback rule applies. */
function isClassic(typ: string | undefined): boolean {
  return typ === undefined || typ === "beyondles-obo+jwt";
}

/**
 * The classic token of the connection service that names no person, no agent and no key. The platform
 * issues it for one question only (`things/summary`, a shared service route); taken here it would get
 * the sight of an old organisation-wide agent.
 */
function isTokenForNobody(claims: { typ?: string; cp: string; sub?: string; agt?: unknown; key?: string }): boolean {
  return (
    isClassic(claims.typ) &&
    claims.cp === "connections" &&
    claims.sub === undefined &&
    claims.agt === undefined &&
    claims.key === undefined
  );
}

/**
 * A token of a registered verifier (docs/FRAME.md 7c, check 35h). The
 * verifier only says "live token of person P in organisation O"; everything
 * else is this door's, as for a USER key: the door list, release gate, rate
 * limit, the person's access at the platform (lost access = refused), the
 * organisation mirror on writes. The scopes are the verifier's list, and every
 * function still checks its own (`requireScope` in the machine door).
 */
async function requireRegisteredBearer(
  request: Request,
  token: string,
  verifier: BearerVerifier,
): Promise<ApiKeyContext> {
  // A door the verifier is not registered for answers as if no credential was sent.
  if (!verifier.doors.includes(doorOf(request))) {
    throw new ApiError(401, "unauthorized", "This kind of token is not accepted at this door.", undefined, refusedTokenChallenge(request, verifier));
  }
  const outcome = await verifier.verify(token);
  if (!outcome.ok) {
    if (outcome.reason === "not_configured") {
      throw new ApiError(503, "not_configured", "This kind of token is not configured on this server.");
    }
    if (outcome.reason === "unavailable") {
      throw new ApiError(503, "token_check_unavailable", "The person of this token could not be checked right now; try again later.");
    }
    throw new ApiError(
      401,
      "unauthorized",
      "The access token is not valid (unknown, expired or revoked). Sign in again.",
      undefined,
      { "WWW-Authenticate": outcome.challenge },
    );
  }
  const { userId, tokenId, clientId, issuedAt, organisationName } = outcome.verified;
  const organisationId = organisationIdOf(outcome.verified.organisationId);
  if (organisationId === null || !userId) {
    throw new ApiError(401, "unauthorized", "The access token names no organisation or person.", undefined, refusedTokenChallenge(request, verifier));
  }

  const release = await checkLabReleased(organisationId, { localMode: localFallbackAllowed() });
  if (!release.ok) throw new ApiError(release.status, release.code, release.message);

  enforceRateLimit(request, "key", `bearer:${verifier.name}:${userId}`);

  const keyId = `${verifier.name}:${tokenId}`;
  const access = await getApiKeyAccessContext({
    keyId,
    organisationId,
    createdByUserId: userId,
    mintedAt: issuedAt,
    kind: "user",
  });
  if (!access.ok) {
    switch (access.reason) {
      case "KEY_REVOKED":
      case "PERSON_GONE":
        throw new ApiError(
          401,
          access.reason === "PERSON_GONE" ? "person_gone" : "unauthorized",
          access.reason === "PERSON_GONE"
            ? "The person of this token is no longer a member of the organisation."
            : "This token was issued before the person's access was withdrawn. Sign in again.",
          undefined,
          refusedTokenChallenge(request, verifier),
        );
      case "KEY_OWNER_NO_ACCESS":
        throw new ApiError(403, "no_product_access", "The person of this token has no access to this Lab.");
      default:
        throw new ApiError(503, "token_check_unavailable", "The person of this token could not be checked right now; try again later.");
    }
  }

  const scopes = verifier.scopes.filter((s) => (ALL_SCOPES as readonly string[]).includes(s));
  const caller = await orUnavailable(
    // A program the person signed in to is a key to his account, without an id this Lab could look up.
    // The Suite's own token is the person himself.
    () => personCaller(access.context, { mode: verifier.kind === "oauth-door" ? "key" : "token", scopes }),
    "token_check_unavailable",
    "The person of this token could not be checked right now; try again later.",
  );

  // Created on a write, named from the verified check; a read only fills in
  // the name of a row that holds the id as a placeholder.
  if (isWrite(request) || organisationName) {
    await ensureOrganisationById(organisationId, organisationName, { create: isWrite(request) });
  }

  return {
    organisationId,
    keyId,
    keyName: verifier.name,
    createdByUserId: userId,
    kind: "user",
    access: contextOf(caller) ?? access.context,
    caller,
    via: "bearer",
    onBehalf: null,
    bearer: { verifier: verifier.name, tokenId, clientId },
    // Only scopes of this Lab's model; anything else in the list is dropped.
    scopes,
    beyondlesKeyId: null,
  };
}

/** A request that may write a row. `/api/mcp` itself writes nothing; its self-call to `/api/v1` does. */
function isWrite(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  try {
    return !new URL(request.url).pathname.startsWith("/api/mcp");
  } catch {
    return true;
  }
}

/** Best effort, at most once a minute; a failed write never fails the request. */
async function rememberUse(keyId: string, lastUsedAt: Date | null): Promise<void> {
  const now = Date.now();
  if (lastUsedAt && now - lastUsedAt.getTime() < LAST_USED_GRANULARITY_MS) return;
  try {
    await db.apiKey.update({ where: { id: keyId }, data: { lastUsedAt: new Date(now) } });
  } catch (error) {
    console.warn("[api-auth] lastUsedAt could not be written:", error);
  }
}

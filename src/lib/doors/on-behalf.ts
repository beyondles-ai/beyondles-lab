/**
 * On-behalf tokens: verify helper and client helper (connection layer contract, section 1).
 *
 * platform-api signs a short-lived token (Ed25519, compact JWS) that names the calling product,
 * the target product, the organisation and, where there is one, the person and the agent. Every
 * target verifies it with the platform's PUBLIC keys. No shared secret, no dependency: only
 * `node:crypto` and the global `fetch`.
 *
 * SOURCE OF TRUTH since #383: beyondles-shared `doors/src/on-behalf.ts`. Every product carries a
 * checked copy (the `doors` module, or the verbatim file guarded by the Lab frame check). Do not
 * edit a copy; change it here and sync. Node runtime only (never the Edge runtime, never a browser
 * bundle).
 *
 * #383 added a SECOND token type for a Beyondles key the platform exchanged
 * (`POST /api/keys/exchange`): header `typ: beyondles-obo-key+jwt` (`ON_BEHALF_KEY_TYP`). It carries
 * two claims a classic token never has, and both are REQUIRED on it:
 *  - `scp`: the scopes the key grants AT THIS AUDIENCE, each `<aud>:<verb>` or
 *    `<aud>:<object>:<verb>` (pattern `^[a-z0-9_]{2,40}:[a-z0-9_:-]{1,60}$`, prefix = the token's
 *    `aud`), at most 64;
 *  - `key`: the uuid of the Beyondles key;
 * plus the key's owner (`sub` and `role`) and no agent (`agt`).
 * Why a type of its own: a verifier from before #383 ignores unknown claims and grants a token that
 * names a person every scope. With the classic `typ` it would read a scope-limited key as a full
 * one. A copy from before #383 refuses the new `typ` as `unsupported`, so the key fails CLOSED at
 * every product that has not synced. The classic type never carries `scp` or `key`; one that does
 * is `invalid_claims`. A malformed `scp` or `key`, an `scp` entry for another product, or a key
 * token without a person is `invalid_claims` too. Other unknown claims stay ignored.
 *
 * Four further types (runs, things, keys that outlive their creator) are described in
 * `on-behalf-run.ts`, which holds their claim types and readers; this file checks signature, issuer,
 * audience and time for all six. A product opts in: `verifyOnBehalfTokenAny`, `verifier.verifyAny`
 * and `createOboDoor(host, { accept: "all" })` take the four, everything that existed before keeps
 * refusing them as `unsupported`. A product that vendors this file alone needs `on-behalf-run.ts`
 * next to it.
 *
 * The scopes of a verified token come from `scopesFromClaims` (`scopes.ts`), never from the
 * fallback rule alone.
 *
 * The token is AUTHENTICATION (which product calls, for which organisation, person, agent).
 * AUTHORISATION stays in the target: it applies its own rules for that person or agent.
 */
import { createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";

import {
  ON_BEHALF_MAX_SCOPES,
  ON_BEHALF_OPAQUE_ID,
  ON_BEHALF_ORG_ROLES,
  ON_BEHALF_RUN_TYPS,
  ON_BEHALF_SCOPE_PATTERN,
  ON_BEHALF_UUID,
  readRunClaims,
  type OnBehalfReach,
  type OnBehalfRunClaims,
  type OnBehalfVia,
} from "./on-behalf-run";

export { ON_BEHALF_MAX_SCOPES, ON_BEHALF_SCOPE_PATTERN };

export const ON_BEHALF_ALG = "EdDSA";
export const ON_BEHALF_TYP = "beyondles-obo+jwt";
/** #383: the type of a token the platform exchanged for a Beyondles key. Requires `scp` and `key`. */
export const ON_BEHALF_KEY_TYP = "beyondles-obo-key+jwt";
const ON_BEHALF_TYPS: readonly string[] = [ON_BEHALF_TYP, ON_BEHALF_KEY_TYP];
/** All six types: the two above and the four of `on-behalf-run.ts`. */
export const ON_BEHALF_ALL_TYPS: readonly string[] = [...ON_BEHALF_TYPS, ...ON_BEHALF_RUN_TYPS];
/** The most characters a token may have. */
export const ON_BEHALF_MAX_TOKEN_LENGTH = 4096;
/** A token lives five minutes. A longer one is refused even when it is signed correctly. */
export const ON_BEHALF_MAX_LIFETIME_SECONDS = 300;
/** Tolerance for clock differences between two of our servers. */
export const ON_BEHALF_CLOCK_SKEW_SECONDS = 30;

export type OnBehalfAgentLevel = "private" | "collection" | "organisation";
export type OnBehalfOrgRole = "owner" | "admin" | "member";

/** The agent the calling product acts for. Asserted by the calling product, checked by the platform. */
export interface OnBehalfAgent {
  /** The calling product's own id of the agent. Opaque for everybody else. */
  id: string;
  level: OnBehalfAgentLevel;
  /** Level `private` only: the user id of the agent's owner. */
  owner?: string;
  /** Level `collection` only: the platform collection id of the agent. */
  col?: string;
}

export interface OnBehalfClaims {
  /**
   * The header type. Set by `verifyOnBehalfTokenAny` only, so that the claims of all six types can
   * be told apart by it; `verifyOnBehalfToken` leaves it out, as it always did.
   */
  typ?: typeof ON_BEHALF_TYP | typeof ON_BEHALF_KEY_TYP;
  /** `beyondles-platform:staging` or `beyondles-platform:production`. */
  iss: string;
  /** Product key of the target, for example `connections`. */
  aud: string;
  /** Product key of the calling product, for example `horaizon`. */
  cp: string;
  /** Organisation id (uuid, lower case). */
  org: string;
  /** User id (uuid, lower case). Absent when no person is behind the call. */
  sub?: string;
  /** The person's live organisation role. Present exactly when `sub` is present. */
  role?: OnBehalfOrgRole;
  agt?: OnBehalfAgent;
  /**
   * #383: the scopes of the Beyondles key this token was exchanged for, at this audience only
   * (every entry starts with `<aud>:`). Present exactly on a `beyondles-obo-key+jwt` token.
   */
  scp?: string[];
  /** #383: the uuid of the Beyondles key this token was exchanged for. Present exactly when `scp` is. */
  key?: string;
  jti: string;
  iat: number;
  exp: number;
}

export type OnBehalfDenyReason =
  | "malformed"
  | "unsupported"
  | "unknown_key"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "invalid_claims"
  | "keys_unavailable"
  | "not_configured";

export type OnBehalfVerdict =
  | { ok: true; claims: OnBehalfClaims }
  | { ok: false; reason: OnBehalfDenyReason };

/** The claims of any of the six types, told apart by `typ`. */
export type OnBehalfClaimsAny = OnBehalfClaims | OnBehalfRunClaims;

export type OnBehalfVerdictAny =
  | { ok: true; claims: OnBehalfClaimsAny }
  | { ok: false; reason: OnBehalfDenyReason };

const UUID = ON_BEHALF_UUID;
const PRODUCT_KEY = /^[a-z0-9_]{2,40}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const KEY_ID = /^[A-Za-z0-9_-]{4,32}$/;
const AGENT_ID = ON_BEHALF_OPAQUE_ID;
const ORG_ROLES = ON_BEHALF_ORG_ROLES;
const AGENT_LEVELS: readonly string[] = ["private", "collection", "organisation"];
const ED25519_SIGNATURE_BYTES = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  if (!BASE64URL.test(segment)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function headerTypeIn(token: string, typs: readonly string[]): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const header = decodeJsonSegment(parts[0] ?? "");
  return header !== null && typeof header["typ"] === "string" && typs.includes(header["typ"]);
}

/**
 * Cheap look at the header, WITHOUT any check: does this string claim to be an on-behalf token
 * (one of the two types `verifyOnBehalfToken` accepts)? For doors that accept several kinds of
 * bearer tokens and must pick the right check.
 */
export function looksLikeOnBehalfToken(token: string): boolean {
  return headerTypeIn(token, ON_BEHALF_TYPS);
}

/**
 * The same look for all six types. A door that tells bearers apart uses this one even when it does
 * not accept the four new types: otherwise such a token would fall through to its own key check.
 */
export function looksLikeAnyOnBehalfToken(token: string): boolean {
  return headerTypeIn(token, ON_BEHALF_ALL_TYPS);
}

function readAgent(value: unknown): OnBehalfAgent | null {
  if (!isRecord(value)) return null;
  const id = value["id"];
  const level = value["level"];
  const owner = value["owner"];
  const col = value["col"];
  if (typeof id !== "string" || !AGENT_ID.test(id)) return null;
  if (typeof level !== "string" || !AGENT_LEVELS.includes(level)) return null;
  if (level === "private") {
    if (typeof owner !== "string" || !UUID.test(owner) || col !== undefined) return null;
    return { id, level, owner };
  }
  if (level === "collection") {
    if (typeof col !== "string" || !UUID.test(col) || owner !== undefined) return null;
    return { id, level, col };
  }
  if (owner !== undefined || col !== undefined) return null;
  return { id, level: "organisation" };
}

function readClaims(payload: Record<string, unknown>, keyToken: boolean): OnBehalfClaims | null {
  const { iss, aud, cp, org, sub, role, agt, scp, key, jti, iat, exp } = payload;
  if (typeof iss !== "string" || iss === "") return null;
  if (typeof aud !== "string" || !PRODUCT_KEY.test(aud)) return null;
  if (typeof cp !== "string" || !PRODUCT_KEY.test(cp)) return null;
  if (typeof org !== "string" || !UUID.test(org)) return null;
  if (typeof jti !== "string" || jti === "" || jti.length > 64) return null;
  if (typeof iat !== "number" || !Number.isInteger(iat)) return null;
  if (typeof exp !== "number" || !Number.isInteger(exp)) return null;
  const claims: OnBehalfClaims = { iss, aud, cp, org, jti, iat, exp };
  if (sub !== undefined) {
    if (typeof sub !== "string" || !UUID.test(sub)) return null;
    if (typeof role !== "string" || !ORG_ROLES.includes(role)) return null;
    claims.sub = sub;
    claims.role = role as OnBehalfOrgRole;
  } else if (role !== undefined) {
    return null;
  }
  if (agt !== undefined) {
    const agent = readAgent(agt);
    if (!agent) return null;
    claims.agt = agent;
  }
  if (!keyToken) {
    // The classic type never carries the key claims: a verifier from before #383 would ignore them.
    if (scp !== undefined || key !== undefined) return null;
    return claims;
  }
  // A key token: the key's owner, no agent, the key id and its scopes at THIS audience.
  if (claims.sub === undefined || claims.agt !== undefined) return null;
  if (!Array.isArray(scp) || scp.length > ON_BEHALF_MAX_SCOPES) return null;
  const ownPrefix = `${aud}:`;
  if (!scp.every((entry) => typeof entry === "string" && ON_BEHALF_SCOPE_PATTERN.test(entry) && entry.startsWith(ownPrefix))) {
    return null;
  }
  claims.scp = [...(scp as string[])];
  if (typeof key !== "string" || !UUID.test(key)) return null;
  claims.key = key;
  return claims;
}

/**
 * The check behind both public functions. `accepted` are the header types it lets through, `read`
 * turns the signed payload of such a type into claims (`null` = invalid).
 */
function checkToken<C extends { iat: number; exp: number }>(
  token: string,
  keys: ReadonlyMap<string, KeyObject>,
  expected: { issuer: string; audience: string },
  nowMs: number,
  accepted: readonly string[],
  read: (typ: string, payload: Record<string, unknown>) => C | null,
): { ok: true; claims: C } | { ok: false; reason: OnBehalfDenyReason } {
  const deny = (reason: OnBehalfDenyReason): { ok: false; reason: OnBehalfDenyReason } => ({ ok: false, reason });
  if (typeof token !== "string" || token.length > ON_BEHALF_MAX_TOKEN_LENGTH) return deny("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) return deny("malformed");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJsonSegment(headerPart);
  if (!header) return deny("malformed");
  const typ = header["typ"];
  if (header["alg"] !== ON_BEHALF_ALG || typeof typ !== "string" || !accepted.includes(typ)) return deny("unsupported");
  const kid = header["kid"];
  if (typeof kid !== "string" || !KEY_ID.test(kid)) return deny("malformed");
  const key = keys.get(kid);
  if (!key) return deny("unknown_key");

  if (!BASE64URL.test(signaturePart)) return deny("malformed");
  const signature = Buffer.from(signaturePart, "base64url");
  if (signature.length !== ED25519_SIGNATURE_BYTES) return deny("bad_signature");
  let signatureOk = false;
  try {
    signatureOk = verifySignature(null, Buffer.from(`${headerPart}.${payloadPart}`, "ascii"), key, signature);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return deny("bad_signature");

  const payload = decodeJsonSegment(payloadPart);
  if (!payload) return deny("malformed");
  if (payload["iss"] !== expected.issuer) return deny("wrong_issuer");
  if (payload["aud"] !== expected.audience) return deny("wrong_audience");
  const claims = read(typ, payload);
  if (!claims) return deny("invalid_claims");
  if (claims.exp <= claims.iat || claims.exp - claims.iat > ON_BEHALF_MAX_LIFETIME_SECONDS) {
    return deny("invalid_claims");
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  if (nowSeconds >= claims.exp + ON_BEHALF_CLOCK_SKEW_SECONDS) return deny("expired");
  if (nowSeconds < claims.iat - ON_BEHALF_CLOCK_SKEW_SECONDS) return deny("not_yet_valid");
  return { ok: true, claims };
}

const readClassicClaims = (typ: string, payload: Record<string, unknown>): OnBehalfClaims | null =>
  readClaims(payload, typ === ON_BEHALF_KEY_TYP);

function readAnyClaims(typ: string, payload: Record<string, unknown>): OnBehalfClaimsAny | null {
  if (typ !== ON_BEHALF_TYP && typ !== ON_BEHALF_KEY_TYP) return readRunClaims(typ, payload);
  const claims = readClassicClaims(typ, payload);
  return claims && { ...claims, typ };
}

/**
 * The check itself, pure and synchronous: signature, issuer, audience, time, claim shapes.
 * `keys` maps key id to public key. `nowMs` is the current time in milliseconds.
 *
 * Accepts the classic type and the key type only. The four types of `on-behalf-run.ts` are
 * `unsupported` here on purpose: a product that syncs this module before its own code knows them
 * opens nothing by accident.
 */
export function verifyOnBehalfToken(
  token: string,
  keys: ReadonlyMap<string, KeyObject>,
  expected: { issuer: string; audience: string },
  nowMs: number,
): OnBehalfVerdict {
  return checkToken(token, keys, expected, nowMs, ON_BEHALF_TYPS, readClassicClaims);
}

/** The same check for all six types. The claims carry the header type as `typ`. */
export function verifyOnBehalfTokenAny(
  token: string,
  keys: ReadonlyMap<string, KeyObject>,
  expected: { issuer: string; audience: string },
  nowMs: number,
): OnBehalfVerdictAny {
  return checkToken(token, keys, expected, nowMs, ON_BEHALF_ALL_TYPS, readAnyClaims);
}

/** Reads the platform's key document `{ issuer, keys: [{ kty, crv, kid, x }] }`. Unusable keys are skipped. */
export function importOnBehalfKeys(document: unknown): { issuer: string | null; keys: Map<string, KeyObject> } {
  const keys = new Map<string, KeyObject>();
  if (!isRecord(document)) return { issuer: null, keys };
  const issuer = typeof document["issuer"] === "string" ? document["issuer"] : null;
  const list = Array.isArray(document["keys"]) ? document["keys"] : [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const { kty, crv, kid, x } = entry;
    if (kty !== "OKP" || crv !== "Ed25519") continue;
    if (typeof kid !== "string" || !KEY_ID.test(kid)) continue;
    if (typeof x !== "string" || !BASE64URL.test(x)) continue;
    try {
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
      if (key.asymmetricKeyType === "ed25519") keys.set(kid, key);
    } catch {
      // A key this build cannot read is skipped; a token signed with it is refused as unknown_key.
    }
  }
  return { issuer, keys };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OnBehalfVerifierConfig {
  /** `<PLATFORM_API_URL>/api/on-behalf/jwks` of THIS environment. */
  jwksUrl: string;
  /** The issuer this environment accepts (`ON_BEHALF_ISSUER`). */
  issuer: string;
  /** The product key of the product this code runs in. */
  audience: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** How long fetched keys are used before they are fetched again. Default 10 minutes. */
  keysTtlMs?: number;
  /** Minimum pause between two fetches caused by an unknown key id. Default 30 seconds. */
  refetchCooldownMs?: number;
  /** How long the last good keys stay in use while the platform cannot be reached. Default 24 hours. */
  staleMaxMs?: number;
  /** Default 5 seconds. */
  timeoutMs?: number;
}

export interface OnBehalfVerifier {
  verify(token: string): Promise<OnBehalfVerdict>;
  /** `verifyOnBehalfTokenAny` (all six types) with the same key cache. */
  verifyAny(token: string): Promise<OnBehalfVerdictAny>;
  /** Tests only: forget the fetched keys. */
  reset(): void;
}

/**
 * A verifier with a key cache. One instance per process (module-level singleton in the product's
 * own wrapper). Fail closed: no keys, no accepted token.
 */
export function createOnBehalfVerifier(config: OnBehalfVerifierConfig): OnBehalfVerifier {
  const doFetch: FetchLike = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = config.now ?? Date.now;
  const keysTtlMs = config.keysTtlMs ?? 10 * 60_000;
  const refetchCooldownMs = config.refetchCooldownMs ?? 30_000;
  const staleMaxMs = config.staleMaxMs ?? 24 * 60 * 60_000;
  const timeoutMs = config.timeoutMs ?? 5_000;

  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  let lastAttemptAt = 0;
  let inflight: Promise<boolean> | null = null;
  let issuerWarned = false;

  async function load(): Promise<boolean> {
    lastAttemptAt = now();
    try {
      const response = await doFetch(config.jwksUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return false;
      const imported = importOnBehalfKeys(await response.json());
      if (imported.issuer !== config.issuer) {
        if (!issuerWarned) {
          issuerWarned = true;
          console.error(
            `[on-behalf] the platform at ${config.jwksUrl} issues for "${imported.issuer ?? "(none)"}", ` +
              `this service expects "${config.issuer}". Wrong environment? Every on-behalf token is refused.`,
          );
        }
        keys = new Map();
        fetchedAt = 0;
        return false;
      }
      if (imported.keys.size === 0) return false;
      keys = imported.keys;
      fetchedAt = now();
      return true;
    } catch {
      return false;
    }
  }

  function refresh(): Promise<boolean> {
    if (!inflight) {
      inflight = load().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  function keyIdOf(token: string): string | null {
    const header = decodeJsonSegment(token.split(".")[0] ?? "");
    const kid = header ? header["kid"] : undefined;
    return typeof kid === "string" ? kid : null;
  }

  /** Brings the key cache up to date for this token; the reason when nothing can be checked. */
  async function prepare(token: string): Promise<"not_configured" | "keys_unavailable" | null> {
    if (!config.jwksUrl || !config.issuer || !config.audience) return "not_configured";
    const haveKeys = keys.size > 0;
    const stale = !haveKeys || now() - fetchedAt > keysTtlMs;
    const kid = typeof token === "string" ? keyIdOf(token) : null;
    const unknownKey = haveKeys && kid !== null && !keys.has(kid);
    const mayAsk = lastAttemptAt === 0 || now() - lastAttemptAt > refetchCooldownMs;
    // A fetch already in flight is awaited even inside the cooldown: otherwise a call that
    // arrives while the first key fetch runs sees an empty cache and answers keys_unavailable.
    if (inflight) await inflight;
    else if ((stale || unknownKey) && mayAsk) await refresh();
    return keys.size === 0 || now() - fetchedAt > staleMaxMs ? "keys_unavailable" : null;
  }

  const expected = { issuer: config.issuer, audience: config.audience };

  return {
    async verify(token: string): Promise<OnBehalfVerdict> {
      const reason = await prepare(token);
      return reason ? { ok: false, reason } : verifyOnBehalfToken(token, keys, expected, now());
    },
    async verifyAny(token: string): Promise<OnBehalfVerdictAny> {
      const reason = await prepare(token);
      return reason ? { ok: false, reason } : verifyOnBehalfTokenAny(token, keys, expected, now());
    },
    reset(): void {
      keys = new Map();
      fetchedAt = 0;
      lastAttemptAt = 0;
      issuerWarned = false;
    },
  };
}

/* ------------------------------------------------------------------ client */

/**
 * How the person of a request came in. `"person"`: a signed-in session, the plain token of another
 * product, or a question ABOUT a person. The other form: a personal key, or a program the person
 * signed in to the account. Such a caller acts as a member (owner, 29 December 2026), and the target
 * cannot see that in a plain token.
 */
export type OnBehalfOrigin =
  | "person"
  | {
      /** A uuid: the key's own id, or the id of the sign-in. */
      keyId: string;
      /** Words of the TARGET, never the scopes of the key at the calling product. At least one. */
      scopes: readonly string[];
    };

/**
 * A request that names a person says where the call came from (`origin`). There is no default: a
 * forgotten one would give a key the full rights of its person at the next product. Fill it with
 * `originOf(caller, scopes)` of platform-client `core/access-list`.
 */
export type OnBehalfTokenRequest = OnBehalfTokenRequestBase &
  ({ userId?: null; origin?: undefined } | { userId: string; origin: OnBehalfOrigin });

interface OnBehalfTokenRequestBase {
  /** The classic request has no `type`; the four below are told apart by it. */
  type?: undefined;
  /** Product key of the target. */
  audience: string;
  organisationId: string;
  /** Not together with an `origin` that is a key. */
  agent?: {
    id: string;
    level: OnBehalfAgentLevel;
    /** Required for level `private`. */
    ownerUserId?: string;
    /** Required for level `collection`. */
    collectionId?: string;
  } | null;
}

/** A person who speaks through an agent, or who started a capability by hand (`via` token). */
export interface OnBehalfViaRequest {
  type: "via";
  audience: string;
  organisationId: string;
  userId: string;
  via: OnBehalfVia;
  scopes: readonly string[];
  /** Id of the root task. */
  run: string;
}

/** A run without a human (`cap` token). */
export interface OnBehalfCapRequest {
  type: "cap";
  audience: string;
  organisationId: string;
  capabilityId: string;
  ownerUserId?: string | null;
  reach: OnBehalfReach;
  scopes: readonly string[];
  run: string;
}

/** A thing of the calling product that works by itself (`thing` token). */
export interface OnBehalfThingRequest {
  type: "thing";
  audience: string;
  organisationId: string;
  thing: { type: string; id: string };
  scopes: readonly string[];
}

/**
 * A product that was itself called with a `via` or `cap` token and must call a third product. The
 * platform copies person, capability and run from the parent token. Never use a classic request
 * with `userId` there: it would give back the rights the parent token took away.
 */
export interface OnBehalfOnwardRequest {
  type: "onward";
  audience: string;
  parentToken: string;
  scopes: readonly string[];
}

export type OnBehalfTokenRequestAny =
  | OnBehalfTokenRequest
  | OnBehalfViaRequest
  | OnBehalfCapRequest
  | OnBehalfThingRequest
  | OnBehalfOnwardRequest;

export class OnBehalfError extends Error {
  /** The platform's error code, or `NETWORK` / `BAD_RESPONSE` / `BAD_REQUEST` (never sent). */
  readonly code: string;
  /** HTTP status, 0 when the platform did not answer. */
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "OnBehalfError";
    this.code = code;
    this.status = status;
  }
}

export interface OnBehalfClientConfig {
  /** `PLATFORM_API_URL` of THIS environment, without a trailing slash. */
  platformApiUrl: string;
  /** The calling product's own service key (`PLATFORM_API_KEY`). */
  apiKey: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** A cached token is replaced this long before it expires. Default 60 seconds. */
  refreshBeforeMs?: number;
  /** Default 5 seconds. */
  timeoutMs?: number;
  /** Default 1000 cached tokens. */
  maxEntries?: number;
}

export interface OnBehalfClient {
  /**
   * A token for exactly this request. Cached in memory until shortly before it expires; the whole
   * request is the cache key. A long run asks again before EACH outward call.
   */
  getToken(request: OnBehalfTokenRequestAny): Promise<string>;
  /** Forget the cached token of exactly this request (after a 401 from its target). */
  forget(request: OnBehalfTokenRequestAny): void;
  /** Tests only: forget every cached token. */
  clear(): void;
}

function badRequest(message: string): OnBehalfError {
  return new OnBehalfError("BAD_REQUEST", 0, message);
}

/**
 * The person of a classic request and what stands behind the call. Read as unknown: an untyped caller
 * that says nothing, or something else, is refused and never becomes the person.
 */
function personOf(request: { userId?: unknown; origin?: unknown; agent?: unknown }): {
  userId: string;
  key: { keyId: string; scopes: string[] } | null;
} | null {
  const { userId, origin } = request;
  if (userId === undefined || userId === null) {
    if (origin === undefined) return null;
    throw badRequest("An origin without a person.");
  }
  // An empty id must not turn into a request without a person: that one speaks for the organisation.
  if (typeof userId !== "string" || userId === "") throw badRequest("The person of this request has no id.");
  if (origin === "person") return { userId, key: null };
  if (!isRecord(origin)) throw badRequest("A request for a person must say its origin.");
  const { keyId, scopes } = origin;
  if (typeof keyId !== "string" || !UUID.test(keyId)) throw badRequest("The key behind this request has no usable id.");
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((word) => typeof word === "string" && word !== "")) {
    throw badRequest("A request for a key names the scopes it needs at the target.");
  }
  if (request.agent) throw badRequest("A key speaks for no agent.");
  return { userId, key: { keyId, scopes: [...(scopes as string[])] } };
}

/** The request as the platform reads it: only members it knows (it answers an unknown one with 400). */
function requestBody(request: OnBehalfTokenRequestAny): Record<string, unknown> {
  switch (request.type) {
    case undefined: {
      const person = personOf(request);
      if (person?.key) {
        return {
          type: "key",
          audience: request.audience,
          organisationId: request.organisationId,
          userId: person.userId,
          keyId: person.key.keyId,
          scopes: person.key.scopes,
        };
      }
      const body: Record<string, unknown> = { audience: request.audience, organisationId: request.organisationId };
      if (person) body["userId"] = person.userId;
      if (request.agent) {
        const agent: Record<string, unknown> = { id: request.agent.id, level: request.agent.level };
        if (request.agent.ownerUserId) agent["ownerUserId"] = request.agent.ownerUserId;
        if (request.agent.collectionId) agent["collectionId"] = request.agent.collectionId;
        body["agent"] = agent;
      }
      return body;
    }
    case "via":
      return {
        type: request.type,
        audience: request.audience,
        organisationId: request.organisationId,
        userId: request.userId,
        via: { kind: request.via.kind, id: request.via.id },
        scopes: [...request.scopes],
        run: request.run,
      };
    case "cap":
      return {
        type: request.type,
        audience: request.audience,
        organisationId: request.organisationId,
        capabilityId: request.capabilityId,
        ...(request.ownerUserId ? { ownerUserId: request.ownerUserId } : {}),
        reach: request.reach,
        scopes: [...request.scopes],
        run: request.run,
      };
    case "thing":
      return {
        type: request.type,
        audience: request.audience,
        organisationId: request.organisationId,
        thing: { type: request.thing.type, id: request.thing.id },
        scopes: [...request.scopes],
      };
    case "onward":
      return {
        type: request.type,
        audience: request.audience,
        parentToken: request.parentToken,
        scopes: [...request.scopes],
      };
    default:
      // Untyped callers only. Never fall back to the classic body: that would ask for more rights.
      throw badRequest(`Unknown token request type ${JSON.stringify((request as { type: unknown }).type)}.`);
  }
}

export function createOnBehalfClient(config: OnBehalfClientConfig): OnBehalfClient {
  const doFetch: FetchLike = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = config.now ?? Date.now;
  const refreshBeforeMs = config.refreshBeforeMs ?? 60_000;
  const timeoutMs = config.timeoutMs ?? 5_000;
  const maxEntries = config.maxEntries ?? 1_000;
  const cache = new Map<string, { token: string; expiresAtMs: number }>();
  const pending = new Map<string, Promise<string>>();

  async function issue(key: string, body: Record<string, unknown>): Promise<string> {
    let response: Response;
    try {
      response = await doFetch(`${config.platformApiUrl.replace(/\/+$/, "")}/api/on-behalf/token`, {
        method: "POST",
        headers: { "X-API-Key": config.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new OnBehalfError("NETWORK", 0, "The platform did not answer the token request.");
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const error = isRecord(parsed) && isRecord(parsed["error"]) ? parsed["error"] : {};
      const code = typeof error["code"] === "string" ? error["code"] : `HTTP_${response.status}`;
      const message = typeof error["message"] === "string" ? error["message"] : "The platform refused the token request.";
      throw new OnBehalfError(code, response.status, message);
    }
    const data = isRecord(parsed) && parsed["success"] === true && isRecord(parsed["data"]) ? parsed["data"] : null;
    const token = data ? data["token"] : undefined;
    const expiresAtMs = data && typeof data["expiresAt"] === "string" ? Date.parse(data["expiresAt"]) : NaN;
    if (typeof token !== "string" || token === "" || !Number.isFinite(expiresAtMs)) {
      throw new OnBehalfError("BAD_RESPONSE", response.status, "The platform answered the token request with a body this build cannot read.");
    }
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { token, expiresAtMs });
    return token;
  }

  return {
    async getToken(request: OnBehalfTokenRequestAny): Promise<string> {
      const body = requestBody(request);
      const key = JSON.stringify(body);
      const hit = cache.get(key);
      if (hit && hit.expiresAtMs - now() > refreshBeforeMs) return hit.token;
      const running = pending.get(key);
      if (running) return running;
      const started = issue(key, body).finally(() => {
        pending.delete(key);
      });
      pending.set(key, started);
      return started;
    },
    forget(request: OnBehalfTokenRequestAny): void {
      cache.delete(JSON.stringify(requestBody(request)));
    },
    clear(): void {
      cache.clear();
    },
  };
}

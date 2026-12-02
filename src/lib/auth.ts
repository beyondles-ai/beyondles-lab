import "server-only";

import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import jwt, { type JwtPayload } from "jsonwebtoken";

import { localJwtSecret } from "@/lib/jwt-guard";
import { platformUrl } from "@/lib/platform/door";
import { platformCookieName } from "@/lib/session-cookies";

/**
 * Sign-in through the Beyondles Suite (single sign-on).
 *
 * A Lab has NO login of its own and NO user table. The Suite signs the person
 * in and sets the cookie `platform-auth-token` on `.beyondles.ai`. Because the
 * Lab runs under the same domain, the cookie arrives with every request.
 *
 * Two modes, decided by the environment:
 *
 * 1. ASK THE SUITE (introspection) — the norm on every server. `JWT_SECRET`
 *    is deliberately absent there. The cookie is forwarded to
 *    `GET <NEXT_PUBLIC_PLATFORM_URL>/api/auth/me`; only if the Suite confirms
 *    it does the session count.
 * 2. LOCAL VERIFICATION — only when `JWT_SECRET` + `ALLOW_LOCAL_JWT=true` are
 *    set (CI, E2E, local development). Issuer and audience are those of the
 *    Suite. Whether the secret may be used at all decides `jwt-guard.ts`.
 *
 * Security notes for introspection:
 * - Only the access-token cookie is forwarded, never a refresh token.
 * - Organisation data comes from `jwt.decode` of the EXACT confirmed token
 *   (decode checks no signature — /api/auth/me already did) plus a cross
 *   check: the decoded userId must equal the user the Suite confirmed.
 * - `organisationId` is a claim of the token. The answer's `organisation`
 *   (`{ id, name }`, Suite #350) only supplies the display NAME, and only
 *   when its id equals the token's organisation.
 * - Results are cached 60 s per token hash. Network errors are NOT cached.
 *
 * The cookie's name depends on the environment (card #466): `platform-auth-token`,
 * against the staging Suite `platform-auth-token-staging`. Staging lives under
 * the same domain `.beyondles.ai` as production; with one name for both it was
 * ONE cookie, and a sign-in on staging replaced the production login. The
 * cookie is therefore always read, and sent on to the Suite, under
 * `platformCookieName()` (`src/lib/session-cookies.ts`, setting
 * `AUTH_COOKIE_SUFFIX`, the same value as in the Suite of this environment).
 */

/** Must be identical to Suite/Brain/Agent. */
const JWT_ISSUER = "company-brain";
const JWT_AUDIENCE = "brain-app";

const INTROSPECTION_TIMEOUT_MS = 5000;
const INTROSPECTION_CACHE_TTL_MS = 60_000;
const INTROSPECTION_CACHE_MAX = 500;

export interface PlatformSession {
  userId: string;
  email: string;
  name: string;
  /** Role inside the Suite organisation (`owner`, `admin`, `member`). */
  role: string;
  organisationId: string;
  organisationSlug: string;
  /**
   * Display name of the organisation ("Acme GmbH"), from the Suite's
   * `/api/auth/me`. Missing when the Suite did not send it (older Suite,
   * local token without the claim): use `organisationDisplayName()`.
   */
  organisationName?: string;
}

/** What people see for the organisation: its name, the slug only as fallback. */
export function organisationDisplayName(session: PlatformSession): string {
  return session.organisationName?.trim() || session.organisationSlug;
}

export async function getAuthToken(): Promise<string | undefined> {
  const cookieStore = await cookies();
  return cookieStore.get(platformCookieName())?.value;
}

/**
 * Builds a session from a (confirmed) token payload. A token without an
 * `organisationId` is rejected: a Lab is fully tenant-bound, and the platform
 * would book calls to nobody. Empty or non-uuid means REJECT, never default.
 */
export function sessionFromPayload(payload: JwtPayload): PlatformSession | null {
  if (payload.type !== "access") return null;

  const organisationId =
    typeof payload.organisationId === "string" ? payload.organisationId.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organisationId)) {
    return null;
  }

  const organisationName =
    typeof payload.organisationName === "string" && payload.organisationName.trim()
      ? payload.organisationName.trim()
      : undefined;

  return {
    userId: String(payload.userId ?? ""),
    email: String(payload.email ?? ""),
    name: String(payload.name ?? ""),
    role: String(payload.role ?? "member"),
    organisationId,
    organisationSlug:
      typeof payload.organisationSlug === "string"
        ? payload.organisationSlug
        : organisationId,
    ...(organisationName ? { organisationName } : {}),
  };
}

// ---------------------------------------------------------------------------
// Mode 2: local verification (CI, E2E, local development)
// ---------------------------------------------------------------------------

function verifyLocally(token: string, secret: string): PlatformSession | null {
  try {
    const payload = jwt.verify(token, secret, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as JwtPayload;
    return sessionFromPayload(payload);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Mode 1: ask the Suite (introspection)
// ---------------------------------------------------------------------------

interface CacheEntry {
  session: PlatformSession | null;
  validUntil: number;
}

const introspectionCache = new Map<string, CacheEntry>();

function cachePut(key: string, session: PlatformSession | null): void {
  if (introspectionCache.size >= INTROSPECTION_CACHE_MAX) {
    const oldest = introspectionCache.keys().next().value;
    if (oldest !== undefined) introspectionCache.delete(oldest);
  }
  introspectionCache.set(key, {
    session,
    validUntil: Date.now() + INTROSPECTION_CACHE_TTL_MS,
  });
}

/**
 * What the Suite said about a token (Dev #496). `signed-out` is a clear
 * answer (401, 403, foreign user, broken token); `unavailable` means the
 * Suite could not be asked (5xx, rate limit, network error, no Suite
 * configured). Callers never treat `unavailable` as signed out: no login
 * redirect (the Suite login is down too) and no 401.
 */
export type SessionState =
  | { state: "ok"; session: PlatformSession }
  | { state: "signed-out"; reason: SignedOutReason }
  | { state: "unavailable" };

/**
 * Why nobody is signed in, for a Lab's own log line only (never shown, never
 * a different answer): no token at all, the Suite refused it (401/403), or
 * the token itself did not hold (broken, expired, foreign user).
 */
export type SignedOutReason = "no_token" | "rejected" | "invalid";

const SIGNED_OUT: SessionState = { state: "signed-out", reason: "invalid" };
const REJECTED: SessionState = { state: "signed-out", reason: "rejected" };
const NO_TOKEN: SessionState = { state: "signed-out", reason: "no_token" };
const UNAVAILABLE: SessionState = { state: "unavailable" };

function fromSession(session: PlatformSession | null): SessionState {
  return session ? { state: "ok", session } : SIGNED_OUT;
}

/** Thrown by `requireSession` when the Suite could not be asked; the error pages offer "try again". */
export class SessionUnavailableError extends Error {
  constructor() {
    super("The Suite could not be asked about this session; try again later.");
    this.name = "SessionUnavailableError";
  }
}

/** Exported for the unit test; takes a fetch so no network is needed. */
export async function introspect(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PlatformSession | null> {
  const result = await introspectState(token, fetchImpl);
  return result.state === "ok" ? result.session : null;
}

/** Like `introspect`, but says whether the Suite was unavailable. */
export async function introspectState(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionState> {
  const key = createHash("sha256").update(token).digest("hex");
  const hit = introspectionCache.get(key);
  if (hit && hit.validUntil > Date.now()) return fromSession(hit.session);
  if (hit) introspectionCache.delete(key);

  const suite = platformUrl();
  if (!suite) return UNAVAILABLE; // no Suite configured and no local secret: nobody can be confirmed

  let res: Response;
  try {
    res = await fetchImpl(`${suite}/api/auth/me`, {
      headers: { cookie: `${platformCookieName()}=${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS),
    });
  } catch {
    return UNAVAILABLE; // network error: not cached, next request tries again
  }

  if (res.ok) {
    let session: PlatformSession | null = null;
    try {
      const body = (await res.json()) as {
        user?: { id?: string; email?: string; name?: string };
        organisation?: { id?: unknown; name?: unknown } | null;
      };
      const decoded = jwt.decode(token);
      if (body.user?.id && decoded && typeof decoded === "object") {
        const candidate = sessionFromPayload(decoded as JwtPayload);
        if (candidate && candidate.userId === body.user.id) {
          const org = body.organisation;
          const organisationName =
            org && org.id === candidate.organisationId && typeof org.name === "string" && org.name.trim()
              ? org.name.trim()
              : candidate.organisationName;
          session = {
            ...candidate,
            email: body.user.email ?? candidate.email,
            name: body.user.name ?? candidate.name,
            ...(organisationName ? { organisationName } : {}),
          };
        }
      }
    } catch {
      session = null;
    }
    cachePut(key, session);
    return fromSession(session);
  }

  // A clear rejection (401 signed out, 403 organisation blocked) may be
  // cached; 5xx and rate limits are not.
  if (res.status === 401 || res.status === 403) {
    cachePut(key, null);
    return REJECTED;
  }
  return UNAVAILABLE;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The signed-in session, or `null` when there is none (or the Suite could not be asked). */
export async function getSession(): Promise<PlatformSession | null> {
  const result = await getSessionState();
  return result.state === "ok" ? result.session : null;
}

/** Like `getSession`, but says whether the Suite was unavailable. */
export async function getSessionState(): Promise<SessionState> {
  const token = await getAuthToken();
  if (!token) return NO_TOKEN;

  const secret = localJwtSecret();
  if (secret) return fromSession(verifyLocally(token, secret));
  return introspectState(token);
}

/**
 * A Suite access token handed over as a value (docs/FRAME.md 7c, registered
 * bearer verifiers): exactly the check of the cookie, same mode, same issuer
 * and audience, same introspection. Expired, revoked or foreign = `null`.
 */
export async function verifySuiteToken(token: string): Promise<PlatformSession | null> {
  const result = await verifySuiteTokenState(token);
  return result.state === "ok" ? result.session : null;
}

/** Like `verifySuiteToken`, but says whether the Suite was unavailable. */
export async function verifySuiteTokenState(token: string): Promise<SessionState> {
  const clean = token.trim();
  if (clean === "") return NO_TOKEN;
  const secret = localJwtSecret();
  if (secret) return fromSession(verifyLocally(clean, secret));
  return introspectState(clean);
}

/** The issuer and audience a Suite access token carries (read before routing, never trusted). */
export const SUITE_TOKEN_ISSUER = JWT_ISSUER;
export const SUITE_TOKEN_AUDIENCE = JWT_AUDIENCE;

/** Tests only. */
export function __clearIntrospectionCacheForTests(): void {
  introspectionCache.clear();
}

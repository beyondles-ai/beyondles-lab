import { createHash } from "node:crypto";

import type { Scope } from "@/lib/scopes";

/**
 * Registered bearer verifiers (docs/FRAME.md 7c, check 35h).
 *
 * A Lab may accept Bearer tokens that are neither its own keys nor platform
 * on-behalf tokens, but only through the two verifiers built here:
 *
 *  - `oauthDoorVerifier`: an ACCESS token of the Lab's own OAuth door, built
 *    with the shared module `oauth-door` (`createOAuthDoor`). Chosen by the
 *    door's token prefixes (`<access>_<64 hex>`, `<refresh>_<64 hex>`);
 *    verified by the door's own `verifyBearer` (hash lookup in this Lab's
 *    store, kind ACCESS, not revoked, not expired).
 *  - `suiteSessionVerifier`: a Suite access token handed over as Bearer.
 *    Chosen by its unverified `iss`/`aud`/`type` (routing only); verified with
 *    exactly the cookie check of `src/lib/auth.ts`.
 *
 * The Lab registers them in `src/lib/bearer-verifiers.ts` (Lab-owned, a list
 * of factory calls, nothing inline). Every token is routed to AT MOST ONE
 * verifier by that property; never trial and error. The result is only a
 * person, an organisation and a token id: release gate, rate limit, the
 * person's access, the organisation mirror and every scope check run in
 * `src/lib/api-auth.ts` and `src/server/machine-door.ts` as for a USER key.
 */

export type BearerDoor = "v1" | "mcp";

/** The subset of a shared oauth-door `BearerVerdict` the frame reads. */
export type OAuthDoorVerdict =
  | {
      ok: true;
      grant: { organisationId: string; userId: string };
      tokenId: string;
      clientId: string;
      issuedAt: Date;
    }
  | { ok: false; reason: string };

/** The subset of a shared `OAuthDoor` the frame uses. */
export interface OAuthDoorLike {
  settings(): { tokenPrefixes: { access: string; refresh: string } };
  verifyBearer(input: string): Promise<OAuthDoorVerdict>;
  unauthorized(options?: { tokenPresented?: boolean }): Response;
}

export interface VerifiedBearer {
  organisationId: string;
  userId: string;
  tokenId: string;
  clientId: string | null;
  issuedAt: Date;
  /**
   * The organisation's name when the verified check carried it (the Suite's
   * answer for a Suite token); never read from an unverified token. Used
   * only to name a new or still unnamed organisation mirror row.
   */
  organisationName?: string | null;
}

export type BearerOutcome =
  | { ok: true; verified: VerifiedBearer }
  | { ok: false; reason: "invalid" | "not_configured" | "unavailable"; challenge: string };

export interface BearerVerifier {
  readonly kind: "oauth-door" | "suite-session";
  readonly name: string;
  readonly doors: readonly BearerDoor[];
  readonly scopes: readonly Scope[];
  /** Routing only: does this token carry this verifier's property? */
  matches(token: string): boolean;
  verify(token: string): Promise<BearerOutcome>;
  /**
   * The `WWW-Authenticate` value for a request that carries no credential at
   * all, so a program (an MCP client) finds the Lab's sign-in through
   * `resource_metadata`. Only the OAuth door has one.
   */
  noTokenChallenge?(): string | null;
  /**
   * The `WWW-Authenticate` value for a token of this verifier that is refused
   * after it verified (person gone, access withdrawn, no organisation). Only
   * the OAuth door has one; it carries `resource_metadata`.
   */
  refusedTokenChallenge?(): string;
}

interface Common {
  /** Short name for logs and the key id (`<name>:<token id>`): lower case, digits, `-`. */
  name: string;
  /** The doors that accept it. `mcp` needs `v1` too (the tool door calls `/api/v1`). */
  doors: readonly BearerDoor[];
  /** What a verified token may do; every function still checks its own scopes. Never `*`. */
  scopes: readonly Scope[];
}

const INVALID_CHALLENGE = 'Bearer error="invalid_token"';
const HEX64 = "[0-9a-f]{64}";

export function oauthDoorVerifier(options: Common & { door: OAuthDoorLike }): BearerVerifier {
  const { door } = options;
  function prefixes(): { access: string; refresh: string } | null {
    try {
      return door.settings().tokenPrefixes;
    } catch {
      return null;
    }
  }
  function challenge(): string {
    try {
      return door.unauthorized({ tokenPresented: true }).headers.get("WWW-Authenticate") ?? INVALID_CHALLENGE;
    } catch {
      return INVALID_CHALLENGE;
    }
  }
  return Object.freeze({
    kind: "oauth-door" as const,
    name: options.name,
    doors: Object.freeze([...options.doors]),
    scopes: Object.freeze([...options.scopes]),
    matches(token: string): boolean {
      const p = prefixes();
      if (!p) return false;
      return new RegExp(`^(?:${p.access}|${p.refresh})_${HEX64}$`).test(token);
    },
    noTokenChallenge(): string | null {
      try {
        return door.unauthorized({ tokenPresented: false }).headers.get("WWW-Authenticate");
      } catch {
        return null;
      }
    },
    refusedTokenChallenge(): string {
      return challenge();
    },
    async verify(token: string): Promise<BearerOutcome> {
      let verdict: OAuthDoorVerdict;
      try {
        verdict = await door.verifyBearer(token);
      } catch (error) {
        console.error(`[bearer-door] ${options.name}: the OAuth door is not configured:`, error instanceof Error ? error.name : typeof error);
        return { ok: false, reason: "not_configured", challenge: INVALID_CHALLENGE };
      }
      if (!verdict.ok) return { ok: false, reason: "invalid", challenge: challenge() };
      return {
        ok: true,
        verified: {
          organisationId: verdict.grant.organisationId,
          userId: verdict.grant.userId,
          tokenId: verdict.tokenId,
          clientId: verdict.clientId,
          issuedAt: verdict.issuedAt,
        },
      };
    },
  });
}

const SUITE_ISSUER = "company-brain";
const SUITE_AUDIENCE = "brain-app";

function payloadOf(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1] ?? "")) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Routing property of a Suite access token (unverified; the check comes after). */
export function looksLikeSuiteToken(token: string): boolean {
  const payload = payloadOf(token);
  if (!payload) return false;
  const aud = payload["aud"];
  const audiences = Array.isArray(aud) ? aud : [aud];
  return payload["iss"] === SUITE_ISSUER && audiences.includes(SUITE_AUDIENCE) && payload["type"] === "access";
}

export function suiteSessionVerifier(options: Common): BearerVerifier {
  return Object.freeze({
    kind: "suite-session" as const,
    name: options.name,
    doors: Object.freeze([...options.doors]),
    scopes: Object.freeze([...options.scopes]),
    matches: looksLikeSuiteToken,
    async verify(token: string): Promise<BearerOutcome> {
      const { verifySuiteTokenState } = await import("@/lib/auth");
      const result = await verifySuiteTokenState(token);
      if (result.state === "unavailable") return { ok: false, reason: "unavailable", challenge: INVALID_CHALLENGE };
      const session = result.state === "ok" ? result.session : null;
      if (!session || !session.userId) return { ok: false, reason: "invalid", challenge: INVALID_CHALLENGE };
      const iat = payloadOf(token)?.["iat"];
      return {
        ok: true,
        verified: {
          organisationId: session.organisationId,
          userId: session.userId,
          tokenId: createHash("sha256").update(token).digest("hex").slice(0, 32),
          clientId: null,
          issuedAt: new Date(typeof iat === "number" ? iat * 1000 : 0),
          organisationName: session.organisationName ?? null,
        },
      };
    },
  });
}

const NAME = /^[a-z][a-z0-9-]{1,31}$/;

/** What is wrong with a registration; empty = fine. Run by a frame test in every Lab. */
export function verifierProblems(list: readonly BearerVerifier[]): string[] {
  const out: string[] = [];
  const names = new Set<string>();
  const kinds = new Set<string>();
  for (const v of list) {
    if (v.kind !== "oauth-door" && v.kind !== "suite-session") out.push(`${v.name}: unknown verifier kind`);
    if (!NAME.test(v.name)) out.push(`${v.name}: name must match ${NAME}`);
    if (names.has(v.name)) out.push(`${v.name}: name used twice`);
    names.add(v.name);
    if (kinds.has(v.kind)) out.push(`${v.name}: a second ${v.kind} verifier (one per kind, so a token has one owner)`);
    kinds.add(v.kind);
    if (v.doors.length === 0) out.push(`${v.name}: no door`);
    if (v.doors.includes("mcp") && !v.doors.includes("v1")) out.push(`${v.name}: mcp needs v1 (the tool door calls /api/v1)`);
    if ((v.scopes as readonly string[]).includes("*")) out.push(`${v.name}: scope "*" is not allowed; list the scopes`);
  }
  return out;
}

/**
 * The discovery challenge (`WWW-Authenticate: Bearer resource_metadata=...`)
 * of the first registered OAuth door that serves `door`, or null. Only the
 * public metadata address; a Lab without such a door gets null.
 */
export function discoveryChallenge(list: readonly BearerVerifier[], door: BearerDoor): string | null {
  for (const verifier of list) {
    if (!verifier.doors.includes(door) || !verifier.noTokenChallenge) continue;
    const value = verifier.noTokenChallenge();
    if (value) return value;
  }
  return null;
}

/** The one verifier whose property the token carries, or null. Two = a registration error. */
export function selectVerifier(token: string, list: readonly BearerVerifier[]): BearerVerifier | null {
  const hits = list.filter((v) => v.matches(token));
  if (hits.length > 1) throw new Error("[bearer-door] a token matches two registered verifiers; fix src/lib/bearer-verifiers.ts");
  return hits[0] ?? null;
}

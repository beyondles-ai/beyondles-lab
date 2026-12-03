import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/**
 * Round 9: a live token of a registered OAuth door that is still refused
 * (the person left the organisation, the person's access was withdrawn after
 * the token was issued, the token names no usable organisation, or the door
 * is not registered for this route) answers 401 with its machine code AND
 * `WWW-Authenticate: Bearer resource_metadata="...", error="invalid_token"`,
 * so an agent finds where to sign in again. Route level, on /api/v1 and
 * /api/mcp. A Lab without an OAuth door answers exactly as before.
 */

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  verifiers: [] as unknown[],
  access: { ok: false, reason: "PERSON_GONE" } as { ok: boolean; reason?: string },
  grantOrg: "11111111-1111-4111-8111-111111111111",
}));

vi.mock("@/lib/db", () => ({ db: { apiKey: { findUnique: vi.fn(async () => null), update: vi.fn() } } }));
vi.mock("@/lib/bearer-verifiers", () => ({
  get BEARER_VERIFIERS() {
    return h.verifiers;
  },
}));
vi.mock("@/lib/tool-door/release-gate", () => ({ checkLabReleased: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/lib/rbac", () => ({ ensureOrganisationById: vi.fn(async () => undefined) }));
vi.mock("@/lib/platform/access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/platform/access")>();
  return {
    ...original,
    localFallbackAllowed: () => true,
    getApiKeyAccessContext: vi.fn(async (input: { organisationId: string; createdByUserId: string }) =>
      h.access.ok
        ? { ok: true, context: { userId: input.createdByUserId, organisationId: input.organisationId } }
        : { ok: false, reason: h.access.reason },
    ),
  };
});

import { GET } from "@/app/api/v1/notes/route";
import { POST as MCP } from "@/app/api/mcp/route";
import { oauthDoorVerifier, type OAuthDoorLike } from "@/lib/bearer-door";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const METADATA = "https://lab.test/.well-known/oauth-protected-resource";
const INVALID = `Bearer resource_metadata="${METADATA}", error="invalid_token"`;
const USER = "33333333-3333-4333-8333-333333333333";
const live = `xla_${"a".repeat(64)}`;

function door(): OAuthDoorLike {
  return {
    settings: () => ({ tokenPrefixes: { access: "xla", refresh: "xlr" } }),
    unauthorized: (options?: { tokenPresented?: boolean }) =>
      new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": options?.tokenPresented ? INVALID : `Bearer resource_metadata="${METADATA}"`,
        },
      }),
    verifyBearer: async () => ({
      ok: true,
      grant: { organisationId: h.grantOrg, userId: USER },
      tokenId: "t1",
      clientId: "c1",
      issuedAt: new Date(),
    }),
  };
}

function v1(): Request {
  return new Request("https://lab.test/api/v1/notes", { headers: { authorization: `Bearer ${live}` } });
}

function mcp(): NextRequest {
  return new Request("https://lab.test/api/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${live}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }) as unknown as NextRequest;
}

afterEach(() => {
  h.verifiers = [];
  h.access = { ok: false, reason: "PERSON_GONE" };
  h.grantOrg = "11111111-1111-4111-8111-111111111111";
  __resetRateLimitForTests();
});

const CASES: { name: string; setup: () => void; code: string }[] = [
  { name: "person gone", setup: () => (h.access = { ok: false, reason: "PERSON_GONE" }), code: "person_gone" },
  { name: "access withdrawn", setup: () => (h.access = { ok: false, reason: "KEY_REVOKED" }), code: "unauthorized" },
  { name: "no usable organisation", setup: () => (h.grantOrg = "not-an-organisation"), code: "unauthorized" },
];

describe("/api/v1: every 401 of a live OAuth door token points to the sign-in (round 9)", () => {
  for (const c of CASES) {
    it(`${c.name}: 401, machine code ${c.code}, resource_metadata challenge`, async () => {
      h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1", "mcp"], scopes: ["read"] })];
      c.setup();
      const res = await GET(v1());
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(INVALID);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe(c.code);
    });
  }
});

describe("/api/mcp: every 401 of a live OAuth door token points to the sign-in (round 9)", () => {
  for (const c of CASES) {
    it(`${c.name}: 401 with resource_metadata, readable by a browser client`, async () => {
      h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1", "mcp"], scopes: ["read"] })];
      c.setup();
      const res = await MCP(mcp());
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(INVALID);
      expect(res.headers.get("access-control-expose-headers")).toBe("WWW-Authenticate");
      // The MCP door's contract is unchanged: JSON-RPC -32001 for every 401.
      const body = (await res.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32001);
    });
  }

  it("a door token at a door its verifier is not registered for: no door serves it, so no metadata to point to", async () => {
    // The same verifier, registered for v1 only: /api/mcp has no door, so no metadata to point to.
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1"], scopes: ["read"] })];
    const res = await MCP(mcp());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  });
});

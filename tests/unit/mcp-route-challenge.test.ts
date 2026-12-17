import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/**
 * `POST /api/mcp` at route level (round 6, item a): an MCP client finds the
 * Lab's sign-in through `WWW-Authenticate: Bearer resource_metadata="..."`
 * (RFC 9728, section 5.1) on EVERY 401 of the route, when the Lab registered
 * an OAuth door for the mcp door (src/lib/bearer-verifiers.ts). A browser
 * client may read the header (`Access-Control-Expose-Headers`). A Lab without
 * such a door answers exactly as before: no challenge header.
 */

const h = vi.hoisted(() => ({ verifiers: [] as unknown[] }));

vi.mock("@/lib/db", () => ({ db: { apiKey: { findUnique: vi.fn(async () => null), update: vi.fn() } } }));
vi.mock("@/lib/bearer-verifiers", () => ({
  get BEARER_VERIFIERS() {
    return h.verifiers;
  },
}));

import { POST } from "@/app/api/mcp/route";
import { oauthDoorVerifier, type OAuthDoorLike } from "@/lib/bearer-door";
import { API_KEY_PREFIX } from "@/lib/lab";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const METADATA = "https://lab.test/.well-known/oauth-protected-resource";
const DISCOVERY = `Bearer resource_metadata="${METADATA}"`;
const INVALID = `Bearer resource_metadata="${METADATA}", error="invalid_token"`;

function door(): OAuthDoorLike {
  return {
    settings: () => ({ tokenPrefixes: { access: "xla", refresh: "xlr" } }),
    unauthorized: (options?: { tokenPresented?: boolean }) =>
      new Response(null, { status: 401, headers: { "WWW-Authenticate": options?.tokenPresented ? INVALID : DISCOVERY } }),
    verifyBearer: async () => ({ ok: false, reason: "unknown" }),
  };
}

function rpc(headers: Record<string, string> = {}): NextRequest {
  return new Request("https://lab.test/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }) as unknown as NextRequest;
}

afterEach(() => {
  h.verifiers = [];
  __resetRateLimitForTests();
});

describe("/api/mcp: the OAuth discovery challenge on a 401 (round 6, item a)", () => {
  it("no credential: 401 with resource_metadata, readable by a browser client", async () => {
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1", "mcp"], scopes: ["read"] })];
    const res = await POST(rpc());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(DISCOVERY);
    expect(res.headers.get("access-control-expose-headers")).toBe("WWW-Authenticate");
    const body = (await res.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32001);
    // The challenge carries the public metadata address only, nothing internal.
    expect(JSON.stringify(body)).not.toMatch(/stack|prisma|verifier|oauth:/i);
  });

  it("an invalid door token: 401 with resource_metadata and error=invalid_token", async () => {
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1", "mcp"], scopes: ["read"] })];
    const res = await POST(rpc({ authorization: `Bearer xla_${"0".repeat(64)}` }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(INVALID);
    expect(res.headers.get("access-control-expose-headers")).toBe("WWW-Authenticate");
  });

  it("an invalid Lab key or an unknown bearer: 401 that still points to the sign-in", async () => {
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1", "mcp"], scopes: ["read"] })];
    for (const headers of <Record<string, string>[]>[
      { "x-api-key": `${API_KEY_PREFIX}${"a".repeat(40)}` },
      { "x-api-key": "zz_unknown" },
      { authorization: "Bearer something-else" },
    ]) {
      const res = await POST(rpc(headers));
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.headers.get("www-authenticate"), JSON.stringify(headers)).toBe(DISCOVERY);
    }
  });

  it("a door registered for /api/v1 only gives /api/mcp no challenge", async () => {
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: door(), doors: ["v1"], scopes: ["read"] })];
    const res = await POST(rpc());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  it("a Lab without a verifier answers as before: 401, no challenge, no expose header", async () => {
    for (const headers of <Record<string, string>[]>[{}, { "x-api-key": "zz_unknown" }]) {
      const res = await POST(rpc(headers));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(res.headers.get("access-control-expose-headers")).toBeNull();
    }
  });
});

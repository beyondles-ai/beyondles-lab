import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Embed pages (round 6, docs/FRAME.md 7c): a public page that the Lab's
 * customers frame in their own websites gets
 * `Content-Security-Policy: frame-ancestors <the page's allowed origins>`,
 * looked up per page through `/api/embed-policy` (src/lib/embed-policy.ts,
 * Lab-owned) and validated by src/lib/embed-framing.ts. Never a wildcard,
 * never on a page that is not an embed entry, never on a signed-in page.
 */

const h = vi.hoisted(() => ({
  policy: null as unknown,
  throws: false,
}));

vi.mock("@/lib/public-paths", () => ({
  LAB_PUBLIC_PATHS: [
    { path: "/embed", reason: "chat window framed on customer sites", embed: true },
    { path: "/share", reason: "read-only share page" },
  ],
}));
vi.mock("@/lib/embed-policy", () => ({
  embedPolicyFor: async () => {
    if (h.throws) throw new Error("database down");
    return h.policy;
  },
}));

import { GET as policyRoute } from "@/app/api/embed-policy/route";
import { EMBED_LOCALE_HEADER, frameAncestorsHeader, frameOrigins, framePolicy } from "@/lib/embed-framing";
import { __clearEmbedCacheForTests, middleware } from "@/middleware";
import { publicPathFindings } from "../../scripts/support/lab-extensions.mjs";

const SELF = "http://self.test";

let fetchMock: ReturnType<typeof vi.fn>;
let answer: () => Response;

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://examplelab.test");
  vi.stubEnv("MCP_SELF_BASE_URL", SELF);
  __clearEmbedCacheForTests();
  answer = () => Response.json({ frameAncestors: ["https://shop.example"], locale: "de" });
  fetchMock = vi.fn(async () => answer());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  h.policy = null;
  h.throws = false;
});

function forwarded(response: Response, name: string): string | null {
  return response.headers.get(`x-middleware-request-${name}`);
}

describe("embed-framing: the validation no Lab data can change", () => {
  it("keeps plain origins only, lower case, without a slash, each once", () => {
    expect(
      frameOrigins([
        "https://Shop.Example.com/",
        "https://shop.example.com",
        "http://localhost:3000",
        "https://a.example:8443",
        "*",
        "https://*.example.com",
        "'self'",
        "'none'",
        "data:",
        "javascript:alert(1)",
        "https://a.example/path",
        "a.example",
        "https://a.example; script-src *",
        "https://a.example https://b.example",
        42,
        null,
      ]),
    ).toEqual(["https://shop.example.com", "http://localhost:3000", "https://a.example:8443"]);
    expect(frameOrigins("https://a.example")).toEqual([]);
    expect(frameOrigins(Array.from({ length: 80 }, (_, i) => `https://s${i}.example`))).toHaveLength(50);
  });

  it("the header is the valid origins or 'self', never a wildcard", () => {
    expect(frameAncestorsHeader(["https://a.example", "*"])).toBe("frame-ancestors https://a.example");
    expect(frameAncestorsHeader([])).toBe("frame-ancestors 'self'");
    expect(frameAncestorsHeader(["*", "https://*.x.example"])).toBe("frame-ancestors 'self'");
    expect(framePolicy({ allowedOrigins: ["https://a.example"], locale: "fr" })).toEqual({ frameAncestors: ["https://a.example"], locale: null });
    expect(framePolicy("nonsense")).toEqual({ frameAncestors: [], locale: null });
  });
});

describe("middleware on an embed page", () => {
  it("sends the page's own origins and its language", async () => {
    const res = await middleware(new NextRequest("https://examplelab.test/embed/abc"));
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors https://shop.example");
    expect(forwarded(res, EMBED_LOCALE_HEADER)).toBe("de");
    expect(res.headers.get("location")).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(`${SELF}/api/embed-policy?path=%2Fembed%2Fabc`, expect.anything());
    // Remembered: the second visit does not ask again.
    await middleware(new NextRequest("https://examplelab.test/embed/abc"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a wildcard in the answer is dropped; a client's language header never passes", async () => {
    answer = () => Response.json({ frameAncestors: ["*", "https://*.shop.example"], locale: null });
    const res = await middleware(
      new NextRequest("https://examplelab.test/embed/wild", { headers: { [EMBED_LOCALE_HEADER]: "en" } }),
    );
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(forwarded(res, EMBED_LOCALE_HEADER)).toBeNull();
  });

  it("a framed page never sees the Suite session: its cookies are removed, the Lab's own stay", async () => {
    const res = await middleware(
      new NextRequest("https://examplelab.test/embed/abc", {
        headers: { cookie: "platform-auth-token=t; visitor=v1; platform-refresh-token=r; platform-session-hint=1" },
      }),
    );
    const cookie = forwarded(res, "cookie") ?? "";
    expect(cookie).toContain("visitor=v1");
    expect(cookie).not.toMatch(/platform-auth-token|platform-refresh-token|platform-session-hint/);
    const only = await middleware(new NextRequest("https://examplelab.test/embed/abc", { headers: { cookie: "platform-auth-token=t" } }));
    expect(forwarded(only, "cookie")).toBeNull();
  });

  it("a failed lookup is 'self' only and is asked again next time", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("down");
    });
    for (let i = 0; i < 2; i += 1) {
      const res = await middleware(new NextRequest("https://examplelab.test/embed/down"));
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answer = () => new Response("no", { status: 503 });
    fetchMock.mockImplementation(async () => answer());
    const res = await middleware(new NextRequest("https://examplelab.test/embed/down"));
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  });

  it("no framing header and no lookup anywhere else: a plain public page, a signed-in page, a POST", async () => {
    const share = await middleware(new NextRequest("https://examplelab.test/share/x"));
    const signedIn = await middleware(
      new NextRequest("https://examplelab.test/embed-settings", {
        headers: { cookie: "platform-auth-token=t", [EMBED_LOCALE_HEADER]: "de" },
      }),
    );
    const post = await middleware(new NextRequest("https://examplelab.test/embed/abc", { method: "POST" }));
    for (const res of [share, signedIn, post]) expect(res.headers.get("content-security-policy")).toBeNull();
    expect(forwarded(signedIn, EMBED_LOCALE_HEADER)).toBeNull();
    expect(forwarded(share, EMBED_LOCALE_HEADER)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a page outside the embed entry without a cookie still goes to the Suite login", async () => {
    const res = await middleware(new NextRequest("https://examplelab.test/notes"));
    expect(res.headers.get("location")).toContain("https://suite.test/login");
    expect(res.headers.get("content-security-policy")).toBeNull();
  });
});

describe("GET /api/embed-policy", () => {
  async function ask(path: string): Promise<Response> {
    return policyRoute(new Request(`https://examplelab.test/api/embed-policy?path=${encodeURIComponent(path)}`));
  }

  it("answers the validated policy of an embed page", async () => {
    h.policy = { allowedOrigins: ["https://A.example/", "*", "'self'"], locale: "en" };
    const res = await ask("/embed/abc");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ frameAncestors: ["https://a.example"], locale: "en" });
  });

  it("an unknown object is an empty list; a failing lookup is 503", async () => {
    expect(await (await ask("/embed/none")).json()).toEqual({ frameAncestors: [], locale: null });
    h.throws = true;
    const res = await ask("/embed/abc");
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("database");
  });

  it("refuses every path that is not an embed page (404)", async () => {
    h.policy = { allowedOrigins: ["https://a.example"] };
    for (const path of ["/notes", "/settings", "/share/x", "/embedx", "/embed//x", "/embed/../settings", "embed/x", "/api/v1/notes"]) {
      expect((await ask(path)).status, path).toBe(404);
    }
  });
});

describe("check 35c: embed entries", () => {
  const rel = "src/lib/public-paths.ts";
  const file = (entries: string) => [{ rel, text: `export const LAB_PUBLIC_PATHS = [${entries}];` }];

  it("passes an embed page", () => {
    expect(publicPathFindings(file('{ path: "/embed", reason: "chat window on customer sites", embed: true }'))).toEqual([]);
  });

  it("fails embed: false, embed with methods, and embed under /api", () => {
    expect(publicPathFindings(file('{ path: "/embed", reason: "x", embed: false }'))).toHaveLength(1);
    expect(
      publicPathFindings(file('{ path: "/embed", reason: "x", methods: ["POST"], rewriteTo: "/api/public/embed", embed: true }')),
    ).toHaveLength(1);
    expect(publicPathFindings(file('{ path: "/api/public/embed", reason: "x", embed: true }'))).toHaveLength(1);
    expect(publicPathFindings(file('{ path: "/api/embed-policy", reason: "x" }'))).toHaveLength(1);
  });
});

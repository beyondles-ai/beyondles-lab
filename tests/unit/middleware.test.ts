import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { isPublicPath, middleware } from "@/middleware";

/**
 * The upstream sign-in check: a missing cookie goes to the Suite login with
 * the page as callbackUrl; a present cookie passes the page on to the server
 * (`x-lab-pathname`), so `rbac.requireSession` can keep it when the token
 * turns out to be expired.
 */

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://examplelab.test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function forwarded(response: Response, name: string): string | null {
  return response.headers.get(`x-middleware-request-${name}`);
}

describe("middleware", () => {
  it("without a cookie: Suite login with the page as callbackUrl", async () => {
    const response = await middleware(new NextRequest("https://examplelab.test/notes/abc"));
    expect(response.headers.get("location")).toBe(
      "https://suite.test/login?callbackUrl=https%3A%2F%2Fexamplelab.test%2Fnotes%2Fabc",
    );
  });

  it("without a cookie: the callbackUrl keeps the query string (#496)", async () => {
    const response = await middleware(new NextRequest("https://examplelab.test/notes/abc?tab=shared&x=1"));
    expect(response.headers.get("location")).toBe(
      `https://suite.test/login?callbackUrl=${encodeURIComponent("https://examplelab.test/notes/abc?tab=shared&x=1")}`,
    );
  });

  it("without a cookie: an over-long return address falls back to the home page (#496)", async () => {
    const response = await middleware(new NextRequest(`https://examplelab.test/notes?q=${"a".repeat(2100)}`));
    expect(response.headers.get("location")).toBe(
      `https://suite.test/login?callbackUrl=${encodeURIComponent("https://examplelab.test/")}`,
    );
  });

  it("with a cookie: passes the page and its query on as x-lab-pathname", async () => {
    const request = new NextRequest("https://examplelab.test/notes/abc?tab=shared", {
      headers: { cookie: "platform-auth-token=t" },
    });
    const response = await middleware(request);
    expect(response.headers.get("location")).toBeNull();
    expect(forwarded(response, "x-lab-pathname")).toBe("/notes/abc?tab=shared");
  });

  it("a client-sent x-lab-pathname is overwritten", async () => {
    const request = new NextRequest("https://examplelab.test/notes", {
      headers: { cookie: "platform-auth-token=t", "x-lab-pathname": "//evil.test" },
    });
    expect(forwarded(await middleware(request), "x-lab-pathname")).toBe("/notes");
  });

  it("public paths match whole segments only", async () => {
    expect(isPublicPath("/api/v1/notes")).toBe(true);
    expect(isPublicPath("/api/v1")).toBe(true);
    expect(isPublicPath("/api/health")).toBe(true);
    expect(isPublicPath("/api/platform/export")).toBe(true);
    expect(isPublicPath("/favicon.ico")).toBe(true);
    expect(isPublicPath("/api/v1x")).toBe(false);
    expect(isPublicPath("/api/healthx")).toBe(false);
    expect(isPublicPath("/api/platformx")).toBe(false);
    expect(isPublicPath("/icon.pngx")).toBe(false);
  });

  it("a look-alike of a public path still needs the Suite cookie", async () => {
    const response = await middleware(new NextRequest("https://examplelab.test/api/v1x"));
    expect(response.headers.get("location")).toMatch(/^https:\/\/suite\.test\/login\?callbackUrl=/);
  });

  it("without NEXT_PUBLIC_APP_URL: 503, never the address the request came in on", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    const response = await middleware(
      new NextRequest("https://examplelab.test/notes", { headers: { host: "evil.test", "x-forwarded-host": "evil.test" } }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
  });

  it("lets the notification bell's routes through without a cookie (the route answers 401 itself)", async () => {
    const response = await middleware(new NextRequest("https://examplelab.test/api/platform-notifications/unread-count"));
    expect(response.headers.get("location")).toBeNull();
    expect(response.status).toBe(200);
  });
});

describe("middleware: Lab entries with a method and a rewrite (check 35c)", () => {
  it("rewrites a cookie-less POST on a listed path and still sends a GET to the login", async () => {
    vi.resetModules();
    vi.doMock("@/lib/public-paths", () => ({
      LAB_PUBLIC_PATHS: [
        { path: "/unsubscribe", reason: "one-click unsubscribe", methods: ["POST"], rewriteTo: "/api/public/unsubscribe" },
        { path: "/share-target", reason: "shared post", methods: ["POST"] },
      ],
    }));
    const mod = await import("@/middleware");
    const post = await mod.middleware(new NextRequest("https://examplelab.test/unsubscribe/tok", { method: "POST" }));
    expect(post.headers.get("x-middleware-rewrite")).toBe("https://examplelab.test/api/public/unsubscribe/tok");
    const share = await mod.middleware(new NextRequest("https://examplelab.test/share-target", { method: "POST" }));
    expect(share.headers.get("location")).toBeNull();
    const get = await mod.middleware(new NextRequest("https://examplelab.test/unsubscribe/tok"));
    expect(get.headers.get("location")).toContain("https://suite.test/login");
    vi.doUnmock("@/lib/public-paths");
    vi.resetModules();
  });

  it("the bare /api/platform-notifications path is not public (only paths below it are)", async () => {
    expect(isPublicPath("/api/platform-notifications")).toBe(false);
    expect(isPublicPath("/api/platform-notifications/unread")).toBe(true);
  });
});

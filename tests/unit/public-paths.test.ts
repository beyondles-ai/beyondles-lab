import { describe, expect, it } from "vitest";
import { FRAME_PUBLIC_PATHS, isPublicPath, matchesPublicPath } from "@/lib/public-paths-rules";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";

describe("public paths (Dev #496, item 5)", () => {
  it("matches whole path segments only", () => {
    expect(matchesPublicPath("/share", "/share")).toBe(true);
    expect(matchesPublicPath("/share/abc", "/share")).toBe(true);
    expect(matchesPublicPath("/sharex", "/share")).toBe(false);
    expect(matchesPublicPath("/share/abc", "/share/")).toBe(true);
  });

  it("keeps the frame list and adds the Lab list", () => {
    expect(FRAME_PUBLIC_PATHS).toContain("/api/v1");
    expect(isPublicPath("/api/health", [])).toBe(true);
    expect(isPublicPath("/share/abc", [{ path: "/share", reason: "public share page" }])).toBe(true);
    expect(isPublicPath("/share/abc", [])).toBe(false);
    expect(isPublicPath("/dashboard", [{ path: "/share", reason: "x" }])).toBe(false);
  });

  it("every Lab entry is a plain path with a reason (a Lab may list its own)", () => {
    for (const entry of LAB_PUBLIC_PATHS) {
      // A static file name may carry one extension in its last segment ("/embed.js").
      expect(entry.path).toMatch(/^\/[a-z0-9][a-z0-9/_-]*(?:\.[a-z0-9]+)?$/);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("public paths: one method, an optional rewrite, a static file", () => {
  const unsubscribe = { path: "/unsubscribe", reason: "one-click unsubscribe", methods: ["POST"] as const, rewriteTo: "/api/public/unsubscribe" };
  const share = { path: "/share-target", reason: "shared post kept across sign-in", methods: ["POST"] as const };
  const embed = { path: "/embed.js", reason: "embed script on customer sites" };

  it("a POST-only entry opens POST and nothing else", () => {
    expect(isPublicPath("/share-target", [share], "POST")).toBe(true);
    expect(isPublicPath("/share-target", [share], "GET")).toBe(false);
    expect(isPublicPath("/unsubscribe/tok", [unsubscribe], "POST")).toBe(true);
    expect(isPublicPath("/unsubscribe/tok", [unsubscribe], "GET")).toBe(false);
  });

  it("an entry with a dot in its last segment matches that file only", () => {
    expect(isPublicPath("/embed.js", [embed])).toBe(true);
    expect(isPublicPath("/embed.jsx", [embed])).toBe(false);
  });

  it("publicRewrite maps the POST onto the Lab route with the same rest", async () => {
    const { publicRewrite } = await import("@/lib/public-paths-rules");
    expect(publicRewrite("/unsubscribe/tok", "POST", [unsubscribe])).toBe("/api/public/unsubscribe/tok");
    expect(publicRewrite("/unsubscribe/tok", "GET", [unsubscribe])).toBeNull();
    expect(publicRewrite("/share-target", "POST", [share])).toBeNull();
  });

  it("publicRewrite refuses a target outside /api/public/ or with \"//\" even if the check was skipped", async () => {
    const { publicRewrite } = await import("@/lib/public-paths-rules");
    const to = (rewriteTo: string) => [{ path: "/u", reason: "r", methods: ["POST"] as const, rewriteTo }];
    expect(publicRewrite("/u/t", "POST", to("/api/x"))).toBeNull();
    expect(publicRewrite("/u/t", "POST", to("/api/mcp-tools"))).toBeNull();
    expect(publicRewrite("/u/t", "POST", to("/api/public/x//v1"))).toBeNull();
    expect(publicRewrite("/u//t", "POST", to("/api/public/u"))).toBeNull();
    expect(publicRewrite("/u/../t", "POST", to("/api/public/u"))).toBeNull();
  });
});

describe("the shared OAuth door's machine endpoints are public by the frame (round 5, item 5)", () => {
  it("opens discovery, registration, token and revoke, never the consent page", () => {
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/mcp",
      "/oauth/register",
      "/oauth/token",
      "/oauth/revoke",
    ]) {
      expect(isPublicPath(path, []), path).toBe(true);
    }
    expect(isPublicPath("/oauth/authorize", [])).toBe(false);
    expect(isPublicPath("/.well-known/other", [])).toBe(false);
  });
});

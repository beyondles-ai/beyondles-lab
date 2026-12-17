import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/customer-domains", () => ({
  CUSTOMER_DOMAINS_ENABLED: false,
  CUSTOMER_DOMAINS_FROM_DATABASE: true,
  isCustomerDomain: () => false,
}));
vi.mock("@/lib/public-paths", () => ({
  LAB_PUBLIC_PATHS: [{ path: "/share", reason: "test" }],
}));

import { middleware } from "@/middleware";

/** Dev #496 item 11: a verified customer domain reaches only the Lab's public paths. */
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://examplelab.test");
});
afterEach(() => vi.unstubAllEnvs());

const on = (host: string, path: string, extra: Record<string, string> = {}) =>
  new NextRequest(`https://examplelab.test${path}`, { headers: { host, ...extra } });

describe("middleware with customer domains kept in the database", () => {
  it("a foreign host on a public path passes as a claim with x-lab-host; the page verifies it", async () => {
    const res = await middleware(on("shop.customer.test", "/share/abc"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-request-x-lab-host")).toBe("shop.customer.test");
  });

  it("a foreign host off the public list answers 404, verified or not, never the sign-in or a machine route", async () => {
    for (const path of ["/notes", "/api/v1/notes", "/api/mcp", "/api/platform/export", "/oauth/authorize", "/.well-known/x", "/api/health"]) {
      const res = await middleware(on("shop.customer.test", path, { cookie: "platform-auth-token=t" }));
      expect(res.status, path).toBe(404);
    }
  });

  it("the own host keeps the sign-in redirect and health", async () => {
    expect((await middleware(on("examplelab.test", "/notes"))).headers.get("location")).toContain("https://suite.test/login");
    expect((await middleware(on("127.0.0.1", "/api/health"))).status).toBe(200);
  });
});

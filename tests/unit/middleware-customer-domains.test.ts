import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/customer-domains", () => ({
  CUSTOMER_DOMAINS_ENABLED: true,
  CUSTOMER_DOMAINS_FROM_DATABASE: false,
  isCustomerDomain: (host: string) => host === "shop.customer.test",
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

describe("middleware with customer domains", () => {
  it("a customer host on a Lab public path passes with x-lab-host", async () => {
    const res = await middleware(on("shop.customer.test", "/share/abc"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-request-x-lab-host")).toBe("shop.customer.test");
  });

  it("a customer host anywhere else answers 404, also with a cookie and on frame public paths", async () => {
    expect((await middleware(on("shop.customer.test", "/notes"))).status).toBe(404);
    expect((await middleware(on("shop.customer.test", "/notes", { cookie: "platform-auth-token=t" }))).status).toBe(404);
    expect((await middleware(on("shop.customer.test", "/api/health"))).status).toBe(404);
  });

  it("the Lab's own host never carries x-lab-host, even when the client sends one", async () => {
    const res = await middleware(on("examplelab.test", "/share/abc", { "x-lab-host": "shop.customer.test" }));
    expect(res.headers.get("x-middleware-request-x-lab-host")).toBeNull();
    const kept = res.headers.get("x-middleware-override-headers");
    expect(kept).not.toBeNull();
    expect(kept!.split(",")).not.toContain("x-lab-host");
  });

  it("an unverified host is treated as the Lab's own address", async () => {
    const res = await middleware(on("other.test", "/notes"));
    expect(res.headers.get("location")).toContain("https://suite.test/login");
  });
});

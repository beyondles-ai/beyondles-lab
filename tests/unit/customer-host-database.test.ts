import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Round 5, item 8: customer domains that the customer verifies at run time and
 * that live in the database. The middleware cannot read the database, so it
 * only forwards the host on the Lab's public paths; the page resolves it with
 * the frame helper, which accepts only a row with verified === true.
 */
vi.mock("@/lib/customer-domains", () => ({
  CUSTOMER_DOMAINS_ENABLED: false,
  CUSTOMER_DOMAINS_FROM_DATABASE: true,
  isCustomerDomain: () => false,
}));
vi.mock("@/lib/public-paths", () => ({
  LAB_PUBLIC_PATHS: [{ path: "/book", reason: "public booking page" }],
}));

import { middleware } from "@/middleware";
import { resolveCustomerHost } from "@/lib/customer-host";
import { customerDomainFindings } from "../../scripts/support/lab-extensions.mjs";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://examplelab.test");
});
afterEach(() => vi.unstubAllEnvs());

const on = (host: string, path: string, extra: Record<string, string> = {}) =>
  new NextRequest(`https://examplelab.test${path}`, { headers: { host, ...extra } });

describe("middleware: database customer domains", () => {
  it("forwards a foreign host as x-lab-host on a Lab public path only", async () => {
    const res = await middleware(on("book.customer.test", "/book/slot"));
    expect(res.headers.get("x-middleware-request-x-lab-host")).toBe("book.customer.test");
  });

  it("never forwards the Lab's own host, and a closed path on a foreign host answers 404", async () => {
    const own = await middleware(on("examplelab.test", "/book/slot"));
    expect(own.headers.get("x-middleware-request-x-lab-host")).toBeNull();
    const closed = await middleware(on("book.customer.test", "/notes"));
    expect(closed.status).toBe(404);
    expect(closed.headers.get("location")).toBeNull();
    expect((await middleware(on("examplelab.test", "/notes"))).headers.get("location")).toContain("https://suite.test/login");
  });

  it("drops a client-sent x-lab-host on the Lab's own host", async () => {
    const res = await middleware(on("examplelab.test", "/book/slot", { "x-lab-host": "evil.test" }));
    expect(res.headers.get("x-middleware-request-x-lab-host")).toBeNull();
  });
});

describe("resolveCustomerHost", () => {
  const headers = (host?: string) => new Headers(host ? { "x-lab-host": host } : {});

  it("answers the Lab's row only when it is verified", async () => {
    const lookup = vi.fn(async (host: string) =>
      host === "ok.test" ? { verified: true, organisationId: "o1" } : { verified: false, organisationId: "o2" },
    );
    expect(await resolveCustomerHost(headers("ok.test"), lookup)).toEqual({ host: "ok.test", organisationId: "o1" });
    expect(await resolveCustomerHost(headers("pending.test"), lookup)).toBeNull();
    expect(await resolveCustomerHost(headers(), lookup)).toBeNull();
    expect(await resolveCustomerHost(headers("ok.test"), async () => null)).toBeNull();
    expect(await resolveCustomerHost(headers("Bad Host!"), lookup)).toBeNull();
  });
});

describe("check 35f: database mode", () => {
  const domains = (text: string) => ({ rel: "src/lib/customer-domains.ts", text });
  const base =
    "export const CUSTOMER_DOMAINS_ENABLED = false;\nexport function isCustomerDomain(host: string): boolean { void host; return false; }\n";

  it("passes the literal flag and a page that resolves through the frame helper", async () => {
    expect(
      customerDomainFindings([
        domains(`${base}export const CUSTOMER_DOMAINS_FROM_DATABASE = true;`),
        { rel: "src/app/book/page.tsx", text: 'import { resolveCustomerHost } from "@/lib/customer-host";' },
      ]),
    ).toEqual([]);
  });

  it("fails a flag that is not a literal and a Lab file that reads x-lab-host itself", async () => {
    const findings = customerDomainFindings([
      domains(`${base}export const CUSTOMER_DOMAINS_FROM_DATABASE = process.env.X === "1";`),
      { rel: "src/app/book/page.tsx", text: 'const h = (await headers()).get("x-lab-host");' },
    ]);
    expect(findings.join("\n")).toContain("CUSTOMER_DOMAINS_FROM_DATABASE");
    expect(findings.join("\n")).toContain("x-lab-host");
  });
});

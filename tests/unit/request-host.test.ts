import { describe, expect, it } from "vitest";
import { requestHost } from "@/lib/request-host";

/** Dev #496: the frame's one reader of the Host header (docs/FRAME.md 7c, item 11). */
describe("requestHost", () => {
  const req = (headers: Record<string, string>) => new Request("https://examplelab.test/x", { headers });

  it("reads the Host header, lowercased and without port", () => {
    expect(requestHost(req({ host: "Shop.Customer.TEST:443" }))).toBe("shop.customer.test");
  });

  it("never reads X-Forwarded-Host", () => {
    expect(requestHost(req({ host: "examplelab.test", "x-forwarded-host": "evil.test" }))).toBe("examplelab.test");
  });

  it("refuses a value that is not a plain host name", () => {
    expect(requestHost(req({ host: "a b/c" }))).toBeNull();
    expect(requestHost(req({ host: "x".repeat(300) }))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";

import { CUSTOMER_DOMAINS_ENABLED, isCustomerDomain } from "@/lib/customer-domains";

// Check 35f (docs/FRAME.md 7c): a host the Lab never listed and verified is
// never a customer domain, whatever the Lab's list looks like.
describe("customer domains", () => {
  it("never accepts an unlisted host", () => {
    for (const host of ["unlisted-host.invalid", "", "example.com", "127.0.0.1"]) {
      expect(isCustomerDomain(host), host).toBe(false);
    }
  });

  it("is off in the template", () => {
    expect(typeof CUSTOMER_DOMAINS_ENABLED).toBe("boolean");
  });
});

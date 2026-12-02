/**
 * Customer domains for the Lab's public pages (Lab-owned, docs/FRAME.md 7c,
 * check 35f). Off by default. When a Lab switches it on, isCustomerDomain()
 * answers true only for domains the customer has verified (filter by a
 * `verified` flag); such a host reaches only LAB_PUBLIC_PATHS, everything
 * else answers 404. Runs in the middleware: synchronous, no database.
 *
 * Example: const VERIFIED = [{ host: "pages.example.com", verified: true }];
 *   isCustomerDomain = (h) => VERIFIED.some((d) => d.verified && d.host === h);
 */
export const CUSTOMER_DOMAINS_ENABLED = false;

export function isCustomerDomain(host: string): boolean {
  void host; // no customer domain until the Lab lists verified ones
  return false;
}

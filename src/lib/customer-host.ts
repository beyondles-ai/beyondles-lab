/**
 * Customer domains kept in the Lab's database (docs/FRAME.md 7c, check 35f).
 *
 * With `CUSTOMER_DOMAINS_FROM_DATABASE = true` (src/lib/customer-domains.ts)
 * the middleware forwards a host that is not the Lab's own as `x-lab-host`,
 * and only on the Lab's public paths (LAB_PUBLIC_PATHS). The edge cannot read
 * the database, so that header is a CLAIM. A public page or route turns it
 * into a customer only here: the Lab passes its own lookup, and the answer
 * counts only when the row says `verified === true`.
 *
 * Never for sign-in, callbacks, mails or absolute links: those always use
 * `publicBaseUrl()` (src/lib/self-address.ts). The only reader of
 * `x-lab-host` besides the middleware.
 */
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}\.)+[a-z0-9-]{1,63}$/;

export interface CustomerHostRow {
  verified: boolean;
  organisationId: string;
}

export interface CustomerHost {
  host: string;
  organisationId: string;
}

export async function resolveCustomerHost(
  headers: Headers,
  lookup: (host: string) => Promise<CustomerHostRow | null>,
): Promise<CustomerHost | null> {
  const host = headers.get("x-lab-host")?.trim().toLowerCase() ?? "";
  if (!host || host.length > 253 || !HOST_NAME.test(host)) return null;
  const row = await lookup(host);
  if (!row || row.verified !== true || typeof row.organisationId !== "string" || !row.organisationId) return null;
  return { host, organisationId: row.organisationId };
}

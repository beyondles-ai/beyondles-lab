/**
 * The frame's one reader of the request's host (Dev #496, docs/FRAME.md 7c,
 * item 11). Reads only the Host header, never X-Forwarded-Host, and returns
 * a lowercased plain host name without port, or null. Used only to recognise
 * a verified customer domain (src/lib/customer-domains.ts); never for
 * callbacks, mail or absolute addresses (block 29).
 */
const HOST_NAME = /^[a-z0-9.-]{1,253}$/;

export function requestHost(request: { headers: Headers }): string | null {
  const raw = request.headers.get("host");
  if (!raw) return null;
  const host = raw.trim().toLowerCase().replace(/:\d{1,5}$/, "");
  return HOST_NAME.test(host) ? host : null;
}

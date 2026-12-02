import { NextResponse, type NextRequest } from "next/server";
import { platformCookieName } from "@/lib/session-cookies";
import { isPublicPath as isPublicPathIn, matchesPublicPath } from "@/lib/public-paths-rules";
import { requestHost } from "@/lib/request-host";
import { CUSTOMER_DOMAINS_ENABLED, isCustomerDomain } from "@/lib/customer-domains";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";

/**
 * Upstream sign-in check. It only checks WHETHER a Suite cookie is present
 * and redirects to the Suite login otherwise. It verifies NO signature: the
 * middleware runs in the Edge runtime without Node `crypto`. The real
 * security boundary is `src/lib/auth.ts` + `src/lib/rbac.ts` on the Node
 * server, where every data query hangs on the verified `organisationId`.
 */

/**
 * Public by whole path segments: the frame list (src/lib/public-paths-rules.ts)
 * plus the Lab's own list (src/lib/public-paths.ts, check 35c).
 */
export function isPublicPath(pathname: string): boolean {
  return isPublicPathIn(pathname, LAB_PUBLIC_PATHS);
}

/** Drops a client-sent x-lab-host; set only for a verified customer domain. */
function withoutLabHost(request: NextRequest): NextResponse {
  if (!request.headers.has("x-lab-host")) return NextResponse.next();
  const headers = new Headers(request.headers);
  headers.delete("x-lab-host");
  return NextResponse.next({ request: { headers } });
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Dev #496 item 11: a verified customer domain (src/lib/customer-domains.ts,
  // check 35f) reaches only the Lab's own public paths, everything else 404.
  if (CUSTOMER_DOMAINS_ENABLED) {
    const host = requestHost(request);
    if (host && isCustomerDomain(host)) {
      if (!LAB_PUBLIC_PATHS.some(({ path }) => matchesPublicPath(pathname, path))) {
        return new NextResponse("Not found.", { status: 404 });
      }
      const headers = new Headers(request.headers);
      headers.set("x-lab-host", host);
      return NextResponse.next({ request: { headers } });
    }
  }

  if (isPublicPath(pathname)) return withoutLabHost(request);

  // The Suite cookie of THIS environment (card #466, `src/lib/session-cookies.ts`):
  // with a suffix set, the production cookie arrives under its own name and is
  // no sign-in here.
  if (request.cookies.get(platformCookieName())?.value) {
    // The cookie may still hold an expired or revoked token. Pass the page on
    // so `rbac.requireSession` can send the person back here after signing
    // in. Always overwritten: a value sent by the client is never trusted.
    const headers = new Headers(request.headers);
    headers.delete("x-lab-host");
    headers.set("x-lab-pathname", `${pathname}${request.nextUrl.search}`);
    return NextResponse.next({ request: { headers } });
  }

  // No production fallback: without the variable there is no Suite to send
  // people to, and the stack refuses to start without it anyway.
  const platformUrl = process.env.NEXT_PUBLIC_PLATFORM_URL?.trim().replace(/\/+$/, "");
  if (!platformUrl) {
    return new NextResponse("NEXT_PUBLIC_PLATFORM_URL is not configured.", { status: 503 });
  }
  // The callback goes to this environment's configured address only, never
  // to the address the request claims (Host and X-Forwarded-* are set by the
  // caller). Without it there is no safe place to come back to.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  if (!appUrl) {
    return new NextResponse("NEXT_PUBLIC_APP_URL is not configured.", { status: 503 });
  }
  // Dev #496: the return address keeps the query string, capped at 2048
  // characters; a longer one returns to the home page.
  const page = `${pathname}${request.nextUrl.search}`;
  const callbackUrl = encodeURIComponent(`${appUrl}${page.length <= 2048 ? page : "/"}`);
  return NextResponse.redirect(`${platformUrl}/login?callbackUrl=${callbackUrl}`);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

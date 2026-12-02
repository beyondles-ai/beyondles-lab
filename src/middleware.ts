import { NextResponse, type NextRequest } from "next/server";
import { platformCookieName } from "@/lib/session-cookies";

/**
 * Upstream sign-in check. It only checks WHETHER a Suite cookie is present
 * and redirects to the Suite login otherwise. It verifies NO signature: the
 * middleware runs in the Edge runtime without Node `crypto`. The real
 * security boundary is `src/lib/auth.ts` + `src/lib/rbac.ts` on the Node
 * server, where every data query hangs on the verified `organisationId`.
 */

const PUBLIC_PATHS = [
  "/_next",
  "/favicon.ico",
  "/icon.png",
  "/apple-icon.png",
  "/icon-maskable.png",
  "/api/health",
  /** Machine door: no cookie, security boundary is `x-api-key` in each route. */
  "/api/v1",
  /** Agent door (MCP): same reason. */
  "/api/mcp",
  /**
   * Platform calls: `X-API-Key` checked in each route, one key per purpose
   * (export = PLATFORM_EXPORT_KEY, deletion = PLATFORM_DELETE_KEY, leaver
   * hand-over = PLATFORM_REASSIGN_KEY).
   */
  "/api/platform/",
  /**
   * Notification bell (same-origin proxy to the platform's notification door).
   * The route reads the session cookie itself and answers 401 without one;
   * a redirect to the Suite login would break the bell's background fetch.
   */
  "/api/platform-notifications/",
];

/**
 * Public by whole path segments: "/api/health" opens "/api/health" and
 * "/api/health/..." but never "/api/healthx". An entry ending in "/" opens
 * everything below it.
 */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(path.endsWith("/") ? path : `${path}/`));
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublicPath(pathname)) return NextResponse.next();

  // The Suite cookie of THIS environment (card #466, `src/lib/session-cookies.ts`):
  // with a suffix set, the production cookie arrives under its own name and is
  // no sign-in here.
  if (request.cookies.get(platformCookieName())?.value) {
    // The cookie may still hold an expired or revoked token. Pass the page on
    // so `rbac.requireSession` can send the person back here after signing
    // in. Always overwritten: a value sent by the client is never trusted.
    const headers = new Headers(request.headers);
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

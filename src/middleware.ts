import { NextResponse, type NextRequest } from "next/server";
import { platformCookieName, sessionCookies } from "@/lib/session-cookies";
import {
  EMBED_LOCALE_HEADER,
  frameAncestorsHeader,
  framePolicy,
  type FramePolicy,
} from "@/lib/embed-framing";
import {
  embedEntryFor,
  isPublicPath as isPublicPathIn,
  labEntryApplies,
  publicRewrite,
} from "@/lib/public-paths-rules";
import { requestHost } from "@/lib/request-host";
import {
  CUSTOMER_DOMAINS_ENABLED,
  CUSTOMER_DOMAINS_FROM_DATABASE,
  isCustomerDomain,
} from "@/lib/customer-domains";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";
import { selfBaseUrl } from "@/lib/self-address";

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
export function isPublicPath(pathname: string, method = "GET"): boolean {
  return isPublicPathIn(pathname, LAB_PUBLIC_PATHS, method);
}

const EMBED_CACHE_MAX = 500;
const EMBED_CACHE_MS = 5 * 60 * 1000;
/** A page without allowed origins is remembered only briefly (a lookup at start-up may fail). */
const EMBED_SELF_CACHE_MS = 30 * 1000;
const embedCache = new Map<
  string,
  { policy: FramePolicy; expiresAt: number }
>();

/** Tests only. */
export function __clearEmbedCacheForTests(): void {
  embedCache.clear();
}

/**
 * The framing policy of an embed page (round 6, src/lib/embed-framing.ts):
 * asked from the Lab's own `/api/embed-policy` inside the container, kept per
 * path for 5 minutes (30 s without origins), at most 500 paths. A failure is
 * `'self'` only and not remembered.
 */
async function embedPolicy(pathname: string): Promise<FramePolicy> {
  const cached = embedCache.get(pathname);
  if (cached && cached.expiresAt > Date.now()) return cached.policy;
  try {
    const res = await fetch(
      `${selfBaseUrl()}/api/embed-policy?path=${encodeURIComponent(pathname)}`,
      {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(1500),
      },
    );
    if (!res.ok) return { frameAncestors: [], locale: null };
    const policy = framePolicy(await res.json());
    if (embedCache.size >= EMBED_CACHE_MAX) {
      const oldest = embedCache.keys().next().value;
      if (oldest !== undefined) embedCache.delete(oldest);
    }
    embedCache.set(pathname, {
      policy,
      expiresAt:
        Date.now() +
        (policy.frameAncestors.length > 0
          ? EMBED_CACHE_MS
          : EMBED_SELF_CACHE_MS),
    });
    return policy;
  } catch {
    // Network, timeout or a broken answer: framed by this Lab only, asked again next time.
    return { frameAncestors: [], locale: null };
  }
}

/** An embed page (round 6): its framing policy as a response header, its language as a request header. */
async function passEmbed(
  request: NextRequest,
  headers?: Headers,
): Promise<NextResponse> {
  const policy = await embedPolicy(request.nextUrl.pathname);
  const pass = new Headers(headers ?? request.headers);
  if (!headers) pass.delete("x-lab-host");
  // The language header is this file's word to the page: a client value never passes.
  pass.delete(EMBED_LOCALE_HEADER);
  if (policy.locale) pass.set(EMBED_LOCALE_HEADER, policy.locale);
  // A framed page never renders as signed in: the Suite's session cookies do
  // not reach it, so another site can never frame a person's signed-in view.
  const names = sessionCookies();
  const drop = new Set([names.auth, names.refresh, names.hint]);
  const kept = (pass.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !drop.has(part.split("=")[0]?.trim() ?? ""));
  if (kept.length > 0) pass.set("cookie", kept.join("; "));
  else pass.delete("cookie");
  const response = NextResponse.next({ request: { headers: pass } });
  response.headers.set(
    "Content-Security-Policy",
    frameAncestorsHeader(policy.frameAncestors),
  );
  return response;
}

/** A listed cookie-less POST goes to the Lab's own route (`rewriteTo`, check 35c); an embed page gets its framing. */
function passPublic(
  request: NextRequest,
  headers?: Headers,
): NextResponse | Promise<NextResponse> {
  if (embedEntryFor(request.nextUrl.pathname, request.method, LAB_PUBLIC_PATHS))
    return passEmbed(request, headers);
  headers?.delete(EMBED_LOCALE_HEADER);
  const target = publicRewrite(
    request.nextUrl.pathname,
    request.method,
    LAB_PUBLIC_PATHS,
  );
  if (!target)
    return headers
      ? NextResponse.next({ request: { headers } })
      : withoutLabHost(request);
  const url = request.nextUrl.clone();
  url.pathname = target;
  if (headers) return NextResponse.rewrite(url, { request: { headers } });
  const clean = new Headers(request.headers);
  clean.delete("x-lab-host");
  clean.delete(EMBED_LOCALE_HEADER);
  return NextResponse.rewrite(url, { request: { headers: clean } });
}

/** This Lab's own host name from NEXT_PUBLIC_APP_URL, or null. */
function ownHost(): string | null {
  try {
    return new URL(
      process.env.NEXT_PUBLIC_APP_URL ?? "",
    ).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The frame's icons a public page on a customer's domain links to. */
const FOREIGN_HOST_ASSETS: readonly string[] = [
  "/icon.png",
  "/apple-icon.png",
  "/icon-maskable.png",
];

const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);

/**
 * A host that is neither this Lab's own address (NEXT_PUBLIC_APP_URL) nor
 * loopback. Without a configured own address nothing counts as foreign (the
 * stack refuses to start without it).
 */
function isForeignHost(host: string): boolean {
  const own = ownHost();
  if (!own) return false;
  return host !== own && !LOOPBACK.has(host);
}

/** Drops a client-sent x-lab-host; set only for a verified customer domain. */
function withoutLabHost(request: NextRequest): NextResponse {
  if (
    !request.headers.has("x-lab-host") &&
    !request.headers.has(EMBED_LOCALE_HEADER)
  )
    return NextResponse.next();
  const headers = new Headers(request.headers);
  headers.delete("x-lab-host");
  headers.delete(EMBED_LOCALE_HEADER);
  return NextResponse.next({ request: { headers } });
}

export function middleware(
  request: NextRequest,
): NextResponse | Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  // Customer domains (check 35f, docs/FRAME.md 7c). With either switch on,
  // a host that is not this Lab's own address (nor loopback, where the
  // container's own health check arrives) reaches ONLY the Lab's public
  // paths and the frame's icons; everything else answers 404 here, before
  // the machine routes (/api/v1, /api/mcp, /api/platform, /api/lab-platform,
  // /oauth, /.well-known) and before the sign-in redirect, whether the
  // domain is verified or not. /_next/static, /_next/image and /favicon.ico
  // never reach the middleware (matcher below), so a public page on a
  // customer's domain gets its scripts, styles and images.
  if (CUSTOMER_DOMAINS_ENABLED || CUSTOMER_DOMAINS_FROM_DATABASE) {
    const host = requestHost(request);
    const verified = !!host && CUSTOMER_DOMAINS_ENABLED && isCustomerDomain(host);
    if (host && (verified || isForeignHost(host))) {
      if (FOREIGN_HOST_ASSETS.includes(pathname)) return withoutLabHost(request);
      if (
        !(verified || CUSTOMER_DOMAINS_FROM_DATABASE) ||
        !LAB_PUBLIC_PATHS.some((entry) =>
          labEntryApplies(entry, pathname, request.method),
        )
      ) {
        return new NextResponse("Not found.", { status: 404 });
      }
      // A verified static domain, or a claim the page checks with
      // resolveCustomerHost() (domains kept in the database).
      const headers = new Headers(request.headers);
      headers.set("x-lab-host", host);
      return passPublic(request, headers);
    }
  }

  if (isPublicPath(pathname, request.method)) return passPublic(request);

  // The Suite cookie of THIS environment (card #466, `src/lib/session-cookies.ts`):
  // with a suffix set, the production cookie arrives under its own name and is
  // no sign-in here.
  if (request.cookies.get(platformCookieName())?.value) {
    // The cookie may still hold an expired or revoked token. Pass the page on
    // so `rbac.requireSession` can send the person back here after signing
    // in. Always overwritten: a value sent by the client is never trusted.
    const headers = new Headers(request.headers);
    headers.delete("x-lab-host");
    headers.delete(EMBED_LOCALE_HEADER);
    headers.set("x-lab-pathname", `${pathname}${request.nextUrl.search}`);
    return NextResponse.next({ request: { headers } });
  }

  // No production fallback: without the variable there is no Suite to send
  // people to, and the stack refuses to start without it anyway.
  const platformUrl = process.env.NEXT_PUBLIC_PLATFORM_URL?.trim().replace(
    /\/+$/,
    "",
  );
  if (!platformUrl) {
    return new NextResponse("NEXT_PUBLIC_PLATFORM_URL is not configured.", {
      status: 503,
    });
  }
  // The callback goes to this environment's configured address only, never
  // to the address the request claims (Host and X-Forwarded-* are set by the
  // caller). Without it there is no safe place to come back to.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  if (!appUrl) {
    return new NextResponse("NEXT_PUBLIC_APP_URL is not configured.", {
      status: 503,
    });
  }
  // Dev #496: the return address keeps the query string, capped at 2048
  // characters; a longer one returns to the home page.
  const page = `${pathname}${request.nextUrl.search}`;
  const callbackUrl = encodeURIComponent(
    `${appUrl}${page.length <= 2048 ? page : "/"}`,
  );
  return NextResponse.redirect(
    `${platformUrl}/login?callbackUrl=${callbackUrl}`,
  );
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

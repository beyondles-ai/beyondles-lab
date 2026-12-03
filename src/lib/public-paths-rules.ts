/**
 * Frame rules for public paths (Dev #496, docs/FRAME.md 7c). The middleware
 * only checks WHETHER a Suite cookie is present; it is never the security
 * boundary. A public path skips the redirect to the Suite login, so the
 * route behind it must guard itself (401 or 404, never a redirect).
 *
 * Edge runtime: no Node imports here.
 */

/**
 * `methods: ["POST"]` opens the path for a cookie-less POST only (a GET still
 * goes to the Suite login): an RFC 8058 one-click unsubscribe or a share
 * target. `rewriteTo` (only with POST) hands that POST to the Lab's own route
 * below `/api/public/`, keeping the rest of the path: "/unsubscribe/<token>"
 * becomes "/api/public/unsubscribe/<token>". Check 35c keeps both narrow.
 */
export type PublicPath = {
  path: string;
  reason: string;
  methods?: readonly "POST"[];
  rewriteTo?: string;
  /**
   * A public GET page that the Lab's customers may frame in THEIR websites
   * (round 6). The middleware asks `/api/embed-policy` for the page's allowed
   * origins (src/lib/embed-policy.ts, Lab-owned) and sends
   * `Content-Security-Policy: frame-ancestors ...` with exactly those, or
   * `'self'`. Never with methods or rewriteTo, never under /api (check 35c).
   */
  embed?: true;
};

/** The frame's own public paths. A Lab adds its own in src/lib/public-paths.ts. */
export const FRAME_PUBLIC_PATHS: readonly string[] = [
  "/_next",
  "/favicon.ico",
  "/icon.png",
  "/apple-icon.png",
  "/icon-maskable.png",
  "/api/health",
  /** Machine door: no cookie, security boundary is the key in each route. */
  "/api/v1",
  /** Agent door (MCP): same reason. */
  "/api/mcp",
  /** Platform calls: `X-API-Key` checked in each route, one key per purpose. */
  "/api/platform/",
  /** The embed lookup of the middleware (src/lib/embed-framing.ts): public data only. */
  "/api/embed-policy",
  /** Lab platform routes (check 35i): each route checks its own named key first. */
  "/api/lab-platform/",
  /** Notification bell proxy: the route reads the cookie itself and answers 401. */
  "/api/platform-notifications/",
  /**
   * The shared OAuth door's machine endpoints (oauth-door, registered in
   * src/lib/bearer-verifiers.ts): discovery (RFC 8414 / RFC 9728),
   * registration, token and revoke are called by programs without a cookie
   * and check their client and PKCE themselves. `/oauth/authorize` stays
   * closed: the consent page needs the person's Suite sign-in. A Lab without
   * the door has no route there (404).
   */
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
];

/**
 * Public by whole path segments: "/api/health" opens "/api/health" and
 * "/api/health/..." but never "/api/healthx". An entry ending in "/" opens
 * everything below it.
 */
export function matchesPublicPath(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
}

/** A Lab entry applies to this request: its path matches and, when it names methods, the method too. */
export function labEntryApplies(entry: PublicPath, pathname: string, method = "GET"): boolean {
  if (!matchesPublicPath(pathname, entry.path)) return false;
  return !entry.methods || (entry.methods as readonly string[]).includes(method.toUpperCase());
}

export function isPublicPath(pathname: string, labPaths: readonly PublicPath[], method = "GET"): boolean {
  return (
    FRAME_PUBLIC_PATHS.some((path) => matchesPublicPath(pathname, path)) ||
    labPaths.some((entry) => labEntryApplies(entry, pathname, method))
  );
}

/** The Lab's embed entry for a GET or HEAD request of this path, or null. */
export function embedEntryFor(pathname: string, method: string, labPaths: readonly PublicPath[]): PublicPath | null {
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "HEAD") return null;
  return labPaths.find((e) => e.embed === true && !e.methods && !e.rewriteTo && !e.path.startsWith("/api/") && labEntryApplies(e, pathname, m)) ?? null;
}

/** The Lab route a cookie-less POST is handed to, or null (no entry with `rewriteTo` applies). */
export function publicRewrite(pathname: string, method: string, labPaths: readonly PublicPath[]): string | null {
  const entry = labPaths.find((e) => e.rewriteTo && e.methods && labEntryApplies(e, pathname, method));
  if (!entry?.rewriteTo) return null;
  const target = entry.rewriteTo.replace(/\/+$/, "");
  // Same rule as check 35c, enforced again at run time: a dedicated route
  // below /api/public/, and no "//" or dot segment in the request rest.
  if (!/^\/api\/public(\/[a-z0-9][a-z0-9_-]*)+$/.test(target)) return null;
  const rest = pathname.slice(entry.path.replace(/\/+$/, "").length);
  if (/\/\/|\/\./.test(rest)) return null;
  return `${target}${rest}`;
}

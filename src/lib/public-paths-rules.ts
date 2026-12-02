/**
 * Frame rules for public paths (Dev #496, docs/FRAME.md 7c). The middleware
 * only checks WHETHER a Suite cookie is present; it is never the security
 * boundary. A public path skips the redirect to the Suite login, so the
 * route behind it must guard itself (401 or 404, never a redirect).
 *
 * Edge runtime: no Node imports here.
 */

export type PublicPath = { path: string; reason: string };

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
  /** Lab platform routes (check 35i): each route checks its own named key first. */
  "/api/lab-platform/",
  /** Notification bell proxy: the route reads the cookie itself and answers 401. */
  "/api/platform-notifications/",
];

/**
 * Public by whole path segments: "/api/health" opens "/api/health" and
 * "/api/health/..." but never "/api/healthx". An entry ending in "/" opens
 * everything below it.
 */
export function matchesPublicPath(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
}

export function isPublicPath(pathname: string, labPaths: readonly PublicPath[]): boolean {
  return (
    FRAME_PUBLIC_PATHS.some((path) => matchesPublicPath(pathname, path)) ||
    labPaths.some(({ path }) => matchesPublicPath(pathname, path))
  );
}

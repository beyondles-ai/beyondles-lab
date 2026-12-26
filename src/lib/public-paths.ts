/**
 * The Lab's own public paths (Lab-owned, docs/FRAME.md 7c, check 35c).
 * A page or route listed here is reached without a Suite cookie, so it must
 * guard itself: it answers 401 or 404 for anything that is not public, never
 * a redirect to the Suite login.
 *
 * Rules (check 35c): starts with "/", is not "/" or "/api", no wildcards,
 * never at or above a frame path (`/api/v1`, `/api/mcp`, `/api/platform`,
 * `/api/health`, `/_next`, ...), and every entry names its reason.
 * No imports in this file.
 *
 * Example: { path: "/share", reason: "read-only share page opened by a link token" }
 * A page customers frame in their own websites adds `embed: true` and
 * answers its origins in src/lib/embed-policy.ts:
 *   { path: "/embed", reason: "chat window framed on customer sites", embed: true }
 */
export const LAB_PUBLIC_PATHS: readonly { path: string; reason: string }[] = [
  {
    path: "/p",
    reason:
      "a note its owner opened to everyone with the link; 404 for every other note",
  },
];

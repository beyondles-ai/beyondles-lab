import type { EmbedPolicy } from "@/lib/embed-framing";

/**
 * Lab-owned: which websites may frame an embed page (docs/FRAME.md 7c,
 * round 6). Only for pages marked `embed: true` in `src/lib/public-paths.ts`;
 * the frame never asks for any other path.
 *
 * Return the origins the customer stored for the object behind `pathname`
 * (for example one chat window), and the page's own language
 * when it has one. Return null for an unknown object. The frame validates
 * every origin (`src/lib/embed-framing.ts`), drops wildcards and anything
 * that is not a plain origin, and falls back to `'self'`.
 *
 * Server code: it may read the database. Organisation rules still apply:
 * look the object up by its public id only, never return origins of another
 * object.
 *
 * Example:
 *
 *   export async function embedPolicyFor(pathname: string): Promise<EmbedPolicy | null> {
 *     const slug = /^\/embed\/([a-z0-9-]+)$/.exec(pathname)?.[1];
 *     if (!slug) return null;
 *     const widget = await db.widget.findFirst({ where: { slug, active: true }, select: { allowedOrigins: true, locale: true } });
 *     return widget ? { allowedOrigins: widget.allowedOrigins, locale: widget.locale } : null;
 *   }
 */
export async function embedPolicyFor(pathname: string): Promise<EmbedPolicy | null> {
  void pathname;
  return null;
}

/**
 * Framing of a Lab's public embed pages (docs/FRAME.md 7c, round 6). Plain
 * functions without imports, so the edge middleware and the Node route use
 * the same rules.
 *
 * A Lab whose customers put a public page into THEIR websites (a chat
 * window, a booking form) marks that page `embed: true` in
 * `src/lib/public-paths.ts` and answers, per page, which origins may frame it
 * in `src/lib/embed-policy.ts`. The frame then sends
 * `Content-Security-Policy: frame-ancestors <those origins>` on that page.
 *
 * Rules that no Lab data can change:
 *  - only plain origins pass (`https://host[:port]`, `http://` too, lower case,
 *    no path, no wildcard, no keyword); everything else is dropped;
 *  - an empty or unreadable list, an unknown page, an error: `'self'` only;
 *  - never `*`, never on a page that is not an embed entry, so a signed-in
 *    page is never framed by another site through this helper.
 */

/** The request header that carries the embed page's language to the page (`src/i18n/locale.ts`). */
export const EMBED_LOCALE_HEADER = "x-lab-locale";

/** What a Lab answers for one embed page. */
export interface EmbedPolicy {
  /** Origins that may frame the page, as the customer stored them. */
  allowedOrigins: readonly string[];
  /** The page's language, when it has its own ("de" or "en"). */
  locale?: string | null;
}

/** What the frame sends: validated origins and a supported language or null. */
export interface FramePolicy {
  frameAncestors: string[];
  locale: "de" | "en" | null;
}

const ORIGIN = /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const MAX_ORIGINS = 50;

/** The valid origins of a list, lower case, without a trailing slash, each once; at most 50. */
export function frameOrigins(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const origin = entry.trim().toLowerCase().replace(/\/+$/, "");
    if (!ORIGIN.test(origin) || out.includes(origin)) continue;
    out.push(origin);
    if (out.length >= MAX_ORIGINS) break;
  }
  return out;
}

/** A Lab answer (or anything) as the policy the frame sends. */
export function framePolicy(value: unknown): FramePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { frameAncestors: [], locale: null };
  const v = value as { allowedOrigins?: unknown; frameAncestors?: unknown; locale?: unknown };
  const locale = v.locale === "de" || v.locale === "en" ? v.locale : null;
  return { frameAncestors: frameOrigins(v.allowedOrigins ?? v.frameAncestors), locale };
}

/** The header value: the validated origins, or `'self'` when there are none. Never a wildcard. */
export function frameAncestorsHeader(origins: readonly string[]): string {
  const valid = frameOrigins(origins);
  return `frame-ancestors ${valid.length > 0 ? valid.join(" ") : "'self'"}`;
}

import { cookies, headers } from "next/headers";

import { EMBED_LOCALE_HEADER } from "@/lib/embed-framing";

import { DEFAULT_LOCALE, LOCALE_COOKIE, isSupportedLocale, type Locale } from "./config";

/**
 * Resolves the language of a request:
 *   1. on an embed page (`embed: true` in src/lib/public-paths.ts), the page's
 *      own language that the middleware set from src/lib/embed-policy.ts,
 *   2. cookie `NEXT_LOCALE` if it is a supported language,
 *   3. otherwise {@link DEFAULT_LOCALE} ("en").
 *
 * The Beyondles Suite owns the cookie (Settings > Profile > Language). Browser
 * language (Accept-Language) is deliberately not used.
 */
export async function resolveLocale(): Promise<Locale> {
  const fromEmbed = (await headers()).get(EMBED_LOCALE_HEADER);
  if (isSupportedLocale(fromEmbed)) return fromEmbed;
  const cookieStore = await cookies();
  const fromCookie = cookieStore.get(LOCALE_COOKIE)?.value;
  return isSupportedLocale(fromCookie) ? fromCookie : DEFAULT_LOCALE;
}

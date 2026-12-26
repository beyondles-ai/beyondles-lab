import * as React from "react";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { NextIntlClientProvider, createTranslator } from "next-intl";

import de from "../../messages/de.json";
import en from "../../messages/en.json";

/**
 * Renders a server page to HTML with the real message files, for tests of the
 * example's pages. Effects do not run: what a client component loads in the
 * browser is not part of the answer.
 */

// The test runner compiles JSX in classic mode; the components need React in scope.
(globalThis as { React?: typeof React }).React = React;

export type TestLocale = "en" | "de";
export const MESSAGES = { en, de } as const;
export const current: { locale: TestLocale } = { locale: "en" };

/** For `vi.mock("next-intl/server", …)`. */
export const intlServer = {
  getLocale: async () => current.locale,
  getFormatter: async () => ({
    dateTime: (value: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(current.locale, {
        ...options,
        timeZone: "UTC",
      }).format(value),
  }),
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: current.locale,
      messages: MESSAGES[current.locale] as never,
      namespace: namespace as never,
      onError: (error) => {
        throw error;
      },
    }),
};

async function toHtml(node: ReactNode): Promise<string> {
  const failures: unknown[] = [];
  const { prelude } = await prerender(
    <NextIntlClientProvider
      locale={current.locale}
      messages={MESSAGES[current.locale]}
      timeZone="UTC"
    >
      {node}
    </NextIntlClientProvider>,
    { onError: (error) => void failures.push(error) },
  );
  if (failures.length > 0) throw failures[0];
  return new Response(prelude).text();
}

/** The HTML of a page: a pending `<Suspense>` is waited for. */
export async function renderPage(
  page: Promise<ReactNode> | ReactNode,
): Promise<string> {
  return toHtml(await page);
}

/** Text as it stands in HTML. */
export const inHtml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

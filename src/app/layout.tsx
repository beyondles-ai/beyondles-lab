import type { Metadata } from "next";
import localFont from "next/font/local";
import { NextIntlClientProvider } from "next-intl";
import { getLocale } from "next-intl/server";

import { LAB_NAME } from "@/lib/lab";

import "./globals.css";

/*
 * The two Beyondles fonts, bundled with the Lab in src/app/fonts (latin
 * subset, Inter 400/500/600 and Poppins 500/600/700). `next build` needs no
 * network for them and nothing is requested from Google at runtime. Both are
 * under the SIL Open Font License 1.1 (src/app/fonts/OFL-*.txt). The
 * variables are read by src/app/globals.css (Tailwind) and by the frame
 * (`--by-app-font`, `--by-app-font-head`).
 */
const inter = localFont({
  src: [
    { path: "./fonts/inter-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/inter-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/inter-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
  variable: "--font-inter",
  display: "swap",
});
const poppins = localFont({
  src: [
    { path: "./fonts/poppins-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/poppins-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/poppins-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-poppins",
  display: "swap",
});

export const metadata: Metadata = {
  title: LAB_NAME,
  description: `${LAB_NAME}, a Beyondles Lab.`,
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const locale = await getLocale();
  return (
    <html lang={locale} className={`${inter.variable} ${poppins.variable} antialiased`}>
      <body className="min-h-full bg-canvas font-sans text-body">
        {/* Without props the provider takes locale, messages and time zone
            from src/i18n/request.ts, so `useTranslations` works in every
            client component. */}
        <NextIntlClientProvider>{children}</NextIntlClientProvider>
      </body>
    </html>
  );
}

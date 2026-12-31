import { getLocale, getTranslations } from "next-intl/server";

import "@/components/app-shell/app-shell.css";
import { PublicFooter } from "@/components/app-shell";
import { LAB_NAME } from "@/lib/lab";

/**
 * What a page for people without a sign-in shows instead of its form or chat
 * while the writes are closed (Dev #453, contract 24x.4). It takes nothing, so
 * it cannot name a thing, a person or an organisation. A page that only reads
 * goes on as always.
 *
 * A page cannot answer 503 by itself. The address that takes what the visitor
 * sends does (`pausedResponse`, src/lib/access/paused-response.ts).
 */
export async function PausedPage() {
  const t = await getTranslations("paused");
  const locale = (await getLocale()) === "de" ? "de" : "en";
  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <main className="mx-auto w-full max-w-3xl flex-1 space-y-3 px-5 py-10 md:py-16">
        <h1 className="font-heading text-[28px] leading-tight font-semibold text-heading md:text-[36px]">
          {t("title")}
        </h1>
        <p className="text-base text-body">{t("body")}</p>
      </main>
      <PublicFooter locale={locale} productName={LAB_NAME} />
    </div>
  );
}

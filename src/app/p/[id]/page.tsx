import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";

import "@/components/app-shell/app-shell.css";
import { PublicFooter } from "@/components/app-shell";
import { LAB_NAME } from "@/lib/lab";
import { noteIdSchema } from "@/server/schemas/notes";
import { getPublicNote } from "@/server/services/note-public";

/** Asked anew on every visit: a note that is not public any more is gone at once. */
export const dynamic = "force-dynamic";

/** The title of the note stays out: a preview service would store it. */
export const metadata: Metadata = {
  title: LAB_NAME,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * A note somebody opened to everyone with the link (`public` on its list,
 * level "see"). The only page of this Lab without a sign-in
 * (src/lib/public-paths.ts), so it asks one function that knows nothing but
 * public notes, and prints title, text and public sections, nothing else.
 *
 * Unknown, not public, in the trash and locked are one answer: `notFound()`,
 * decided before anything is rendered. Never say here whose note it is, that
 * sections are missing, or that signing in could help.
 */
export default async function PublicNotePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const note = noteIdSchema.safeParse(id).success
    ? await getPublicNote(id)
    : null;
  if (!note) notFound();

  const t = await getTranslations("publicNote");
  const locale = (await getLocale()) === "de" ? "de" : "en";
  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 md:py-16">
        <article className="space-y-8">
          <header className="space-y-3">
            <p className="text-sm font-medium text-muted">{t("kicker")}</p>
            <h1 className="font-heading text-[28px] leading-tight font-semibold break-words text-heading md:text-[36px]">
              {note.title}
            </h1>
          </header>
          {note.body ? (
            <p className="text-base break-words whitespace-pre-wrap text-body">
              {note.body}
            </p>
          ) : null}
          {note.sections.map((section) => (
            <section key={section.id} className="space-y-2">
              <h2 className="font-heading text-xl font-semibold break-words text-heading">
                {section.title}
              </h2>
              <p className="text-base break-words whitespace-pre-wrap text-body">
                {section.body}
              </p>
            </section>
          ))}
        </article>
        <p className="mt-12 border-t border-line pt-4 text-sm text-muted">
          {t("readOnly")}
        </p>
      </main>
      <PublicFooter locale={locale} productName={LAB_NAME} />
    </div>
  );
}

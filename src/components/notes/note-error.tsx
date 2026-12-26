import { getTranslations } from "next-intl/server";

import { errorKeyOf } from "@/components/access/error-key";

/** The screen's text for an error code from the one mapping (`actionErrorCode`). */
export async function NoteError({ code }: { code?: string }) {
  if (!code) return null;
  const t = await getTranslations("notes.errors");
  return (
    <p role="alert" className="rounded-md bg-err-soft px-4 py-3 text-sm text-err">
      {t(errorKeyOf(code))}
    </p>
  );
}

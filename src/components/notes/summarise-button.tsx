"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";

import { errorKeyOf } from "@/components/access/error-key";

/** What the action answers: the text, or the code of a refusal. Never the message of an error. */
export type SummaryState = { summary: string } | { error: string } | null;
export type SummariseAction = (
  previous: SummaryState,
  formData: FormData,
) => Promise<SummaryState>;

/**
 * Has a note summarised. It costs money, so it runs on a click only, and the
 * page shows it to people with the level "use" or more. The service checks
 * that again. The text is shown here and stored nowhere.
 */
export function SummariseButton({
  noteId,
  action,
}: {
  noteId: string;
  action: SummariseAction;
}) {
  const t = useTranslations("notes");
  const [state, run, pending] = useActionState(action, null);
  const summary = state && "summary" in state ? state.summary : null;
  const error = state && "error" in state ? state.error : null;
  return (
    <form
      action={run}
      className="space-y-4 p-5 md:px-[22px]"
      aria-busy={pending}
    >
      <input type="hidden" name="noteId" value={noteId} />
      <p className="text-sm text-muted">{t("summary.hint")}</p>
      <div role="status">
        {pending ? (
          <p className="text-sm text-muted">{t("summary.working")}</p>
        ) : null}
        {!pending && summary ? (
          <p className="text-[15px] break-words whitespace-pre-wrap text-body">
            {summary}
          </p>
        ) : null}
      </div>
      {!pending && error ? (
        <p
          role="alert"
          className="rounded-md bg-err-soft px-4 py-3 text-sm text-err"
        >
          {t(`errors.${errorKeyOf(error)}`)}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="by-app-btn by-app-btn-secondary w-full md:w-auto"
      >
        {t(summary ? "summary.again" : "summary.button")}
      </button>
    </form>
  );
}

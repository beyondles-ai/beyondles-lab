import { unstable_rethrow } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { PageState, Panel } from "@/components/app-shell";
import { ThingAccessButton } from "@/components/access/access-client";
import {
  DANGER_BUTTON,
  FIELD,
  LABEL,
  TEXTAREA,
} from "@/components/ui/form-classes";
import type { Actor } from "@/lib/actor";
import {
  createNoteSectionAction,
  deleteNoteSectionAction,
  updateNoteSectionAction,
} from "@/server/actions/note-sections";
import {
  listNoteSections,
  type NoteSectionView,
} from "@/server/services/note-sections";

/**
 * The sections of a note: the example of a thing INSIDE another one. The
 * service answers with the sections this person sees. If some are hidden from
 * him, the page does not say so: neither a number nor a gap.
 */
export async function NoteSections({
  actor,
  noteId,
  editable,
  linkOf,
}: {
  actor: Actor;
  noteId: string;
  /** The person may change the note, so he may add a section. */
  editable: boolean;
  /** The address behind "Copy link" of one section. */
  linkOf: (sectionId: string) => string;
}) {
  const t = await getTranslations("notes.sections");
  let sections: NoteSectionView[];
  try {
    sections = await listNoteSections(actor, noteId);
  } catch (error) {
    unstable_rethrow(error);
    // The note above stays readable. No message of the database reaches the page or the log.
    console.error(
      "[notes] sections could not be loaded",
      error instanceof Error ? error.name : "unknown error",
    );
    return (
      <Panel title={t("title")}>
        <PageState
          variant="error"
          title={t("errorTitle")}
          description={t("error")}
        />
      </Panel>
    );
  }

  return (
    <>
      <Panel title={t("title")} count={sections.length}>
        {sections.length === 0 ? (
          <PageState
            variant="empty"
            title={t("emptyTitle")}
            description={t(editable ? "empty" : "emptyRead")}
          />
        ) : (
          <ul className="divide-y divide-line">
            {sections.map((section) => (
              <li
                key={section.id}
                id={`section-${section.id}`}
                className="p-5 md:px-[22px]"
              >
                <NoteSection section={section} linkUrl={linkOf(section.id)} />
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {editable ? (
        <Panel title={t("newTitle")}>
          <form
            action={createNoteSectionAction}
            className="space-y-4 p-5 md:px-[22px]"
          >
            <input type="hidden" name="noteId" value={noteId} />
            <SectionFields />
            <button
              type="submit"
              className="by-app-btn by-app-btn-secondary w-full md:w-auto"
            >
              {t("create")}
            </button>
          </form>
        </Panel>
      ) : null}
    </>
  );
}

/** One section with what the person may do. Also stands alone on `/notes/sections/<id>`. */
export async function NoteSection({
  section,
  linkUrl,
}: {
  section: NoteSectionView;
  linkUrl: string;
}) {
  const t = await getTranslations("notes.sections");
  const tShare = await getTranslations("share");
  const editable =
    section.access.level === "change" || section.access.level === "owner";
  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <h3 className="text-base font-semibold break-words text-heading">
            {section.title}
          </h3>
          {section.access.own ? (
            <p className="text-sm text-muted">{tShare("access.own.badge")}</p>
          ) : null}
        </div>
        <ThingAccessButton
          type="note_section"
          id={section.id}
          linkUrl={linkUrl}
        />
      </div>
      {section.body ? (
        <p className="text-[15px] break-words whitespace-pre-wrap text-body">
          {section.body}
        </p>
      ) : null}
      {editable ? (
        <details>
          <summary className="by-app-text-link cursor-pointer text-sm">
            {t("edit")}
          </summary>
          <form action={updateNoteSectionAction} className="space-y-4 pt-4">
            <SectionIds section={section} />
            <SectionFields section={section} />
            <button
              type="submit"
              className="by-app-btn by-app-btn-secondary w-full md:w-auto"
            >
              {t("save")}
            </button>
          </form>
          <form action={deleteNoteSectionAction} className="pt-3">
            <SectionIds section={section} />
            <button
              type="submit"
              className={`${DANGER_BUTTON} w-full md:w-auto`}
            >
              {t("delete")}
            </button>
          </form>
        </details>
      ) : null}
    </div>
  );
}

function SectionIds({ section }: { section: NoteSectionView }) {
  return (
    <>
      {section.noteId === null ? null : (
        <input type="hidden" name="noteId" value={section.noteId} />
      )}
      <input type="hidden" name="sectionId" value={section.id} />
    </>
  );
}

async function SectionFields({ section }: { section?: NoteSectionView }) {
  const t = await getTranslations("notes.sections");
  return (
    <>
      <label className="block">
        <span className={LABEL}>{t("fieldTitle")}</span>
        <input
          name="title"
          required
          maxLength={200}
          defaultValue={section?.title}
          className={FIELD}
        />
      </label>
      <label className="block">
        <span className={LABEL}>{t("fieldBody")}</span>
        <textarea
          name="body"
          maxLength={20000}
          rows={4}
          defaultValue={section?.body}
          className={TEXTAREA}
        />
      </label>
    </>
  );
}

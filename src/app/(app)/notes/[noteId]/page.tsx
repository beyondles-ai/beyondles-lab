import Link from "next/link";
import { Suspense } from "react";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { PageHeader, PageState, Panel } from "@/components/app-shell";
import { LockedThing, ThingAccessButton } from "@/components/access/access-client";
import { linkToCopy, linkToCopyOf, lockedThing, openForPage, type WayHere } from "@/components/access/access-server";
import { NoteError } from "@/components/notes/note-error";
import { NoteSections } from "@/components/notes/note-sections";
import { SummariseButton } from "@/components/notes/summarise-button";
import { DANGER_BUTTON, FIELD, LABEL, TEXTAREA } from "@/components/ui/form-classes";
import { uiActor } from "@/lib/actor";
import type { Level } from "@/lib/platform-client/core/access-list";
import { requireAccess } from "@/lib/rbac";
import { ServiceError } from "@/lib/service-errors";
import { deleteNoteAction, summariseNoteAction, updateNoteAction } from "@/server/actions/notes";
import { getNote } from "@/server/services/notes";

/**
 * One note: read (`getNote`), change (`updateNote`), move to the trash
 * (`deleteNote`), the same functions as `GET/PATCH/DELETE /api/v1/notes/:id`
 * and the tools `get_note`, `update_note`, `delete_note`. A summary by AI
 * (`summariseNote`) costs money, so it takes the level "use". Who else gets in
 * is changed with the button "Access".
 *
 * A person who does not see the note gets the ordinary "not found". Only when
 * the address proves how he came here (a copied link, or a thing that leads
 * to this one) does the locked page say whom to ask (contract 13.5).
 *
 * Loading pattern of the frame (docs/FRAME.md 3a, "States"): this page calls
 * `notFound()`, so it never gets a `loading.tsx` (a loading boundary in or
 * above it turns the 404 into HTTP 200; block 13 fails). The not-found and
 * locked decisions come first, then only the slow part sits in a `<Suspense>`
 * with the frame's loading state.
 */
export default async function NotePage({
  params,
  searchParams,
}: {
  params: Promise<{ noteId: string }>;
  searchParams: Promise<{ error?: string } & WayHere>;
}) {
  const ctx = await requireAccess();
  const { noteId } = await params;
  const { error, ...from } = await searchParams;
  const ref = { type: "note", id: noteId } as const;

  const opened = await openForPage(ctx.caller, ref);
  if (opened === null) {
    const locked = await lockedThing(ctx.caller, ref, from);
    if (locked === null) notFound();
    return <LockedThing {...ref} {...locked} />;
  }

  const actor = uiActor(ctx);
  let note: Awaited<ReturnType<typeof getNote>>;
  try {
    note = await getNote(actor, noteId);
  } catch (e) {
    if (e instanceof ServiceError && e.code === "not_found") notFound();
    throw e;
  }
  const t = await getTranslations("notes");
  const editable = opened.level === "change" || opened.level === "owner";

  return (
    <div className="space-y-6">
      <Link href="/notes" className="by-app-text-link inline-block text-sm">
        ← {t("back")}
      </Link>
      <PageHeader
        kicker={t("listTitle")}
        title={note.title}
        description={editable ? undefined : t("readOnly")}
        actions={<ThingAccessButton {...ref} linkUrl={linkToCopy(opened)} />}
      />
      <NoteError code={error} />
      <NoteContent note={note} level={opened.level} />
      {opened.level === "see" ? null : (
        <Panel title={t("summary.title")}>
          <SummariseButton noteId={note.id} action={summariseNoteAction} />
        </Panel>
      )}
      <Suspense fallback={<PageState variant="loading" rows={3} />}>
        <NoteSections
          actor={actor}
          noteId={note.id}
          editable={editable}
          linkOf={(id) => linkToCopyOf({ type: "note_section", id, organisationId: ctx.organisationId })}
        />
      </Suspense>
    </div>
  );
}

async function NoteContent({ note, level }: { note: Awaited<ReturnType<typeof getNote>>; level: Level }) {
  const t = await getTranslations("notes");
  if (level !== "change" && level !== "owner") {
    return (
      <Panel>
        <p className="p-5 text-[15px] break-words whitespace-pre-wrap text-body md:px-[22px]">{note.body}</p>
      </Panel>
    );
  }
  return (
    <>
      <Panel title={t("editTitle")}>
        <form action={updateNoteAction} className="space-y-4 p-5 md:px-[22px]">
          <input type="hidden" name="noteId" value={note.id} />
          <label className="block">
            <span className={LABEL}>{t("newTitle")}</span>
            <input name="title" required maxLength={200} defaultValue={note.title} className={FIELD} />
          </label>
          <label className="block">
            <span className={LABEL}>{t("newBody")}</span>
            <textarea name="body" maxLength={20000} rows={6} defaultValue={note.body} className={TEXTAREA} />
          </label>
          <button type="submit" className="by-app-btn by-app-btn-primary w-full md:w-auto">
            {t("save")}
          </button>
        </form>
      </Panel>
      <Panel>
        <form action={deleteNoteAction} className="flex flex-wrap items-center gap-3 p-5 md:px-[22px]">
          <input type="hidden" name="noteId" value={note.id} />
          <button type="submit" className={DANGER_BUTTON}>
            {t("delete")}
          </button>
          <span className="text-sm text-muted">{t(level === "owner" ? "deleteHint" : "deleteHintColleague")}</span>
        </form>
      </Panel>
    </>
  );
}

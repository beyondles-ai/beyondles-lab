import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { Panel } from "@/components/app-shell";
import { LockedThing } from "@/components/access/access-client";
import {
  linkToCopy,
  lockedThing,
  openForPage,
  type WayHere,
} from "@/components/access/access-server";
import { NoteError } from "@/components/notes/note-error";
import { NoteSection } from "@/components/notes/note-sections";
import { uiActor } from "@/lib/actor";
import { requireAccess } from "@/lib/rbac";
import { ServiceError } from "@/lib/service-errors";
import { getNoteSection } from "@/server/services/note-sections";

/**
 * The address of one section, where its links lead (the registry, messages,
 * "Copy link"). It takes the person to the note, at the section.
 *
 * A section with a list of its own may be shared with somebody who does not
 * see the note. He gets the section alone, and nothing here says that there
 * is a note around it.
 */
export default async function NoteSectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ sectionId: string }>;
  searchParams: Promise<{ error?: string } & WayHere>;
}) {
  const ctx = await requireAccess();
  const { sectionId } = await params;
  const { error, ...from } = await searchParams;
  const ref = { type: "note_section", id: sectionId } as const;

  const opened = await openForPage(ctx.caller, ref);
  if (opened === null) {
    const locked = await lockedThing(ctx.caller, ref, from);
    if (locked === null) notFound();
    return <LockedThing {...ref} {...locked} />;
  }

  const noteId = opened.thing.parentId;
  if (
    noteId !== null &&
    (await openForPage(ctx.caller, { type: "note", id: noteId })) !== null
  ) {
    const query = error ? `?error=${encodeURIComponent(error)}` : "";
    redirect(
      `/notes/${encodeURIComponent(noteId)}${query}#section-${encodeURIComponent(sectionId)}`,
    );
  }

  let section: Awaited<ReturnType<typeof getNoteSection>>;
  try {
    section = await getNoteSection(uiActor(ctx), sectionId);
  } catch (e) {
    if (e instanceof ServiceError && e.code === "not_found") notFound();
    throw e;
  }
  const t = await getTranslations("notes");
  return (
    <div className="space-y-6">
      <Link href="/notes" className="by-app-text-link inline-block text-sm">
        ← {t("back")}
      </Link>
      <NoteError code={error} />
      <Panel>
        <div className="p-5 md:px-[22px]">
          <NoteSection section={section} linkUrl={linkToCopy(opened)} />
        </div>
      </Panel>
    </div>
  );
}

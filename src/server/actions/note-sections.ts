"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ZodError } from "zod";

import { uiActor, type Actor } from "@/lib/actor";
import { requireAccessOrNull } from "@/lib/rbac";
import { actionErrorCode } from "@/lib/service-errors";
import {
  sectionInputSchema,
  sectionUpdateSchema,
} from "@/server/schemas/note-sections";
import {
  createNoteSection,
  deleteNoteSection,
  updateNoteSection,
} from "@/server/services/note-sections";
import { getNote } from "@/server/services/notes";

/**
 * The form actions of the note sections, thin adapters like `notes.ts`. Form
 * fields: `noteId`, `sectionId`, `title`, `body`. A refusal comes back as
 * `?error=<code>`.
 *
 * A person may see a section and not the note around it. So a change returns
 * to the address of the section, which forwards to the note for everybody who
 * sees it, and a deletion returns to the note only when he sees it.
 */

async function actor(): Promise<Actor> {
  const ctx = await requireAccessOrNull();
  if (!ctx) redirect("/kein-zugriff");
  return uiActor(ctx);
}

const text = (formData: FormData, name: string): string => {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
};

const notePage = (noteId: string): string =>
  `/notes/${encodeURIComponent(noteId)}`;
const sectionPage = (sectionId: string): string =>
  `/notes/sections/${encodeURIComponent(sectionId)}`;

/** Runs the service call; returns the error code or `null`. Redirects stay outside the try. */
async function attempt(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    return null;
  } catch (thrown) {
    return thrown instanceof ZodError
      ? "invalid_request"
      : actionErrorCode(thrown);
  }
}

export async function createNoteSectionAction(
  formData: FormData,
): Promise<void> {
  const who = await actor();
  const noteId = text(formData, "noteId");
  const error = await attempt(() =>
    createNoteSection(
      who,
      noteId,
      sectionInputSchema.parse({
        title: text(formData, "title"),
        body: text(formData, "body"),
      }),
    ),
  );
  const back = notePage(noteId);
  revalidatePath(back);
  redirect(error ? `${back}?error=${error}` : back);
}

export async function updateNoteSectionAction(
  formData: FormData,
): Promise<void> {
  const who = await actor();
  const sectionId = text(formData, "sectionId");
  const error = await attempt(() =>
    updateNoteSection(
      who,
      sectionId,
      sectionUpdateSchema.parse({
        title: formData.get("title") ?? undefined,
        body: formData.get("body") ?? undefined,
      }),
    ),
  );
  const back = sectionPage(sectionId);
  revalidatePath(notePage(text(formData, "noteId")));
  revalidatePath(back);
  redirect(error ? `${back}?error=${error}` : back);
}

export async function deleteNoteSectionAction(
  formData: FormData,
): Promise<void> {
  const who = await actor();
  const noteId = text(formData, "noteId");
  const sectionId = text(formData, "sectionId");
  const error = await attempt(() => deleteNoteSection(who, sectionId));
  revalidatePath(notePage(noteId));
  if (error) redirect(`${sectionPage(sectionId)}?error=${error}`);
  const noteIsHidden = await attempt(() => getNote(who, noteId));
  redirect(noteIsHidden ? "/notes" : notePage(noteId));
}

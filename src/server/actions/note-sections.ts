"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ZodError } from "zod";

import { uiActor, type Actor } from "@/lib/actor";
import { requireAccessOrNull } from "@/lib/rbac";
import { actionErrorCode } from "@/lib/service-errors";
import { sectionInputSchema, sectionUpdateSchema } from "@/server/schemas/note-sections";
import { createNoteSection, deleteNoteSection, updateNoteSection } from "@/server/services/note-sections";

/**
 * The form actions of the note sections, thin adapters like `notes.ts`. Form
 * fields: `noteId`, `sectionId`, `title`, `body`. Each action returns to
 * `/notes/<noteId>`, with `?error=<code>` when it was refused.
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

/** Runs the service call and goes back to the note. The redirect stays outside the try. */
async function andBack(formData: FormData, call: () => Promise<unknown>): Promise<never> {
  const page = `/notes/${encodeURIComponent(text(formData, "noteId"))}`;
  let error: string | null = null;
  try {
    await call();
  } catch (thrown) {
    error = thrown instanceof ZodError ? "invalid_request" : actionErrorCode(thrown);
  }
  revalidatePath(page);
  redirect(error ? `${page}?error=${error}` : page);
}

export async function createNoteSectionAction(formData: FormData): Promise<void> {
  const who = await actor();
  await andBack(formData, () =>
    createNoteSection(
      who,
      text(formData, "noteId"),
      sectionInputSchema.parse({ title: text(formData, "title"), body: text(formData, "body") }),
    ),
  );
}

export async function updateNoteSectionAction(formData: FormData): Promise<void> {
  const who = await actor();
  await andBack(formData, () =>
    updateNoteSection(
      who,
      text(formData, "sectionId"),
      sectionUpdateSchema.parse({ title: formData.get("title") ?? undefined, body: formData.get("body") ?? undefined }),
    ),
  );
}

export async function deleteNoteSectionAction(formData: FormData): Promise<void> {
  const who = await actor();
  await andBack(formData, () => deleteNoteSection(who, text(formData, "sectionId")));
}

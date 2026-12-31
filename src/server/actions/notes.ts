"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

import { uiActor, type Actor } from "@/lib/actor";
import { requireAccessOrNull } from "@/lib/rbac";
import { actionErrorCode } from "@/lib/service-errors";
import { noteCreateSchema, notePatchSchema } from "@/server/schemas/notes";
import { summariseNote } from "@/server/services/note-summary";
import { createNote, deleteNote, updateNote } from "@/server/services/notes";

/**
 * Server actions behind the notes screen — thin adapters, like the routes:
 * check access ITSELF (a layout is not a security boundary), parse with the
 * same schema, build the actor, call the same service, map the error with the
 * one mapping (`actionErrorCode`). Audit and ownership happen in the
 * service, never here. Who sees a note is changed in the share dialog.
 */

async function actor(): Promise<Actor> {
  const ctx = await requireAccessOrNull();
  if (!ctx) redirect("/kein-zugriff");
  return uiActor(ctx);
}

/** Runs the service call; returns the error code or `null`. Redirects stay outside the try. */
async function attempt(call: () => Promise<unknown>): Promise<string | null> {
  try {
    await call();
    return null;
  } catch (error) {
    return actionErrorCode(error);
  }
}

export async function createNoteAction(formData: FormData): Promise<void> {
  const who = await actor();
  const parsed = noteCreateSchema.safeParse({
    title: formData.get("title"),
    body: formData.get("body") ?? "",
  });
  if (!parsed.success) redirect("/notes?error=invalid_request");

  const error = await attempt(() => createNote(who, parsed.data));
  revalidatePath("/notes");
  redirect(error ? `/notes?error=${error}` : "/notes");
}

export async function updateNoteAction(formData: FormData): Promise<void> {
  const who = await actor();
  const noteId = String(formData.get("noteId") ?? "");
  const back = `/notes/${encodeURIComponent(noteId)}`;
  const parsed = notePatchSchema.safeParse({
    title: formData.get("title") ?? undefined,
    body: formData.get("body") ?? undefined,
  });
  if (!parsed.success) redirect(`${back}?error=invalid_request`);

  const error = await attempt(() => updateNote(who, noteId, parsed.data));
  revalidatePath("/notes");
  revalidatePath(back);
  redirect(error ? `${back}?error=${error}` : back);
}

export async function deleteNoteAction(formData: FormData): Promise<void> {
  const who = await actor();
  const noteId = String(formData.get("noteId") ?? "");
  const error = await attempt(() => deleteNote(who, noteId));
  revalidatePath("/notes");
  redirect(error ? `/notes/${encodeURIComponent(noteId)}?error=${error}` : "/notes");
}

/** Answers instead of going somewhere: the summary is shown on the page and stored nowhere. */
export async function summariseNoteAction(
  _previous: { summary: string } | { error: string } | null,
  formData: FormData,
): Promise<{ summary: string } | { error: string }> {
  const who = await actor();
  try {
    return { summary: (await summariseNote(who, String(formData.get("noteId") ?? ""))).summary };
  } catch (error) {
    return { error: actionErrorCode(error) };
  }
}

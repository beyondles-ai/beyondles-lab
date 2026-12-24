import "server-only";

import type { Actor } from "@/lib/actor";
import type { SectionInput, SectionUpdate } from "@/server/schemas/note-sections";

/**
 * The note sections: signatures only. The screens of the next package compile
 * against them; the bodies come with the services on the lists (plan step 3,
 * package T2). Until then no door calls them.
 */
export interface NoteSectionView {
  id: string;
  noteId: string;
  title: string;
  body: string;
  access: { level: "see" | "use" | "change" | "owner"; own: boolean };
  createdAt: Date;
  updatedAt: Date;
}

function notBuilt(...args: unknown[]): never {
  void args;
  throw new Error("NOT_BUILT");
}

/** The sections of a note the actor sees, oldest first. Hidden ones are not counted or hinted at. */
export async function listNoteSections(actor: Actor, noteId: string): Promise<NoteSectionView[]> {
  return notBuilt(actor, noteId);
}

export async function getNoteSection(actor: Actor, sectionId: string): Promise<NoteSectionView> {
  return notBuilt(actor, sectionId);
}

/** Needs `change` on the note. The section follows the list of its note. */
export async function createNoteSection(actor: Actor, noteId: string, input: SectionInput): Promise<NoteSectionView> {
  return notBuilt(actor, noteId, input);
}

/** Needs `change` on the section. */
export async function updateNoteSection(actor: Actor, sectionId: string, patch: SectionUpdate): Promise<NoteSectionView> {
  return notBuilt(actor, sectionId, patch);
}

/** Moves the section to the trash. */
export async function deleteNoteSection(actor: Actor, sectionId: string): Promise<{ id: string; deleted: true }> {
  return notBuilt(actor, sectionId);
}

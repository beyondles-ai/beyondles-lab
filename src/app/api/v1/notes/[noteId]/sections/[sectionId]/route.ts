import type { Actor } from "@/lib/actor";
import { apiJson, readJson, withErrorEnvelope, zodToApiError } from "@/lib/api-errors";
import { ServiceError } from "@/lib/service-errors";
import { openMachineDoor } from "@/server/machine-door";
import { sectionUpdateSchema } from "@/server/schemas/note-sections";
import {
  deleteNoteSection,
  getNoteSection,
  updateNoteSection,
  type NoteSectionView,
} from "@/server/services/note-sections";

/**
 * One section through the HTTP door, a thin adapter.
 *   GET    /api/v1/notes/:noteId/sections/:sectionId   getNoteSection     (read)
 *   PATCH  /api/v1/notes/:noteId/sections/:sectionId   updateNoteSection  (write)
 *   DELETE /api/v1/notes/:noteId/sections/:sectionId   deleteNoteSection  (write + notes:delete)
 */
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ noteId: string; sectionId: string }> };

/** The section of this address. One of another note does not exist here. */
async function sectionAt(actor: Actor, context: Context): Promise<NoteSectionView> {
  const { noteId, sectionId } = await context.params;
  const section = await getNoteSection(actor, sectionId);
  if (section.noteId !== noteId) throw new ServiceError("not_found", "Not found.");
  return section;
}

export async function GET(request: Request, context: Context): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "getNoteSection");
    return apiJson({ data: await sectionAt(actor, context) });
  });
}

export async function PATCH(request: Request, context: Context): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "updateNoteSection");
    const parsed = sectionUpdateSchema.safeParse(await readJson(request));
    if (!parsed.success) throw zodToApiError(parsed.error);
    const { id } = await sectionAt(actor, context);
    return apiJson({ data: await updateNoteSection(actor, id, parsed.data) });
  });
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "deleteNoteSection");
    const { id } = await sectionAt(actor, context);
    return apiJson({ data: await deleteNoteSection(actor, id) });
  });
}

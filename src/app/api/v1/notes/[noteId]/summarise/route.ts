import { apiJson, withErrorEnvelope } from "@/lib/api-errors";
import { openMachineDoor } from "@/server/machine-door";
import { summariseNote } from "@/server/services/note-summary";

/**
 * Has one note summarised, a thin adapter.
 *   POST /api/v1/notes/:noteId/summarise   summariseNote  (read + notes:summarise)
 * It spends money, so it needs the level `use` on the note and a scope of its own.
 */
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ noteId: string }> };

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "summariseNote");
    const { noteId } = await context.params;
    return apiJson({ data: await summariseNote(actor, noteId) });
  });
}

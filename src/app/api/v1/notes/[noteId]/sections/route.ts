import {
  apiJson,
  readJson,
  withErrorEnvelope,
  zodToApiError,
} from "@/lib/api-errors";
import { openMachineDoor } from "@/server/machine-door";
import { sectionInputSchema } from "@/server/schemas/note-sections";
import {
  createNoteSection,
  listNoteSections,
} from "@/server/services/note-sections";

/**
 * The sections of one note through the HTTP door, a thin adapter.
 *   GET  /api/v1/notes/:noteId/sections   listNoteSections   (read)
 *   POST /api/v1/notes/:noteId/sections   createNoteSection  (write)
 */
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ noteId: string }> };

export async function GET(
  request: Request,
  context: Context,
): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "listNoteSections");
    const { noteId } = await context.params;
    return apiJson({ data: await listNoteSections(actor, noteId) });
  });
}

export async function POST(
  request: Request,
  context: Context,
): Promise<Response> {
  return withErrorEnvelope(async () => {
    const actor = await openMachineDoor(request, "createNoteSection");
    const { noteId } = await context.params;
    const parsed = sectionInputSchema.safeParse(await readJson(request));
    if (!parsed.success) throw zodToApiError(parsed.error);
    return apiJson(
      { data: await createNoteSection(actor, noteId, parsed.data) },
      201,
    );
  });
}

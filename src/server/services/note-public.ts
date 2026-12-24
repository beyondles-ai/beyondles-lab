import "server-only";

import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import {
  isPublic,
  thingFromRow,
  type AccessEntry,
} from "@/lib/platform-client/core/access-list";

/** Everything the public page may show. No owner, no dates of access, no hint that sections are missing. */
export interface PublicNote {
  id: string;
  title: string;
  body: string;
  sections: { id: string; title: string; body: string }[];
}

/**
 * The note behind `/p/<id>`, for somebody without a sign-in. `null` for an
 * unknown id, a note that is not public, trash and lock alike.
 *
 * The one place of this Lab that opens a thing without a caller: the entry
 * "everybody with the link" on the list decides, nothing else. Sections that
 * have a list of their own can never be public (registry), so they are not
 * asked for.
 */
export async function getPublicNote(
  noteId: string,
): Promise<PublicNote | null> {
  // Postgres refuses this character in a text; an address with it leads nowhere.
  if (noteId.includes("\0")) return null;
  const row = await db.note.findUnique({ where: { id: noteId } });
  if (row === null) return null;
  const { organisationId } = row;
  const open = await db.accessEntry.findMany({
    where: {
      organisationId,
      objectType: "note",
      objectId: row.id,
      principal: "public",
    },
    select: { principal: true, level: true },
  });
  const note = thingFromRow(accessRegistry, "note", row, organisationId);
  if (!isPublic(note, open as AccessEntry[], "see")) return null;
  const sections = await db.noteSection.findMany({
    where: {
      organisationId,
      noteId: row.id,
      inherits: true,
      deletedAt: null,
      lockedAt: null,
    },
    select: { id: true, title: true, body: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return { id: row.id, title: row.title, body: row.body, sections };
}

import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import {
  openToPublic,
  publicParts,
  type PublicRule,
} from "@/lib/access/public-switch";

/** Everything the public page may show. No owner, no dates of access, no hint that the note has sections. */
export interface PublicNote {
  id: string;
  title: string;
  body: string;
}

/** A note has no switch of its own: the entry on its list is all there is. */
const PUBLIC_NOTE: PublicRule<object> = {
  type: "note",
  level: "see",
  ready: () => true,
};

/**
 * The note behind `/p/<id>`, for somebody without a sign-in. `null` for an
 * unknown id, a note that is not public, trash and lock alike.
 *
 * The one place of this Lab that opens a thing without a caller: the entry
 * "everybody with the link" on the list decides, nothing else.
 *
 * `public` is never inherited (contract 5.5): a section is not public because
 * its note is, and the type `note_section` allows no public entry of its own
 * (src/lib/access/registry.ts). So no section is asked for here at all.
 */
export async function getPublicNote(
  noteId: string,
): Promise<PublicNote | null> {
  // Postgres refuses this character in a text; an address with it leads nowhere.
  if (noteId.includes("\0")) return null;
  return withAccessTx(async (sql, tx) => {
    const row = await tx.note.findUnique({ where: { id: noteId } });
    if (row === null) return null;
    const open = await openToPublic(sql, row.organisationId, row, PUBLIC_NOTE);
    return open ? publicParts(row, ["id", "title", "body"]) : null;
  });
}

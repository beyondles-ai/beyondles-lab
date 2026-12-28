import { brainHooks, type BrainFollower } from "@/lib/access/brain-marks";
import { sourceRefOf } from "@/lib/platform/memory";

/**
 * What this Lab does when the list of a thing changes. Lab-owned, like the
 * registry, which hangs `memoryHooks` on every type.
 *
 * THE BRAIN FOLLOWS THE LIST (src/lib/access/brain-marks.ts, docs/FRAME.md
 * section 4a). A Lab says per kind of thing which addresses it has there, and,
 * if it writes results, what is worth knowing now (`entriesOf`). Into which brain
 * that goes is never said here: it comes from the list. The example notes never
 * wrote anything and say so (`neverWrote`), so a Lab without The Brain has
 * nothing open. A Lab that writes, or did once, takes that word away.
 */
export const brainFollowers: Readonly<Record<string, BrainFollower>> = {
  note: {
    neverWrote:
      "The example notes are raw material: no version of the template wrote one into The Brain.",
    addressesOf: async (_sql, { id }) => [sourceRefOf("note", id)],
    /** The sections lie inside: they are hidden with the note, and follow its list. */
    alsoMark: async (sql, { id, organisationId }) => {
      const sections = await sql.query<{ id: string }>(
        `SELECT id FROM note_sections WHERE "noteId" = $1 AND "organisationId" = $2`,
        [id, organisationId],
      );
      return sections.map((section) => ({
        type: "note_section",
        id: section.id,
        organisationId,
      }));
    },
  },
  note_section: {
    neverWrote:
      "The sections are parts of the example notes: no version of the template wrote one into The Brain.",
    addressesOf: async (_sql, { id }) => [sourceRefOf("note_section", id)],
  },
};

export const memoryHooks = brainHooks(brainFollowers);

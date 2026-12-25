import type { ReasonList } from "@/lib/doors/access-checks";

/**
 * The doors of this Lab while an organisation moves to the access lists and its
 * writes are closed (Dev #453, contract 24x.4). Lab-owned; the frame file
 * `tests/support/pause-check.ts` reads the three lists in
 * `tests/unit/pause-doors.test.ts`, and an entry nothing needs fails there.
 * They are code: no request, no setting and no role opens a door.
 */

/** The only two reasons there are. A third one is refused by the check. */
export type OpenDoorReason =
  /** Unsubscribe, stop link, objection, erasure request: somebody outside can always say no. */
  | "outsider-says-no"
  /** The sender cannot send it again. It is taken in, and worked on after the opening. */
  | "cannot-be-repeated";

export interface OpenDoor {
  why: OpenDoorReason;
  /** What comes in here, and why it cannot wait. */
  reason: string;
  /** After a restore of the backup: where these writes are found and how they are made again. */
  replay: string;
}

/**
 * Doors that go on WRITING. The key is the id of the function; for a door that
 * belongs to none, `"<METHOD> <route>"` or `"<file>#<action>"`.
 *
 * Such a door writes the one thing its reason names. It never changes a list,
 * an owner or the trash, so a function with `access: own` or `humanOnly` cannot
 * stand here. The move document of the Lab says that a restore of the backup
 * replays every line. The template has no such door.
 */
export const PAUSE_OPEN_DOORS: Readonly<Record<string, OpenDoor>> = {};

/**
 * Functions that count as writing ones, because they cost something or are a
 * POST, and SAVE NOTHING: reading goes on in the pause. By id.
 */
export const PAUSE_SAVES_NOTHING: ReasonList = {
  summariseNote:
    "Reads the note and shows the summary; the answer is stored nowhere.",
};

/**
 * Writing handlers outside the manifest that need no guard of their own,
 * because no outsider reaches them or they write nothing in this Lab. Never the
 * form or chat of a visitor. The key is that of `ACCESS_EXCLUSIONS`.
 */
export const PAUSE_NO_OWN_GUARD: ReasonList = {
  "POST /api/mcp":
    "Every tool calls /api/v1, and the function behind it asks there.",
  "DELETE /api/mcp": "Answers 405, it has nothing to end.",
  "/api/platform-notifications/{...path}":
    "Passes a click in the bell on to the platform; nothing of this Lab changes.",
  "DELETE /api/platform/organisation":
    "The platform erases the whole organisation, so nothing of it is left to move.",
};

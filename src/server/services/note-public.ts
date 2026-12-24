import "server-only";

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
 * The signature the public page compiles against. The body comes with the
 * services on the lists (plan step 3, package T2).
 */
export async function getPublicNote(noteId: string): Promise<PublicNote | null> {
  void noteId;
  throw new Error("NOT_BUILT");
}

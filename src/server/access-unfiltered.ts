import type { ReasonList } from "@/lib/doors/access-checks";

/**
 * Functions that ask a table of the access registry without the rule in the
 * query, each with the reason (check "guard unfiltered" of
 * `tests/unit/parity.test.ts`). Lab-owned; the key is `"<file>#<function>"`.
 *
 * Good reasons are: the rule is asked for every row right after, or nobody is
 * asking (a job, the platform's export and deletion). A page or a list that a
 * person sees never belongs here. An entry nothing needs any more fails the check.
 */
export const ACCESS_UNFILTERED: ReasonList = {
  "src/lib/access/labels.ts#noteBadges":
    "Reads the rows of ids the caller already lists and asks levelOf for each one; a row without a level is left out.",
  "src/server/services/note-public.ts#getPublicNote":
    "The page without a sign-in has no caller: the entry for everybody with the link decides, through isPublic.",
  "src/server/services/notes.ts#expireNotes":
    "The product erases expired notes of its own place; no title leaves, and writeAccess checks every single one.",
  "src/server/jobs/access-purge.ts#accessPurgeJob":
    "A nightly job reads only the organisation ids that have something due; the shared purge checks every row.",
  "src/server/jobs/jobs.ts#retentionStore":
    "The nightly retention job counts and redacts by date over all organisations; nobody reads a row.",
  "src/server/services/platform-delete.ts#EXECUTORS":
    "The platform erases a whole organisation; every row of it goes, whoever may see it.",
  "src/server/services/platform-delete-member.ts#PERSON_EXECUTORS":
    "The platform erases or detaches one person by his id; answers are counts, never rows.",
  "src/server/services/platform-delete-member.ts#erasePersonalFiles":
    "Reads the ids of the person's own private notes, so that The Brain forgets them; no row leaves.",
  "src/server/services/platform-export.ts#exportOrganisation":
    "The organisation's own things have no caller; everybody else's come through whereAccess in the same OR.",
};

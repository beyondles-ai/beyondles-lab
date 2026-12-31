import type { ReasonList } from "@/lib/doors/access-checks";

/**
 * Functions of `src/server/access-unfiltered.ts` whose queries also find what
 * lies in the trash or is locked, or what lies in such a thing, each with the
 * reason (Dev #453, `tests/unit/hidden-rows.test.ts`). Lab-owned, the same keys.
 *
 * Whoever threw a thing away does not expect it to work on: a job that imports,
 * mails, publishes or pays never belongs here, it takes `NOT_HIDDEN` of
 * src/lib/access/jobs-wait.ts. Good reasons are: the rule is asked for every row
 * right after, or the row itself is to be erased, blanked or handed over.
 */
export const SEES_HIDDEN: ReasonList = {
  "src/lib/access/labels.ts#noteBadges":
    "levelOf is asked for each row and gives no level in the trash or under a lock, so the row is left out.",
  "src/lib/access/hooks.ts#brainFollowers":
    "What goes into the trash has to be forgotten in The Brain with its sections, so they must be found there. Ids only.",
  "src/server/services/note-public.ts#getPublicNote":
    "isPublic is asked for the row and says no in the trash and under a lock.",
  "src/server/services/notes.ts#expireNotes":
    "It leaves out locked notes. One in the trash is erased as well when its period is over, and nothing goes outside.",
  "src/server/jobs/jobs.ts#retentionStore":
    "The period for personal data ends in the trash and under a lock too: it blanks text and only counts.",
  "src/server/services/platform-delete.ts#EXECUTORS":
    "The platform erases a whole organisation, its trash included.",
  "src/server/services/platform-delete-member.ts#PERSON_EXECUTORS":
    "The name of the erased person has to go from rows in the trash and locked rows too. Answers are counts.",
  "src/server/services/platform-export.ts#exportOrganisation":
    "What belongs to the organisation itself is exported from the trash too: it still holds the data. Things of people come through whereAccess, which leaves hidden ones out.",
};

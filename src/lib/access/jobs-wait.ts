import "server-only";

import { writesClosed } from "@/lib/access/maintenance";
import { db } from "@/lib/db";
import { ServiceError } from "@/lib/service-errors";

/**
 * Background jobs wait while an organisation moves to the access lists
 * (Dev #453, contract 24x.4). A sweep over all organisations leaves the closed
 * ones out and finds their rows on its next run (`openOrganisationsOnly`); a
 * job of one organisation goes back into the queue (`runOrPutBack`).
 *
 * Neither is enough alone for a long run: the transaction that saves asks
 * `assertWritesOpen` again.
 */

/** How long a job waits in the queue before it looks again. */
const WAIT_SECONDS = 120;

/**
 * The organisations whose writes are closed right now, in lower case as the
 * access tables hold them. Read fresh on every call: a sweep runs every few
 * minutes at most. Throws when the database does not answer.
 */
export async function closedOrganisationIds(): Promise<string[]> {
  const rows = await db.$queryRaw<{ organisation_id: string }[]>`
    SELECT organisation_id FROM access_migration
     WHERE jsonb_typeof(report -> 'finalRun') = 'object'`;
  return rows.map((row) => row.organisation_id);
}

/** What a sweep adds to its `where`. Empty when nothing is closed. */
export type OpenOrganisations = {
  organisationId?: { notIn: string[]; mode: "insensitive" };
};

/**
 * Put it into `AND`, never into a spread: `{ AND: [await openOrganisationsOnly(), … ] }`.
 * A condition of the same name beside it would replace it without a word.
 */
export async function openOrganisationsOnly(): Promise<OpenOrganisations> {
  const closed = await closedOrganisationIds();
  // The rows of a Lab may hold an id in another spelling than the access tables.
  return closed.length > 0
    ? { organisationId: { notIn: closed, mode: "insensitive" } }
    : {};
}

/** For a job of one organisation. `false` = its writes are closed now. Throws when nobody can tell. */
export async function jobMayRun(organisationId: string): Promise<boolean> {
  return !(await writesClosed(organisationId));
}

/** Did this run end because the writes were closed meanwhile (`assertWritesOpen`)? */
export function endedByPause(error: unknown): boolean {
  return error instanceof ServiceError && error.code === "maintenance";
}

/**
 * The wrapper for a queue worker. Closed: puts the same job back with a delay
 * of 2 minutes and ends well. Open: runs it. The new job starts with all its
 * tries, so a pause of hours loses nothing, also in a queue without retries.
 * The Lab does not count a wait as a try in its own rows.
 *
 * It is put back in two cases only: closed at the start, or `work` ended with
 * the refusal `maintenance` of `assertWritesOpen`. Every other error goes on
 * to the queue. If putting back fails that is an error too, and the normal
 * retry of the queue takes over.
 *
 * `putBack` belongs to the Lab, as do the options and keys of its queue. An
 * answer "one with this key waits already" counts as put back. So the RUNNING
 * job itself must not be what the queue finds under that key: with a rule that
 * counts it as well (in pg-boss the policy `exclusive`, or `singletonSeconds`)
 * nothing would wait, and the job would be lost.
 *
 * A job with an effect outside (a mail, a paid call) can come back after the
 * effect, when the writes closed before its save. It writes "is being sent" in
 * a committed transaction BEFORE the effect and starts with a look at that mark.
 */
export async function runOrPutBack<T>(
  job: {
    organisationId: string;
    putBack(afterSeconds: number): Promise<unknown>;
  },
  work: () => Promise<T>,
): Promise<T | "waits"> {
  if (await jobMayRun(job.organisationId)) {
    try {
      return await work();
    } catch (error) {
      if (!endedByPause(error)) throw error;
    }
  }
  await job.putBack(WAIT_SECONDS);
  return "waits";
}

/**
 * For the `where` of a query without the access rule: not in the trash and not
 * locked. Put it into `AND` or spread it last. A thing that lies in another one
 * is hidden with it, so such a query asks for the parent too:
 * `{ AND: [NOT_HIDDEN, { note: NOT_HIDDEN }, … ] }`.
 *
 * Its limit: these are the field names of the Prisma model, not the columns of
 * the registry. A model that calls the two fields something else writes both
 * conditions out under its own names; with these Prisma refuses the query.
 *
 * `tests/unit/hidden-rows.test.ts` finds a query that says neither this nor why.
 */
export const NOT_HIDDEN = { deletedAt: null, lockedAt: null } as const;

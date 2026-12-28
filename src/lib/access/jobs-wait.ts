import "server-only";

import { writesClosed } from "@/lib/access/maintenance";
import { db } from "@/lib/db";
import type {
  AccessRegistry,
  OutsideErase,
} from "@/lib/platform-client/core/access-list";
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

/** A column of the organisation without the closed ones. */
type NotClosed = { notIn: string[]; mode: "insensitive" };

/** What a sweep adds to its `where`. Empty when nothing is closed. */
export type OpenOrganisations = {
  organisationId?: NotClosed;
};

/**
 * Put it into `AND`, never into a spread: `{ AND: [await openOrganisationsOnly(), … ] }`.
 * A condition of the same name beside it would replace it without a word.
 *
 * A model that calls the field of the organisation something else names it (the
 * Prisma field, not the column of the registry). Through a relation the answer
 * is nested: `{ account: await openOrganisationsOnly("suiteOrganisationId") }`.
 *
 * `nullable` is for a field that may be empty: without it the database drops
 * the rows of no organisation in silence, and the sweep never sees them. The
 * answer is then an `OR`, one more reason for `AND`. It speaks of the field
 * only, not of a row that lacks the relation it is nested in.
 */
export function openOrganisationsOnly(): Promise<OpenOrganisations>;
export function openOrganisationsOnly<C extends string>(
  column: C,
  options?: { nullable?: boolean },
): Promise<{ [K in C]?: NotClosed } | { OR: object[] }>;
export async function openOrganisationsOnly(
  column = "organisationId",
  options: { nullable?: boolean } = {},
): Promise<object> {
  const closed = await closedOrganisationIds();
  if (closed.length === 0) return {};
  // The rows of a Lab may hold an id in another spelling than the access tables.
  const open = {
    [column]: { notIn: closed, mode: "insensitive" } satisfies NotClosed,
  };
  return options.nullable ? { OR: [{ [column]: null }, open] } : open;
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
 * For an erasing with a step outside (`outsideErase`): each `run` may take a
 * minute, and the package takes one after the other. So every one asks before it
 * starts; closed, the answer is "later", the thing stays in the trash and the
 * next run comes back for it. Call it when the erasing starts, not once at the
 * top of a module: it reads the types as they are then.
 */
export function asksBeforeOutside(registry: AccessRegistry): AccessRegistry {
  const types = Object.entries(registry.types);
  if (types.every(([, { outsideErase }]) => outsideErase === undefined))
    return registry;
  return {
    ...registry,
    types: Object.fromEntries(
      types.map(([name, type]) => {
        const { outsideErase } = type;
        if (outsideErase === undefined) return [name, type];
        const asking: OutsideErase = {
          begin: (tx, ref) => outsideErase.begin(tx, ref),
          run: async (ref) =>
            (await jobMayRun(ref.organisationId))
              ? outsideErase.run(ref)
              : { later: "PAUSED" },
        };
        return [name, { ...type, outsideErase: asking }];
      }),
    ),
  };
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

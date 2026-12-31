import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import { handOver } from "@/lib/access/hand-over";
import { assertWritesOpen } from "@/lib/access/maintenance";

/**
 * The SUCCESSOR rule of the access model: when a person leaves an
 * organisation, the platform asks every product to hand over what that person
 * owns (`POST /api/platform/reassign-owner`).
 *
 * The platform asks this way only while the product is not marked as moved to
 * the access lists (`access_model = 'legacy'`). Afterwards a departure is a
 * case with `/api/platform/offboarding`, which hands over what was shared and
 * locks what only the person saw. This call hands over everything, so the
 * platform never sends it to a product on lists, with or without a case.
 *
 * In ONE transaction:
 *  - every note and every section of the organisation owned by `fromUserId`
 *    goes to `toUserId` through the shared package (`handOver`), so the derived
 *    keys and the protocol follow; who else sees it stays as it was (a change
 *    of owner is not a share);
 *  - every still active key of the organisation the person created is
 *    revoked (revoked, not deleted: the row stays as evidence). That takes the
 *    company keys (WORKER) the person made as well: a company key stores its
 *    maker, so its nightly jobs need a new key. A company key from before the
 *    maker was stored names nobody and is not touched.
 *
 * The platform compares ids case-insensitively; the stored id is the token's
 * spelling. So organisation and person are matched without case;
 * the new owner is written lowercase, the token's spelling (the Suite's user
 * ids are Postgres uuids): ownership is an exact compare, and an uppercase
 * `toUserId` written as given would belong to no session.
 *
 * While the organisation moves to the access lists it throws `maintenance` and
 * changes nothing (src/lib/access/maintenance.ts); the platform asks again.
 *
 * A private outside account of the person (a sign-in, a mailbox nobody else can
 * use) is never handed over (contract 24z.18 f). `handOver` asks for one in every
 * type before the first thing moves and throws `PrivateAccountError`: nothing
 * moves and no key is revoked, until the account is erased.
 *
 * Idempotent: a second run, and an organisation this Lab never saw, count 0.
 * Every type of the access registry belongs in here; the counts are
 * reported per object type.
 */

/** Match an id without regard to case, like the platform does. */
const ci = (id: string) => ({ equals: id, mode: "insensitive" as const });

export interface ReassignResult {
  reassigned: { note: number; note_section: number };
  revokedApiKeys: number;
}

/**
 * The answer's `reassigned` when the same person is on both sides (nothing
 * moves): the same names as a real hand-over, every count 0, so a caller
 * reads the same fields either way. Literal zeros only (check 35r).
 */
export const UNCHANGED_REASSIGNED: ReassignResult["reassigned"] = { note: 0, note_section: 0 };

export async function reassignOwner(
  organisationId: string,
  fromUserId: string,
  toUserId: string,
  now: Date = new Date(),
): Promise<ReassignResult> {
  await assertWritesOpen(organisationId);
  return withAccessTx(async (sql, tx) => {
    const move = { organisationId, fromUserId, toUserId, now };
    const note = await handOver(sql, { ...move, type: "note" });
    const note_section = await handOver(sql, { ...move, type: "note_section" });
    const keys = await tx.apiKey.updateMany({
      where: { organisationId: ci(organisationId), createdByUserId: ci(fromUserId), revokedAt: null },
      data: { revokedAt: now },
    });
    // Many things take their time. Closed meanwhile: nothing of it stays, and the platform asks again.
    await assertWritesOpen(organisationId);
    return { reassigned: { note, note_section }, revokedApiKeys: keys.count };
  });
}

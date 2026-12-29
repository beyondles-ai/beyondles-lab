import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import { writesClosed } from "@/lib/access/maintenance";
import { membersOf } from "@/lib/access/lab-principals";
import { accessPlatform } from "@/lib/access/platform";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import {
  AccessUnavailableError,
  checkConsentLocally,
  type AudienceSources,
  type LogEntry,
  type OtherProducts,
  type PendingSources,
} from "@/lib/platform-client/core/access-list";
import { callerOfPerson, organisationHasProduct } from "@/lib/platform/access";
import { accessProducts, USING_PRODUCTS } from "@/server/access/products";

/** What the access routes and the outbox loop share: the same object in both (HOST-CONTRACT 9.1, 9.6). */

/** Ids only, never a title or a name: the package sees to it. */
export function accessLog({ level, code, message, detail }: LogEntry): void {
  console[level](`[access] ${code} ${message}`, detail ?? {});
}

/**
 * Who asked for an entry that waits for a consent. While the writes of his
 * organisation are closed nobody can tell, so the entry keeps waiting.
 *
 * `products`: the deletion of a person asks them who else can use what works
 * with his private things (contract 18.1). Which ones: `products.ts` beside this.
 */
export const pendingSources: PendingSources = {
  // Read at every question. `undefined` without the platform door: nobody is asked, and what is used waits 30 days.
  get products() {
    return accessProducts();
  },
  async callerOf(organisationId, userId) {
    if (await writesClosed(organisationId))
      throw new AccessUnavailableError("Writes are closed.");
    return callerOfPerson(organisationId, userId);
  },
  /**
   * The package asks `callerOf` once per person and run, and one person may have
   * asked for hundreds of entries. So every entry that works with things of this
   * Lab asks again.
   */
  async checkConsentLocally(tx, question) {
    if (await writesClosed(question.organisationId))
      throw new AccessUnavailableError("Writes are closed.");
    return checkConsentLocally(tx, accessRegistry, question);
  },
};

/**
 * Who is asked who else uses a thing, before the deletion of a person or the
 * nightly job erases it. `null`: nobody can be asked right now (no platform door),
 * so what another product works with waits and is reported.
 *
 * A Lab whose things no other product can use says exactly that, and nothing waits
 * for an answer that never comes: `export const otherProducts = () => NO_OTHER_PRODUCTS;`
 */
export const otherProducts = (): OtherProducts | null =>
  pendingSources.products ?? null;

/**
 * Which products `pendingSources.products` can ask at all, for the answer of a
 * deletion: a silent one is asked again, one that is not here somebody has to
 * add. A Lab without `products` writes an empty list.
 */
export const askableProducts: readonly string[] = USING_PRODUCTS;

/**
 * For "who may still see this" when nobody is asking: a mail, an assignment, a
 * stored job (contract 24x.21). Used through `src/lib/access/people.ts` only. A
 * Lab with groups of its own writes `membersOf` in `lab-principals.ts`; without
 * it nobody knows who is in them, and such an answer is "unknown".
 */
export const audienceSources: AudienceSources = {
  registry: accessRegistry,
  transaction: (work) => withAccessTx((sql) => work(sql)),
  callerOf: (organisationId, userId) => callerOfPerson(organisationId, userId),
  // Read at every question: the client belongs to the settings of the door.
  get platform() {
    return accessPlatform();
  },
  /** A company key only. A personal key acts as its person, so the person is asked about. */
  async keyIsLive(organisationId, keyId) {
    const live = await db.apiKey.count({
      where: {
        id: keyId,
        organisationId,
        kind: "WORKER",
        revokedAt: null,
        frozenAt: null,
      },
    });
    return live > 0;
  },
  organisationHasProduct,
  membersOf,
  log: accessLog,
};

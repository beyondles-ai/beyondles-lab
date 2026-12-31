import "server-only";

import { Prisma } from "@prisma/client";

import { COMPANY_KEYS } from "@/lib/access/company-keys";
import type {
  LeavingStep,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { accessLog } from "@/server/access/sources";

/**
 * A company key goes with the person who made it (Dev #453, contract 18.1,
 * ruling 24z.22 b). The departure freezes it by `companyKeys` of the registry.
 * This file holds the two cases the shared package cannot settle: keys from
 * before the maker was stored, and the deletion of the maker.
 */

/** The word in `stops` of the inventory. */
export const COMPANY_KEYS_WITHOUT_MAKER = "company_keys_without_maker";

/**
 * A table or column of `src/lib/access/company-keys.ts`, quoted for SQL. A name
 * cannot be a parameter, so only letters, digits and underscore get into the text.
 */
function sqlName(name: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(name))
    throw new Error(
      `src/lib/access/company-keys.ts: ${JSON.stringify(name)} is no table or column name`,
    );
  return `"${name}"`;
}

/** Company keys that work and name nobody. The key itself is never read, not even its hash. */
async function keysWithoutMaker(
  tx: SqlExecutor,
  organisationId: string,
): Promise<{ id: string; name: string }[]> {
  const keys = COMPANY_KEYS;
  const id = sqlName(keys.idColumn);
  const organisation =
    keys.organisationColumn === undefined
      ? ""
      : `lower(${sqlName(keys.organisationColumn)}) = $1 AND `;
  return tx.query<{ id: string; name: string }>(
    `SELECT ${id} AS id, ${sqlName(keys.nameColumn)} AS name FROM ${sqlName(keys.table)}
      WHERE ${organisation}${sqlName(keys.kindColumn)} = 'WORKER' AND ${sqlName(keys.creatorColumn)} IS NULL
        AND ${sqlName(keys.revokedAtColumn)} IS NULL AND ${sqlName(keys.frozenAtColumn)} IS NULL
      ORDER BY ${id}`,
    organisation === "" ? [] : [organisationId.toLowerCase()],
  );
}

/**
 * The Lab's own step of a departure (`leaving` in src/lib/access/lab-principals.ts)
 * with one more number in the inventory: how many company keys name nobody. Nobody
 * can tell whether the person who leaves holds one of them, so an admin has to look.
 * It blocks nothing, and the keys go on. The log says which ones they are.
 */
export function countingKeysWithoutMaker(
  own: LeavingStep | undefined,
): LeavingStep {
  return {
    async inventory(tx, who) {
      const work: Readonly<Record<string, number>> =
        own?.inventory === undefined ? {} : await own.inventory(tx, who);
      // The shared package refuses such an answer. Spread into a new object it would look right.
      if (Object.getPrototypeOf(work) !== Object.prototype) return work;
      const keys = await keysWithoutMaker(tx, who.organisationId);
      if (keys.length > 0)
        accessLog({
          level: "warn",
          code: "ACCESS_KEYS_WITHOUT_MAKER",
          message:
            "Company keys from before their maker was stored. None of them stops when somebody leaves. Make new ones and revoke these.",
          detail: { keys: keys.map(({ id, name }) => ({ id, name })) },
        });
      return { ...work, [COMPANY_KEYS_WITHOUT_MAKER]: keys.length };
    },
    ...(own?.execute === undefined ? {} : { execute: own.execute.bind(own) }),
    ...(own?.reinstate === undefined
      ? {}
      : { reinstate: own.reinstate.bind(own) }),
  };
}

/**
 * For the deletion of a person, before the maker is cleared: revokes the company
 * keys he made that are still active, frozen ones too. Answers how many.
 *
 * The keys of an organisation admin go as well, although his departure leaves them
 * running: the platform does not say yet which role the person had, and a key that
 * goes on without anybody is the worse mistake.
 *
 * The column of the revocation has no time zone and holds UTC, as Prisma writes it.
 */
export async function revokeCompanyKeysMadeBy(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  { organisationId, userId }: { organisationId: string; userId: string },
): Promise<number> {
  const keys = COMPANY_KEYS;
  const name = (value: string) => Prisma.raw(sqlName(value));
  const revokedAt = name(keys.revokedAtColumn);
  const inOrganisation =
    keys.organisationColumn === undefined
      ? Prisma.empty
      : Prisma.sql`AND ${name(keys.organisationColumn)} = ${organisationId}`;
  return tx.$executeRaw`
    UPDATE ${name(keys.table)} SET ${revokedAt} = now() AT TIME ZONE 'UTC'
     WHERE lower(${name(keys.creatorColumn)}) = ${userId.toLowerCase()} ${inOrganisation}
       AND ${name(keys.kindColumn)} = 'WORKER' AND ${revokedAt} IS NULL`;
}

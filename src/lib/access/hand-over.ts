import "server-only";

import { randomUUID } from "node:crypto";

import { withAccessTx } from "@/lib/access/executor";
import { endedByPause } from "@/lib/access/jobs-wait";
import { assertWritesOpen } from "@/lib/access/maintenance";
import {
  accessRegistry,
  SHARED_BEFORE_THE_LISTS,
  type AccessType,
} from "@/lib/access/registry";
import {
  eraseThing,
  hasOutsideErase,
  writeAccess,
  type AccessProductClient,
  type Log,
  type SqlExecutor,
  type SystemCaller,
} from "@/lib/platform-client/core/access-list";

export interface HandOver {
  organisationId: string;
  type: AccessType;
  fromUserId: string;
  toUserId: string;
  /**
   * Only what was ever shared, and what has to stay although nobody else ever saw it (contract
   * 24z.3). Everything else is erased with the person, not handed on.
   */
  everSharedOnly?: boolean;
  /** With `everSharedOnly`: the same as for `eraseNeverShared`. */
  soleUses?: readonly string[];
  now?: Date;
}

type Whose = { organisationId: string; type: AccessType; userId: string };

const typesInside = (type: AccessType): AccessType[] =>
  (Object.keys(accessRegistry.types) as AccessType[]).filter(
    (name) => accessRegistry.types[name].parent?.type === type,
  );

/**
 * SQL: did anybody but the person `$2` ever see the row `at` of this type?
 * What lies inside counts: a section that was shared, or that somebody else
 * owns or manages, would be erased together with the thing around it.
 */
function everShared(type: AccessType, at = "t"): string {
  const { firstSharedAt } = accessRegistry.types[type].columns;
  const before = SHARED_BEFORE_THE_LISTS[type];
  const inside = typesInside(type).map((name) => {
    const { table, columns, parent } = accessRegistry.types[name];
    const part = `${at}p`;
    return `EXISTS (SELECT 1 FROM "${table}" ${part} WHERE ${part}."${parent?.column}" = ${at}.id
      AND (${part}."${columns.managedBy}" IS NOT NULL OR lower(${part}."${columns.ownerUserId}") <> $2 OR ${everShared(name, part)}))`;
  });
  return `(${[
    `${at}."${firstSharedAt}" IS NOT NULL`,
    ...(before === undefined ? [] : [`${at}.${before}`]),
    ...inside,
  ].join(" OR ")})`;
}

/**
 * SQL: the same question for a thing on its own, so also about what it lies
 * in. A section that follows its note is seen by whoever sees the note, and its
 * own row says nothing about that: `firstSharedAt` stays empty when the note is
 * shared later. When it leaves the note, or gets a list of its own, the shared
 * package stamps the row if anybody else could see it there (contract 24u.2);
 * migration 0006 did that for the ones that left before the package did.
 */
function seenByOthers(type: AccessType, at = "t"): string {
  return `(${everShared(type, at)} OR ${seenThroughParent(type, at)})`;
}

function seenThroughParent(type: AccessType, at: string): string {
  const { columns, parent } = accessRegistry.types[type];
  if (parent === undefined) return "false";
  const name = parent.type as AccessType;
  const around = accessRegistry.types[name];
  const above = `${at}a`;
  const before = SHARED_BEFORE_THE_LISTS[name];
  // Not what else lies in the parent: a section somebody reads does not open the one beside it.
  const seen = [
    `${above}."${around.columns.firstSharedAt}" IS NOT NULL`,
    ...(before === undefined ? [] : [`${above}.${before}`]),
    `lower(${above}."${around.columns.ownerUserId}") IS DISTINCT FROM $2`,
    seenThroughParent(name, above),
  ].join(" OR ");
  return `(${at}."${columns.inherits}" AND EXISTS (SELECT 1 FROM "${around.table}" ${above}
      WHERE ${above}.id = ${at}."${parent.column}" AND (${seen})))`;
}

/** The things of a person that nobody else ever saw, with nothing in or around it that concerns somebody else. */
export async function neverShared(
  sql: SqlExecutor,
  { organisationId, type, userId }: Whose,
): Promise<string[]> {
  const rows = await sql.query<{ id: string }>(
    `SELECT t.id FROM "${accessRegistry.types[type].table}" t
      WHERE lower(t."organisationId") = $1 AND lower(t."ownerUserId") = $2 AND NOT ${seenByOthers(type)} ORDER BY t.id`,
    [organisationId.toLowerCase(), userId.toLowerCase()],
  );
  return rows.map((row) => row.id);
}

/** For the package: who else can use them was asked before the transaction, and this is what came back. */
const answering = (soleUses: readonly string[]) =>
  ({
    thingsSummary: async (
      _product: string,
      _organisationId: string,
      { usedBy = [] }: { usedBy?: string[] },
    ) => ({
      items: usedBy.map((one) => ({
        usedBy: one,
        othersCanUse: !soleUses.includes(one),
      })),
    }),
  }) as unknown as AccessProductClient;

const erasing = ({ organisationId, type, userId }: Whose, id: string) => {
  const org = organisationId.toLowerCase();
  return {
    ref: { type, id, organisationId: org },
    caller: {
      system: true,
      organisationId: org,
      service: "person-deletion",
    } satisfies SystemCaller,
    reason: "person-erased" as const,
    userId: userId.toLowerCase(),
  };
};

/** Carries the first answer out of `eraseThing`, before anything outside is touched. */
class Asked extends Error {
  constructor(readonly answer: object) {
    super("asked");
  }
}

/**
 * Does the package keep this thing, although nobody else ever saw it (contract
 * 18.1, 24z.3)? The law wants it, it holds data of outsiders, something is
 * planned with it, something others can use works with it, or nobody knows its
 * history. The rule stands in the package only, so it is asked to erase, in a
 * savepoint that is always taken back.
 */
async function mustStay(
  sql: SqlExecutor,
  whose: Whose,
  id: string,
  soleUses: readonly string[],
): Promise<boolean> {
  await sql.query("SAVEPOINT person_erased", []);
  try {
    await eraseThing({
      ...erasing(whose, id),
      registry: accessRegistry,
      products: answering(soleUses),
      transaction: async (work) => {
        const answer = await work(sql);
        if (
          typeof answer === "object" &&
          answer !== null &&
          ("ok" in answer || "outside" in answer)
        )
          throw new Asked(answer);
        return answer;
      },
      log: () => undefined,
    });
    throw new Error("The package erased without asking first.");
  } catch (error) {
    if (!(error instanceof Asked)) throw error;
    return "code" in error.answer && error.answer.code === "MUST_KEEP";
  } finally {
    await sql.query("ROLLBACK TO SAVEPOINT person_erased", []);
    await sql.query("RELEASE SAVEPOINT person_erased", []);
  }
}

/**
 * Of these never shared things those that follow the list of a container which
 * has to stay: the text of a kept note is in its sections. A part with a list
 * of its own is judged on its own.
 */
async function stayInside(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
  soleUses: readonly string[],
): Promise<ReadonlySet<string>> {
  const { table, columns, parent } = accessRegistry.types[whose.type];
  const staying = new Set<string>();
  if (parent === undefined || ids.length === 0) return staying;
  const rows = await sql.query<{ id: string; container: string }>(
    `SELECT id, "${parent.column}" AS container FROM "${table}"
      WHERE id = ANY($1::text[]) AND "${columns.inherits}" AND "${parent.column}" IS NOT NULL`,
    [ids],
  );
  const around = { ...whose, type: parent.type as AccessType };
  const erasable = new Set(
    rows.length === 0 ? [] : await neverShared(sql, around),
  );
  const answers = new Map<string, boolean>();
  for (const { id, container } of rows) {
    // One that others saw goes to the successor. What only the person saw in it goes with the person.
    if (!erasable.has(container)) continue;
    const stays =
      answers.get(container) ??
      (await mustStay(sql, around, container, soleUses));
    answers.set(container, stays);
    if (stays) staying.add(id);
  }
  return staying;
}

/**
 * Erases exactly those through the shared package, inside the caller's
 * transaction, so the hook `onPurge` runs for each and for what lies inside.
 * Answers how many.
 *
 * What has to stay (`mustStay`) is left where it is, and `handOver` with
 * `everSharedOnly` takes it right after. Every other refusal throws: the
 * deletion of a person happens as a whole, or not at all.
 *
 * `soleUses`: from `askSoleUses`, before the transaction. Without it whatever
 * another product works with stays.
 */
export async function eraseNeverShared(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: readonly string[] = [],
): Promise<number> {
  const { type } = whose;
  const ids = await neverShared(sql, whose);
  const inside = await stayInside(sql, whose, ids, soleUses);
  let erased = 0;
  for (const id of ids) {
    if (inside.has(id)) continue;
    if (hasOutsideErase(accessRegistry, type)) {
      // `eraseOutsideFirst` took everything else. This one came up since.
      if (await mustStay(sql, whose, id, soleUses)) continue;
      throw new Error(`Erasing a ${type} was refused: OUTSIDE_FIRST`);
    }
    const result = await writeAccess(sql, accessRegistry, {
      ...erasing(whose, id),
      op: "purge",
      soleUses,
    });
    if (result.ok) erased += 1;
    else if (result.code !== "MUST_KEEP")
      throw new Error(`Erasing a ${type} was refused: ${result.code}`);
  }
  return erased;
}

/** As long as this one thing waits for what lies outside, and as long as this all of them together. */
const ONE_OUTSIDE_MS = 20_000;
const ALL_OUTSIDE_MS = 60_000;

export interface ErasedOutside {
  /** Gone for good, whatever happens to the rest of the deletion. */
  erased: number;
  /** Why the others are still there, one code each. Not empty = the deletion of the person is not done. */
  open: string[];
}

/**
 * Only for a type with a step outside (`outsideErase`), or that contains one:
 * its things are erased one by one BEFORE the transaction of the deletion opens
 * (contract 24y.5). The step can only delay. Whoever calls this opens that
 * transaction only when `open` is empty.
 */
export async function eraseOutsideFirst(
  whose: Whose,
  { soleUses = [], log }: { soleUses?: readonly string[]; log: Log },
): Promise<ErasedOutside> {
  const result: ErasedOutside = { erased: 0, open: [] };
  if (!hasOutsideErase(accessRegistry, whose.type)) return result;
  const ids = await withAccessTx(async (sql) => {
    const all = await neverShared(sql, whose);
    const inside = await stayInside(sql, whose, all, soleUses);
    return all.filter((id) => !inside.has(id));
  });
  const until = Date.now() + ALL_OUTSIDE_MS;
  for (const id of ids) {
    const left = until - Date.now();
    if (left <= 0) {
      result.open.push("NOT_ASKED");
      continue;
    }
    try {
      const answer = await eraseThing({
        ...erasing(whose, id),
        registry: accessRegistry,
        products: answering(soleUses),
        waitMs: Math.min(left, ONE_OUTSIDE_MS),
        transaction: async (work) => {
          await assertWritesOpen(whose.organisationId);
          return withAccessTx((sql) => work(sql));
        },
        log,
      });
      if (answer.ok) result.erased += 1;
      else if (answer.code !== "MUST_KEEP") result.open.push(answer.code);
    } catch (error) {
      // What went before is gone for good, so the caller has to hear the number.
      result.open.push(endedByPause(error) ? "PAUSED" : "FAILED");
      log({
        level: "error",
        code: "ACCESS_ERASE_FAILED",
        message:
          "A thing of a person who is erased could not be erased. The platform asks again.",
        detail: {
          type: whose.type,
          id,
          error: error instanceof Error ? error.name : "unknown",
        },
      });
      break;
    }
  }
  return result;
}

/** What `eraseNeverShared` leaves: nobody else ever saw it, and it has to stay all the same. */
async function keptAlthoughPrivate(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: readonly string[],
): Promise<string[]> {
  const ids = await neverShared(sql, whose);
  const inside = await stayInside(sql, whose, ids, soleUses);
  const kept: string[] = [];
  for (const id of ids)
    if (inside.has(id) || (await mustStay(sql, whose, id, soleUses)))
      kept.push(id);
  return kept;
}

/**
 * Gives everything of one type that a person owns to his successor, inside the
 * caller's transaction, and answers how many. The shared package writes the
 * owner, so the derived keys, the protocol and the hooks follow.
 *
 * The package transfers what stands on the list of a case. The two doors that
 * call this (hand-over and person deletion) come without one, so the things
 * stand on a list of their own for the length of this transaction.
 */
export async function handOver(
  sql: SqlExecutor,
  input: HandOver,
): Promise<number> {
  const { type } = input;
  const { table } = accessRegistry.types[type];
  const organisationId = input.organisationId.toLowerCase();
  const from = input.fromUserId.toLowerCase();
  const to = input.toUserId.toLowerCase();
  const now = input.now ?? new Date();

  // Rows from before the lists may hold the id in another spelling. The rule compares exactly.
  await sql.query(
    `UPDATE "${table}" SET "ownerUserId" = $2
      WHERE lower("organisationId") = $1 AND lower("ownerUserId") = $2 AND "ownerUserId" <> $2 RETURNING 1`,
    [organisationId, from],
  );
  const things = await sql.query<{ id: string }>(
    `SELECT t.id FROM "${table}" t
      WHERE lower(t."organisationId") = $1 AND t."ownerUserId" = $2 ${input.everSharedOnly ? `AND ${seenByOthers(type)}` : ""} ORDER BY t.id`,
    [organisationId, from],
  );
  // Asked before the first one moves: a section in the hands of the successor changes the answer for its note.
  if (input.everSharedOnly)
    things.push(
      ...(
        await keptAlthoughPrivate(
          sql,
          { organisationId, type, userId: from },
          input.soleUses ?? [],
        )
      ).map((id) => ({ id })),
    );
  if (things.length === 0) return 0;

  const caseId = randomUUID();
  await sql.query(
    `INSERT INTO access_offboarding_items (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version)
     SELECT $1::uuid, $2, $3, $4, id, 'shared', 1 FROM unnest($5::text[]) AS t(id) RETURNING 1`,
    [caseId, organisationId, from, type, things.map((thing) => thing.id)],
  );
  const caller: SystemCaller = {
    system: true,
    organisationId,
    service: "offboarding",
  };
  for (const { id } of things) {
    const result = await writeAccess(sql, accessRegistry, {
      ref: { type, id, organisationId },
      caller,
      now,
      op: "offboard",
      caseId,
      action: "transfer",
      toUserId: to,
    });
    // All or nothing: a thing that stays with somebody who is gone belongs to nobody who can act.
    if (!result.ok)
      throw new Error(`Handing over a ${type} was refused: ${result.code}`);
  }
  await sql.query(
    `DELETE FROM access_offboarding_items WHERE case_id = $1::uuid RETURNING 1`,
    [caseId],
  );
  return things.length;
}

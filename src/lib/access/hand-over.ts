import "server-only";

import { randomUUID } from "node:crypto";

import {
  accessRegistry,
  SHARED_BEFORE_THE_LISTS,
  type AccessType,
} from "@/lib/access/registry";
import {
  writeAccess,
  type SqlExecutor,
  type SystemCaller,
} from "@/lib/platform-client/core/access-list";

export interface HandOver {
  organisationId: string;
  type: AccessType;
  fromUserId: string;
  toUserId: string;
  /** Only what was ever shared: what nobody else ever saw is erased with the person, not handed on. */
  everSharedOnly?: boolean;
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

/**
 * Erases exactly those, with everything the lists still hold about them and
 * about what lies inside (a waiting entry, a blocked mark). Answers how many.
 */
export async function eraseNeverShared(
  sql: SqlExecutor,
  whose: Whose,
): Promise<number> {
  const ids = await neverShared(sql, whose);
  if (ids.length > 0) await erase(sql, whose, ids);
  return ids.length;
}

async function erase(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
): Promise<void> {
  const { table } = accessRegistry.types[whose.type];
  for (const name of typesInside(whose.type)) {
    const part = accessRegistry.types[name];
    const rows = await sql.query<{ id: string }>(
      `SELECT id FROM "${part.table}" WHERE "${part.parent?.column}" = ANY($1::text[])`,
      [ids],
    );
    if (rows.length > 0)
      await erase(
        sql,
        { ...whose, type: name },
        rows.map((row) => row.id),
      );
  }
  for (const list of [
    "access_entries",
    "access_pending_entries",
    "access_blocked",
    "access_consents",
  ])
    await sql.query(
      `DELETE FROM ${list} WHERE organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[]) RETURNING 1`,
      [whose.organisationId.toLowerCase(), whose.type, ids],
    );
  await sql.query(
    `DELETE FROM "${table}" WHERE id = ANY($1::text[]) RETURNING 1`,
    [ids],
  );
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

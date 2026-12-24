import "server-only";

import { randomUUID } from "node:crypto";

import { accessRegistry, type AccessType } from "@/lib/access/registry";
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
  const everShared =
    type === "note"
      ? `("firstSharedAt" IS NOT NULL OR visibility <> 'PRIVATE')`
      : `"firstSharedAt" IS NOT NULL`;
  const things = await sql.query<{ id: string; org: string }>(
    `SELECT id, "organisationId" AS org FROM "${table}"
      WHERE lower("organisationId") = $1 AND "ownerUserId" = $2 ${input.everSharedOnly ? `AND ${everShared}` : ""} ORDER BY id`,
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

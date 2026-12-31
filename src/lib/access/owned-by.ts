import "server-only";

import { accessRegistry, type AccessType } from "@/lib/access/registry";

/**
 * Whose is a row (Dev #453)? The one condition of the hand-over and of the
 * deletion of a person, in the names the type itself gives its columns. Both
 * compare without case: a row from before the lists may hold another spelling.
 */

/**
 * SQL: the row `at` belongs to the organisation `org`, a parameter in lower case.
 *
 * A type without an organisation column is asked through its container. One that
 * may lie in nothing has rows nobody can place, so it is refused by its name:
 * without this condition a person of one customer would take things of another.
 */
export function ofOrganisation(
  type: AccessType,
  at: string,
  org = "$1",
): string {
  const { columns, parent } = accessRegistry.types[type];
  if (columns.organisationId !== null)
    return `lower(${at}."${columns.organisationId}") = ${org}`;
  if (parent === undefined || !parent.required)
    throw new Error(
      `The type ${type} has no organisation column and does not always lie in something that has one, so nobody can say whose its things are.`,
    );
  const name = parent.type as AccessType;
  const above = accessRegistry.types[name];
  const around = `${at}_around`;
  return `EXISTS (SELECT 1 FROM "${above.table}" ${around}
      WHERE ${around}."${above.columns.id}" = ${at}."${parent.column}" AND ${ofOrganisation(name, around, org)})`;
}

/** SQL: the row `at` belongs to the person `$2` in the organisation `$1`, both in lower case. */
export const ownedBy = (type: AccessType, at: string): string =>
  `${ofOrganisation(type, at)} AND lower(${at}."${accessRegistry.types[type].columns.ownerUserId}") = $2`;

import "server-only";

import { accessRegistry } from "@/lib/access/registry";
import {
  writeAccess,
  type SqlExecutor,
  type WriteAccessInput,
  type WriteAccessResult,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

/** Why a thing stays as it is, for a person or a program. The codes are the package's. */
const CONFLICTS: Readonly<Record<string, string>> = {
  NOT_IN_TRASH: "It is not in the trash.",
  PARENT_IN_TRASH:
    "The thing it belongs to is in the trash. Restore that one first.",
  CONTAINS_OTHER_OWNERS: "It contains something that belongs to somebody else.",
  VERSION_CONFLICT: "Somebody changed it in the meantime. Load it again.",
};

/**
 * `writeAccess` for a service of this Lab: a refusal becomes the `ServiceError`
 * every door knows, and rolls the transaction back.
 */
export async function writeThing(
  sql: SqlExecutor,
  input: WriteAccessInput,
): Promise<Extract<WriteAccessResult, { ok: true }>> {
  const result = await writeAccess(sql, accessRegistry, input);
  if (result.ok) return result;
  if (result.status === 404) throw new ServiceError("not_found", "Not found.");
  if (result.status === 403)
    throw new ServiceError(
      "forbidden",
      "Your access to it does not allow this.",
    );
  if (result.status === 409)
    throw new ServiceError(
      "conflict",
      CONFLICTS[result.code] ?? "This is not possible in its current state.",
    );
  throw new ServiceError("invalid_request", "This change is not possible.");
}

import "server-only";

import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  can,
  levelOf,
  loadThing,
  type Caller,
  type Level,
  type LoadedThing,
  type MinLevel,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

/**
 * Loads one thing with the thing it lies in, and says what the caller may do.
 * The only way a service of this Lab comes to a level: the parent cannot be
 * forgotten, and the organisation is the caller's own.
 */
export interface OpenedThing extends LoadedThing {
  level: Level;
}

/**
 * `null` = the caller sees nothing: no such id, another organisation, trash, a
 * lock, or no entry. All of them alike. A page shows its locked page then, and
 * that one asks `GET /api/access/<type>/<id>` whether the way here proves
 * anything; nothing is decided or hinted at here.
 */
export async function openThing(
  sql: SqlExecutor,
  caller: Caller,
  type: AccessType,
  id: string,
): Promise<OpenedThing | null> {
  const loaded = await loadThing(sql, accessRegistry, {
    type,
    id,
    organisationId: caller.organisationId,
  });
  if (loaded === null) return null;
  const level = levelOf(
    loaded.thing,
    caller.organisationId,
    caller,
    loaded.parent,
  );
  return level === null ? null : { ...loaded, level };
}

/** Like `openThing`, for a service: 404 when the caller does not see it, 403 when his level is too low. */
export async function requireThing(
  sql: SqlExecutor,
  caller: Caller,
  type: AccessType,
  id: string,
  min: MinLevel,
): Promise<OpenedThing> {
  const opened = await openThing(sql, caller, type, id);
  if (opened === null) throw new ServiceError("not_found", "Not found.");
  if (!can(opened.thing, caller.organisationId, caller, min, opened.parent)) {
    throw new ServiceError("forbidden", `This needs the level "${min}" on it.`);
  }
  return opened;
}

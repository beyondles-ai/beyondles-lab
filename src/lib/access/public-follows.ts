import type { AccessType } from "@/lib/access/registry";
import {
  isPublic,
  loadEntries,
  type SqlExecutor,
  type ThingHooks,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";

/**
 * The half of the public switch that hangs on the registry (Dev #453, contract
 * 5.5, 24y.8). The other half, for services and pages, is public-switch.ts.
 *
 * No database client, no registry and no `server-only` here: the registry loads
 * the hooks, and scripts load the registry.
 */

/** When a thing of this Lab is open to people without an account. */
export interface PublicRule<Row> {
  type: AccessType;
  /** What the entry "everybody with the link" has to give: `see` for a page to read, `use` for one to work with. */
  level: "see" | "use";
  /**
   * The Lab's own condition over its own row: switched on, published, the date
   * reached. Asked last and never widens. Only `true` counts.
   */
  ready(row: Row, now: Date): boolean;
}

export interface PublicSwitch<Row> extends PublicRule<Row> {
  /** Writes the Lab's column, in the transaction of the entry. */
  setColumn(sql: SqlExecutor, id: string, on: boolean): Promise<void>;
}

/**
 * Does the entry of this very thing open it? The list alone: trash, lock and
 * what it lies in are not asked. For the page itself take `openToPublic`.
 */
export async function publicEntryStands(
  sql: SqlExecutor,
  ref: ThingRef,
  level: "see" | "use",
): Promise<boolean> {
  const { organisationId, type, id } = ref;
  const listAlone = {
    organisationId,
    type,
    id,
    ownerUserId: null,
    managedBy: null,
    inherits: false,
    parentId: null,
    accessVersion: 1,
    accessKeys: [],
    deletedAt: null,
    deletedBy: null,
    lockedAt: null,
    purgeAfter: null,
  };
  return isPublic(listAlone, await loadEntries(sql, ref), level);
}

/**
 * For `onAccessChanged` of the type: the entry is gone, so the column goes off,
 * whichever way it went (the dialog, a transfer, a job). It never turns anything
 * on: an entry that comes back leaves the page off until somebody starts it.
 *
 * It throws nothing of its own. That would take the change back with it, and
 * the thing would stay open.
 */
export function publicFollows<Row>(
  sw: Pick<PublicSwitch<Row>, "level" | "setColumn">,
): NonNullable<ThingHooks["onAccessChanged"]> {
  return async (sql, ref) => {
    if (!(await publicEntryStands(sql, ref, sw.level)))
      await sw.setColumn(sql, ref.id, false);
  };
}

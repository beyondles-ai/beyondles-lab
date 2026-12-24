import { afterCommit } from "@/lib/access/after-commit";
import type {
  SqlExecutor,
  ThingHooks,
  ThingRef,
} from "@/lib/platform-client/core/access-list";
import { forgetDeletedObjects, sourceRefOf } from "@/lib/platform/memory";

/**
 * What this Lab does when the list of a thing changes, for every type alike.
 * The shared package calls it inside the transaction of the write, whichever
 * way the change came: the dialog, an accepted request, a transfer, the loop
 * that settles waiting entries, an offboarding case, a nightly job.
 *
 * THE BRAIN FOLLOWS THE LIST. What a Lab wrote there for a thing was written
 * for the people of that moment. When the list, the owner or the trash changes,
 * the entry is forgotten after the commit; a Lab that writes results rewrites
 * them for the new circle in the same step (docs/FRAME.md, section 4a). The
 * example notes write nothing, so forgetting is all there is to do.
 */

/** What lies inside a thing of a type: it is hidden with it, and follows its list. Lab-owned, like the registry. */
const PARTS: Readonly<
  Record<string, readonly { type: string; table: string; column: string }[]>
> = {
  note: [{ type: "note_section", table: "note_sections", column: "noteId" }],
};

/** What one transaction has to forget, by organisation: one message for all of it. */
const queued = new WeakMap<SqlExecutor, Map<string, Set<string>>>();

async function memoryFollows(sql: SqlExecutor, ref: ThingRef): Promise<void> {
  const { organisationId } = ref;
  const byOrganisation = queued.get(sql) ?? new Map<string, Set<string>>();
  queued.set(sql, byOrganisation);
  const sourceRefs = byOrganisation.get(organisationId) ?? new Set<string>();
  byOrganisation.set(organisationId, sourceRefs);

  sourceRefs.add(sourceRefOf(ref.type, ref.id));
  for (const { type, table, column } of PARTS[ref.type] ?? []) {
    const rows = await sql.query(
      `SELECT id FROM "${table}" WHERE "${column}" = $1 AND "organisationId" = $2`,
      [ref.id, organisationId],
    );
    for (const row of rows) sourceRefs.add(sourceRefOf(type, String(row.id)));
  }
  // A migration script is no transaction of `withAccessTx`: it changes who is
  // written down, not who sees what, so nothing waits there.
  afterCommit(sql, `memory:${organisationId}`, async () => {
    await forgetDeletedObjects(organisationId, [...sourceRefs]);
  });
}

export const memoryHooks: ThingHooks = {
  /** Trash or lock: the thing is hidden everywhere, so it is no knowledge either. */
  onHidden: memoryFollows,
  /** Somebody lost access. */
  onNarrowed: memoryFollows,
  /** Wider, narrower, a new owner, public or not any more. */
  onAccessChanged: memoryFollows,
  /** For good. The package itself deletes the row, its parts and everything on the lists. */
  onPurge: memoryFollows,
};

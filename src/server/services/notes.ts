import "server-only";

import type { Prisma } from "@prisma/client";

import { assertSameContainer, containerOf, containerOfThing } from "@/lib/access/container";
import { withAccessTx } from "@/lib/access/executor";
import { endedByPause } from "@/lib/access/jobs-wait";
import { accessChanged } from "@/lib/access/loop";
import { assertWritesOpen } from "@/lib/access/maintenance";
import { ownershipOfNew } from "@/lib/access/ownership";
import { accessRegistry } from "@/lib/access/registry";
import { writeThing } from "@/lib/access/write";
import type { Actor } from "@/lib/actor";
import { recordAudit } from "@/lib/audit";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import {
  levelOf,
  listPlan,
  placeOf,
  thingFromRow,
  whereAccess,
  writeAccess,
  type Caller,
  type Level,
  type SystemCaller,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";
import { checkDeletion, parseMaxShare } from "@/server/jobs/deletion-guard";
import { assertNotRedacted } from "@/server/retention/redaction";
import type { ExpireNotesInput, ListNotesQuery, NoteCreate, NotePatch } from "@/server/schemas/notes";

/**
 * The notes functions — each exists ONCE and does everything that must be
 * identical across the screen, `/api/v1` and MCP:
 *   permission (the access list of the note, asked with `actor.caller`), whose
 *   a new note is, the write, and the audit line (`recordAudit`).
 * Who sees a note is changed in the share dialog (`/api/access`), never here.
 * A function that writes asks `assertWritesOpen` before it looks at the note, so
 * a 503 during the move to the access lists says nothing about the note.
 * Doors only parse input, build the `Actor`, call here and map errors
 * (`src/lib/service-errors.ts`). Scopes are the door's part
 * (`src/server/machine-door.ts`); every export is listed in
 * `src/server/functions.manifest.ts` (the parity test fails otherwise).
 */

type NoteRow = Prisma.NoteGetPayload<object>;

/** The note as every door answers it. None of the access fields, only what the asker may do. */
export interface NoteView {
  id: string;
  title: string;
  body: string;
  /** From before the lists, read out of the list (`src/lib/access/container.ts`). */
  visibility: "PRIVATE" | "COLLECTION" | "ORGANISATION" | "CUSTOM";
  /** The empty string for a note no person owns, the value programs have always read. */
  ownerUserId: string;
  collectionId: string | null;
  access: { level: Level };
  createdAt: Date;
  updatedAt: Date;
}

/** The rows as this caller sees them. A row he does not see is missing. */
async function viewsOf(caller: Caller, rows: readonly NoteRow[]): Promise<NoteView[]> {
  if (rows.length === 0) return [];
  const { organisationId } = caller;
  const open = await db.accessEntry.findMany({
    where: { organisationId, objectType: "note", objectId: { in: rows.map((row) => row.id) }, principal: "public" },
    select: { objectId: true },
  });
  const isPublic = new Set(open.map((entry) => entry.objectId));
  return rows.flatMap((row) => {
    const thing = thingFromRow(accessRegistry, "note", row, organisationId);
    const level = levelOf(thing, organisationId, caller);
    if (level === null) return [];
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      ...containerOfThing(thing, isPublic.has(row.id)),
      ownerUserId: row.ownerUserId ?? "",
      access: { level },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

/** The ids come from the index of the lists first; a plain filter alone is slow for a person with many teams. */
const visiblePlan = (caller: Caller) => listPlan(withAccessTx, accessRegistry, "note", caller.organisationId, caller, "see");

export async function listNotes(actor: Actor, query: Partial<ListNotesQuery> = {}): Promise<NoteView[]> {
  const { caller } = actor;
  const search = query.search?.trim();
  const plan = await visiblePlan(caller);
  if (plan.kind === "ids" && plan.ids.length === 0) return [];
  const rows = await db.note.findMany({
    where: {
      AND: [
        whereAccess(caller.organisationId, caller, "see"),
        plan.kind === "ids" ? { id: { in: plan.ids } } : {},
        search
          ? { OR: [{ title: { contains: search, mode: "insensitive" } }, { body: { contains: search, mode: "insensitive" } }] }
          : {},
      ],
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(query.limit ?? 50, 1), 100),
  });
  return viewsOf(caller, rows);
}

export async function countVisibleNotes(actor: Actor): Promise<number> {
  const { caller } = actor;
  const plan = await visiblePlan(caller);
  if (plan.kind === "ids") return plan.ids.length;
  return db.note.count({ where: whereAccess(caller.organisationId, caller, "see") });
}

/** "Does not exist", "in the trash" and "not for you" answer the same. */
async function findNote(caller: Caller, noteId: string): Promise<{ row: NoteRow; view: NoteView }> {
  const row = await db.note.findFirst({
    where: { AND: [{ id: noteId }, whereAccess(caller.organisationId, caller, "see")] },
  });
  const [view] = row === null ? [] : await viewsOf(caller, [row]);
  if (row === null || view === undefined) throw new ServiceError("not_found", "Not found.");
  return { row, view };
}

export async function getNote(actor: Actor, noteId: string): Promise<NoteView> {
  return (await findNote(actor.caller, noteId)).view;
}

/** Private to the person, or what the kind of credential says (contract, section 4). */
export async function createNote(actor: Actor, input: NoteCreate): Promise<NoteView> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { organisationId } = caller;
  // Notes of a worker key have always been for the whole organisation.
  const ownership = await ownershipOfNew(caller, "note", { insideParent: false, companyWide: true });
  const container = containerOf(ownership.entries.map((entry) => entry.principal));
  assertSameContainer(input, container);
  // For a capability the platform was asked who belongs to it, and that can take seconds.
  await assertWritesOpen(organisationId);
  const row = await withAccessTx(async (sql, tx) => {
    const { id } = await tx.note.create({
      data: { organisationId, title: input.title, body: input.body, createdBy: ownership.createdBy },
      select: { id: true },
    });
    await writeThing(sql, { ref: { type: "note", id, organisationId }, caller, op: "create", ownership });
    return tx.note.findUniqueOrThrow({ where: { id, AND: [whereAccess(organisationId, caller, "see")] } });
  });
  accessChanged();
  await recordAudit(actor, {
    action: "object.created",
    objectId: row.id,
    details: { visibility: container.visibility.toLowerCase() },
  });
  const [view] = await viewsOf(caller, [row]);
  return view;
}

/** Title and text, with `change`. */
export async function updateNote(actor: Actor, noteId: string, patch: NotePatch): Promise<NoteView> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { row, view } = await findNote(caller, noteId);
  if (view.access.level !== "change" && view.access.level !== "owner") {
    throw new ServiceError("forbidden", "You may see this note but not change it.");
  }
  // Retention: a redacted note stays redacted (src/server/retention/redaction.ts).
  assertNotRedacted(row);
  assertSameContainer(patch, view);
  if (patch.title === undefined && patch.body === undefined) return view;

  // The rule again in the write itself: access may have ended a moment ago.
  const { count } = await db.note.updateMany({
    where: { AND: [{ id: row.id }, whereAccess(caller.organisationId, caller, "change")] },
    data: {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
    },
  });
  if (count === 0) throw new ServiceError("not_found", "Not found.");
  const changed = await getNote(actor, row.id);
  await recordAudit(actor, { action: "object.updated", objectId: changed.id });
  return changed;
}

/**
 * Moves the note to the trash, with `change`. Only its owner, in the screen,
 * lets the 30 days run or erases it at once (`/trash`, `/api/access/trash`).
 */
export async function deleteNote(actor: Actor, noteId: string): Promise<{ id: string; deleted: true }> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { row, view } = await findNote(caller, noteId);
  if (view.access.level !== "change" && view.access.level !== "owner") {
    throw new ServiceError("forbidden", "You may see this note but not delete it.");
  }
  const ref = { type: "note", id: row.id, organisationId: caller.organisationId };
  const { changed } = await withAccessTx((sql) => writeThing(sql, { ref, caller, op: "trash" }));
  accessChanged();
  if (changed) await recordAudit(actor, { action: "object.deleted", objectId: row.id, details: { trash: true } });
  return { id: row.id, deleted: true };
}

/** So many notes go in one transaction, and in one message to The Brain. */
const EXPIRE_BATCH = 50;

/**
 * WORKER-TRIGGERED (cron-style): erase notes at the place of this Lab that are
 * older than N days. Reachable only through `POST /api/v1/worker/expire-notes`
 * with a WORKER key (`trigger: "worker"` in the manifest); no screen, no tool.
 *
 * It acts as the product itself, not as the key: nobody clicks "for good" here,
 * and the type says that its notes expire (`retention` in the registry). Only
 * notes no person owns; a note with a part of somebody else's stays and counts
 * as not deleted.
 *
 * Every batch asks again whether the writes are open: The Brain is told after
 * each, so many notes take minutes. Closed meanwhile, the run ends well and
 * names the notes it did not come to (`waiting`); the next run finds them.
 */
export async function expireNotes(
  actor: Actor,
  input: ExpireNotesInput,
): Promise<{ deleted: number; expired: number; dryRun: boolean; waiting?: number }> {
  if (actor.door !== "worker") throw new ServiceError("forbidden", "Only a worker key runs this job.");
  await assertWritesOpen(actor.organisationId);
  const { organisationId } = actor;
  const cutoff = new Date(Date.now() - input.olderThanDays * 86_400_000);
  // What an offboarding case holds back stays until the case is decided.
  const ofTheLab = { organisationId, managedBy: placeOf(accessRegistry, organisationId), lockedAt: null };
  const tooOld = { ...ofTheLab, createdAt: { lt: cutoff } };
  // Deletion guard (lab learnings, rule 4): count first; more than the
  // allowed share of these notes in one run is refused.
  const total = await db.note.count({ where: ofTheLab });
  const expired = await db.note.count({ where: tooOld });
  const verdict = checkDeletion({
    toDelete: expired,
    total,
    maxShare: parseMaxShare(process.env.EXPIRE_NOTES_MAX_SHARE),
    allowEmpty: true,
  });
  if (!verdict.ok) {
    throw new ServiceError("conflict", `Refused by the deletion guard (${verdict.reason}): ${expired} of ${total} notes.`);
  }
  if (input.dryRun || expired === 0) return { deleted: 0, expired, dryRun: input.dryRun };

  const product: SystemCaller = { system: true, organisationId, service: "product-sync" };
  const doomed = await db.note.findMany({ where: tooOld, select: { id: true }, orderBy: { id: "asc" } });
  let deleted = 0;
  let waiting = 0;
  for (let from = 0; from < doomed.length; from += EXPIRE_BATCH) {
    try {
      await assertWritesOpen(organisationId);
    } catch (error) {
      if (!endedByPause(error)) throw error;
      waiting = doomed.length - from;
      break;
    }
    const ids = doomed.slice(from, from + EXPIRE_BATCH).map((note) => note.id);
    deleted += await withAccessTx(async (sql) => {
      let gone = 0;
      for (const id of ids) {
        // Somebody may have taken the note over since it was counted. The lock keeps it as it is until the end.
        const still = await sql.query(
          `SELECT 1 FROM notes WHERE id = $1 AND "organisationId" = $2 AND "managedBy" = $3 AND "lockedAt" IS NULL FOR UPDATE`,
          [id, organisationId, ofTheLab.managedBy],
        );
        if (still.length === 0) continue;
        const result = await writeAccess(sql, accessRegistry, {
          ref: { type: "note", id, organisationId }, caller: product, op: "purge", reason: "expired",
        });
        if (result.ok) gone += 1;
        else console.warn(`[notes] expire=skipped note=${id} code=${result.code}`);
      }
      return gone;
    });
  }
  accessChanged();
  if (deleted > 0) {
    await recordAudit(actor, {
      action: `${LAB_KEY}.notes_expired`,
      details: { deleted, olderThanDays: input.olderThanDays },
    });
  }
  return { deleted, expired, dryRun: false, ...(waiting > 0 ? { waiting } : {}) };
}

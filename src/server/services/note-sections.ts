import "server-only";

import type { Prisma } from "@prisma/client";

import { withAccessTx } from "@/lib/access/executor";
import { openThing, requireThing } from "@/lib/access/load";
import { accessChanged } from "@/lib/access/loop";
import { assertWritesOpen } from "@/lib/access/maintenance";
import { ownershipOfNew } from "@/lib/access/ownership";
import { accessRegistry } from "@/lib/access/registry";
import { writeThing } from "@/lib/access/write";
import type { Actor } from "@/lib/actor";
import { recordAudit } from "@/lib/audit";
import { db } from "@/lib/db";
import {
  levelOf,
  thingFromRow,
  whereAccess,
  type Caller,
  type Level,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";
import { assertNotRedacted } from "@/server/retention/redaction";
import type {
  SectionInput,
  SectionUpdate,
} from "@/server/schemas/note-sections";

/**
 * The sections of a note: the example of a thing INSIDE another one. A section
 * follows the list of its note until it gets one of its own, so every question
 * here is asked with the note beside it (`parent`, required). With the note in
 * the trash or locked, all its sections are gone, those with a list of their
 * own included.
 *
 * Sections somebody does not see are never counted or hinted at. Moving a
 * section to another note and changing who sees it is the share dialog's part
 * (`/api/access`), because both change a list.
 */
export interface NoteSectionView {
  id: string;
  /** `null` for somebody who sees this section and not the note around it: the id alone would tell him of the note. */
  noteId: string | null;
  title: string;
  body: string;
  access: { level: Level; own: boolean };
  createdAt: Date;
  updatedAt: Date;
}

const INSIDE_NOTE = { parent: { relation: "note", required: true } } as const;

type SectionRow = Prisma.NoteSectionGetPayload<{ include: { note: true } }>;

function viewOf(caller: Caller, row: SectionRow): NoteSectionView | null {
  const { organisationId } = caller;
  const section = thingFromRow(
    accessRegistry,
    "note_section",
    row,
    organisationId,
  );
  const note = thingFromRow(accessRegistry, "note", row.note, organisationId);
  const level = levelOf(section, organisationId, caller, note);
  if (level === null) return null;
  return {
    id: row.id,
    noteId: levelOf(note, organisationId, caller) === null ? null : row.noteId,
    title: row.title,
    body: row.body,
    access: { level, own: !section.inherits },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The sections of a note the actor sees, oldest first. Without sight of the note there is no list. */
export async function listNoteSections(
  actor: Actor,
  noteId: string,
): Promise<NoteSectionView[]> {
  const { caller } = actor;
  if (
    (await withAccessTx((sql) => openThing(sql, caller, "note", noteId))) ===
    null
  ) {
    throw new ServiceError("not_found", "Not found.");
  }
  const rows = await db.noteSection.findMany({
    where: {
      AND: [
        { noteId },
        whereAccess(caller.organisationId, caller, "see", INSIDE_NOTE),
      ],
    },
    include: { note: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.flatMap((row) => viewOf(caller, row) ?? []);
}

async function findSection(
  caller: Caller,
  sectionId: string,
  noteId?: string,
): Promise<{ row: SectionRow; view: NoteSectionView }> {
  const row = await db.noteSection.findFirst({
    where: {
      AND: [
        { id: sectionId, ...(noteId === undefined ? {} : { noteId }) },
        whereAccess(caller.organisationId, caller, "see", INSIDE_NOTE),
      ],
    },
    include: { note: true },
  });
  const view = row === null ? null : viewOf(caller, row);
  if (row === null || view === null)
    throw new ServiceError("not_found", "Not found.");
  return { row, view };
}

/**
 * Also for somebody who was given this section alone and does not see the note.
 * With `noteId` (the address of the HTTP door): only when it lies in that note.
 */
export async function getNoteSection(
  actor: Actor,
  sectionId: string,
  noteId?: string,
): Promise<NoteSectionView> {
  return (await findSection(actor.caller, sectionId, noteId)).view;
}

/** Needs `change` on the note. The section belongs to nobody of its own and follows the list of its note. */
export async function createNoteSection(
  actor: Actor,
  noteId: string,
  input: SectionInput,
): Promise<NoteSectionView> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { organisationId } = caller;
  const ownership = await ownershipOfNew(caller, "note_section", {
    insideParent: true,
  });
  const id = await withAccessTx(async (sql, tx) => {
    await requireThing(sql, caller, "note", noteId, "change");
    const section = await tx.noteSection.create({
      data: {
        organisationId,
        noteId,
        title: input.title,
        body: input.body,
        createdBy: ownership.createdBy,
      },
      select: { id: true },
    });
    await writeThing(sql, {
      ref: { type: "note_section", id: section.id, organisationId },
      caller,
      op: "create",
      ownership,
    });
    return section.id;
  });
  accessChanged();
  await recordAudit(actor, {
    action: "object.created",
    objectType: "note_section",
    objectId: id,
    objectTitle: input.title,
  });
  return getNoteSection(actor, id);
}

function assertChange(view: NoteSectionView): void {
  if (view.access.level === "change" || view.access.level === "owner") return;
  throw new ServiceError(
    "forbidden",
    "You may see this section but not change it.",
  );
}

/** Needs `change` on the section. */
export async function updateNoteSection(
  actor: Actor,
  sectionId: string,
  patch: SectionUpdate,
): Promise<NoteSectionView> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { row, view } = await findSection(caller, sectionId);
  assertChange(view);
  assertNotRedacted(row);
  // The rule again in the write itself: access may have ended a moment ago.
  const { count } = await db.noteSection.updateMany({
    where: {
      AND: [
        { id: row.id },
        whereAccess(caller.organisationId, caller, "change", INSIDE_NOTE),
      ],
    },
    data: {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
    },
  });
  if (count === 0) throw new ServiceError("not_found", "Not found.");
  const changed = await getNoteSection(actor, row.id);
  await recordAudit(actor, {
    action: "object.updated",
    objectType: "note_section",
    objectId: changed.id,
    objectTitle: changed.title,
  });
  return changed;
}

/** Moves the section to the trash, with `change`. */
export async function deleteNoteSection(
  actor: Actor,
  sectionId: string,
): Promise<{ id: string; deleted: true }> {
  await assertWritesOpen(actor.organisationId);
  const { caller } = actor;
  const { row, view } = await findSection(caller, sectionId);
  assertChange(view);
  const ref = {
    type: "note_section",
    id: row.id,
    organisationId: caller.organisationId,
  };
  const { changed } = await withAccessTx((sql) =>
    writeThing(sql, { ref, caller, op: "trash" }),
  );
  accessChanged();
  if (changed) {
    await recordAudit(actor, {
      action: "object.deleted",
      objectType: "note_section",
      objectId: row.id,
      objectTitle: row.title,
      details: { trash: true },
    });
  }
  return { id: row.id, deleted: true };
}

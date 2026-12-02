import type { Prisma, Visibility } from "@prisma/client";

import {
  canEdit as sharedCanEdit,
  canManage as sharedCanManage,
  canSee as sharedCanSee,
  mayChooseVisibility,
  visibilityWhere,
} from "@/lib/platform-client/core/rules";
import { SEE_ONLY_RULES } from "@/lib/access-extra";
import { hasProductAccess, type AccessContext, type ObjectType } from "@/lib/platform/access";
import { ServiceError } from "@/lib/service-errors";

/**
 * Access model, LEVEL 3 — the CONTAINER on the single row.
 *
 * Every top-level object carries three columns: `visibility`, `ownerUserId`,
 * `collectionId`. Who sees a row follows from them plus what the platform
 * says about the person (collections, individual grants). The rules are the
 * shared ones of beyondles-ai/beyondles-shared (`core/rules.ts`, policy P4 of
 * the access contract):
 *
 *  - visible  = owner (any visibility) OR ORGANISATION with product access OR
 *               COLLECTION with membership OR an individual grant (view or edit)
 *  - editable = visible AND NOT a private row while the organisation switched
 *               "only me" off (it must be moved first) AND (owner OR
 *               ORGANISATION OR COLLECTION with membership OR an EDIT grant).
 *               A view grant never yields edit. A product admin gets NO
 *               superset: an admin who cannot see a private row cannot edit
 *               it either.
 *  - manageable = the owner only: delete, change visibility, change collection,
 *               hand over. An edit right (organisation, collection, edit grant)
 *               is NOT enough.
 *  - a worker key owns nothing, is in no collection and holds no grant, so it
 *    sees and edits ORGANISATION rows only and manages (deletes) none.
 *
 * These are the same rules for the UI, `/api/v1` and MCP: all three go
 * through `visibleWhere` / `canEdit`. Copy this file's shape for every new
 * object type; the `where` fragment is generic over the three columns.
 */

interface ContainerColumns {
  id: string;
  ownerUserId: string;
  visibility: Visibility;
  collectionId: string | null;
  /** Needed only by a see-only rule (src/lib/access-extra.ts); missing = the rule says no. */
  organisationId?: string;
}

/**
 * The Lab's see-only rule for this type (src/lib/access-extra.ts), bound by
 * the frame: only a person (non-empty userId) with product access, never a
 * worker key or an agent. `null` = no extra branch. Read by `canSee` and
 * `visibleWhere` only, never by `canEdit` or `canManage` (block 31).
 */
function seeOnlyFor(ctx: AccessContext, type: ObjectType) {
  const rule = SEE_ONLY_RULES[type];
  if (!rule) return null;
  if (ctx.source === "agent") return null;
  if (typeof ctx.userId !== "string" || ctx.userId === "" || !hasProductAccess(ctx)) return null;
  return { rule, person: { userId: ctx.userId, organisationId: ctx.organisationId } };
}

/** The shared visibility clauses plus the Lab's see-only branch, as one OR. */
function seeWhere(ctx: AccessContext, type: ObjectType): Record<string, unknown> {
  const shared = visibilityWhere(ctx, type);
  const extra = seeOnlyFor(ctx, type);
  if (!extra) return shared;
  const branch = extra.rule.where(extra.person);
  const clauses = Array.isArray(shared.OR) ? (shared.OR as Record<string, unknown>[]) : [];
  return { OR: [...clauses, branch] };
}

/** The see-only branch on a loaded row: same organisation required, fail closed. */
function seeOnlyMatch(ctx: AccessContext, type: ObjectType, row: ContainerColumns): boolean {
  const extra = seeOnlyFor(ctx, type);
  if (!extra) return false;
  const record = row as unknown as Record<string, unknown>;
  if (record.organisationId !== ctx.organisationId) return false;
  try {
    return extra.rule.matches(extra.person, record) === true;
  } catch {
    // A rule that throws on an unexpected row shape grants nothing: fail closed.
    return false;
  }
}

/** Prisma `where` fragment selecting the rows this context may SEE. */
export function visibleWhere(ctx: AccessContext, type: ObjectType): Prisma.NoteWhereInput {
  return { organisationId: ctx.organisationId, ...(seeWhere(ctx, type) as Prisma.NoteWhereInput) };
}

/**
 * May this context SEE the row? Same rule as `visibleWhere`, in memory. A
 * see-only rule needs the row's `organisationId`; without it the rule says no.
 */
export function canSee(ctx: AccessContext, type: ObjectType, row: ContainerColumns): boolean {
  return sharedCanSee(ctx, type, row) || seeOnlyMatch(ctx, type, row);
}

/** May this context CHANGE the row? */
export function canEdit(ctx: AccessContext, type: ObjectType, row: ContainerColumns): boolean {
  return sharedCanEdit(ctx, type, row);
}

/** May this context MANAGE the row (delete it, move it, hand it over)? Owner only. */
export function canManage(ctx: AccessContext, row: Pick<ContainerColumns, "ownerUserId">): boolean {
  return sharedCanManage(ctx, row);
}

/**
 * Which containers may this context choose when creating a row? The shared
 * `mayChooseVisibility` decides each one ("only me" switched off, members not
 * allowed to share with everyone: only the organisation's owners and admins,
 * not the product admin). This Lab adds two facts of its own: a collection
 * is offered only to a member of one, and a context without a person (a
 * worker key) creates nothing private.
 */
export function allowedVisibilities(ctx: AccessContext): Visibility[] {
  const out: Visibility[] = [];
  if (ctx.userId && mayChooseVisibility(ctx, "PRIVATE")) out.push("PRIVATE");
  if (ctx.collections.length > 0 && mayChooseVisibility(ctx, "COLLECTION")) out.push("COLLECTION");
  if (mayChooseVisibility(ctx, "ORGANISATION")) out.push("ORGANISATION");
  return out;
}

/** What a caller may ask for when creating a row; `undefined` = "the default". */
export type ContainerRequest = "private" | "organisation" | undefined;

export interface ChosenContainer {
  visibility: Visibility;
  collectionId: string | null;
}

/**
 * THE container choice for a new row, for every door alike (screen, `/api/v1`,
 * MCP). There is no second default anywhere.
 *
 *  - Nothing requested + a person acts: PRIVATE to that person. The safer
 *    default: a wider container is always an explicit decision.
 *  - Nothing requested + nobody acts (worker key, organisation agent):
 *    refused with `container_required`. There is no private container
 *    without a person, and a machine never widens silently; it names
 *    `organisation` explicitly.
 *  - A collection agent creates in its own collection only and names nothing.
 *  - Anything requested is checked against `allowedVisibilities`.
 */
export function chooseContainer(ctx: AccessContext, requested: ContainerRequest): ChosenContainer {
  if (ctx.source === "agent") {
    const collectionId = ctx.collections[0]?.id;
    if (requested !== undefined || !collectionId) {
      throw new ServiceError("forbidden", "A collection agent creates rows in its own collection only; do not name a visibility.");
    }
    return { visibility: "COLLECTION", collectionId };
  }
  if (requested === undefined) {
    if (!ctx.userId) {
      throw new ServiceError(
        "container_required",
        "Nobody acts behind this credential, so there is no private container. Name the container explicitly (visibility: 'organisation').",
      );
    }
    return { visibility: "PRIVATE", collectionId: null };
  }
  const visibility: Visibility = requested === "organisation" ? "ORGANISATION" : "PRIVATE";
  if (!allowedVisibilities(ctx).includes(visibility)) {
    throw new ServiceError("forbidden", `This key or person may not use the container '${requested}'.`);
  }
  return { visibility, collectionId: null };
}

import type { ObjectType } from "@/lib/platform/access";

/**
 * Lab-owned SEE-ONLY rules (docs/FRAME.md 7c, block 31).
 *
 * The one place where a Lab may ADD a narrow "may see" branch to an object
 * type, for example "an internal participant of a meeting may see that
 * meeting". The template's `canSee` and `visibleWhere` in
 * src/lib/access-rules.ts add these branches; `canEdit` and `canManage` never
 * read them, so a see-only rule can never yield an edit or manage right.
 *
 * The template binds every rule itself, a Lab writes none of this:
 *  - only a PERSON (non-empty `userId`) WITH product access gets the branch;
 *    a worker key, an agent and a person without product access never do;
 *  - the list query keeps `{ organisationId: ctx.organisationId }` around the
 *    whole OR, so a rule cannot reach another organisation;
 *  - in memory, a row whose `organisationId` is missing or foreign is refused
 *    before the rule is asked.
 *
 * Each rule has two forms that must select the same rows (test both):
 *  - `where(person)`: ONE Prisma `where` branch, ORed into the list query;
 *  - `matches(person, row)`: the same rule on a loaded row. A relation the
 *    rule needs that was not loaded counts as "no" (fail closed).
 *
 * The frame check (block 31) fails this file when it imports the database, a
 * door, access-rules or rbac, or uses an access name; the branches stay data.
 *
 * Example (not active):
 *   meeting: {
 *     where: (p) => ({ participants: { some: { isInternal: true, userId: p.userId } } }),
 *     matches: (p, row) => Array.isArray(row.participants) &&
 *       row.participants.some((x) => x?.isInternal === true && x?.userId === p.userId),
 *   },
 */
export interface SeeOnlyPerson {
  userId: string;
  organisationId: string;
}

export interface SeeOnlyRule {
  where(person: SeeOnlyPerson): Record<string, unknown>;
  matches(person: SeeOnlyPerson, row: Record<string, unknown>): boolean;
}

export const SEE_ONLY_RULES: Partial<Record<ObjectType, SeeOnlyRule>> = {};

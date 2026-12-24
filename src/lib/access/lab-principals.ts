import type { LabPrincipals } from "@/lib/platform-client/core/access-list";

/**
 * The groups only THIS Lab knows, for the access lists (Dev #453). Lab-owned.
 *
 * Asked once per request with the person's context, for everybody who carries
 * principals. The template has no groups of its own, so the answer is empty.
 * A Lab with roles in its own tables answers them as `group:<labkey>:…`:
 *
 * ```ts
 * export const labPrincipals: LabPrincipals = async (context, callerKind) => {
 *   const rows = await db.leadership.findMany({
 *     where: { organisationId: context.organisationId, userId: context.userId },
 *   });
 *   return rows.map((team) => P.labGroup(LAB_KEY, "leaders", context.organisationId, team.id));
 * };
 * ```
 *
 * Rules: only groups of this Lab and of the context's organisation (anything
 * else is dropped and reported); throw when the answer is not known, never
 * return a shorter list; no role derived from `productRole` here for a chat or
 * a run, the context already comes without the admin roles then.
 */
export const labPrincipals: LabPrincipals = () => [];

/**
 * Names of own groups that work like an administrator, for example `["hr"]`.
 * An agent that acts for a person never carries them.
 */
export const ADMIN_LIKE_GROUPS: readonly string[] = [];

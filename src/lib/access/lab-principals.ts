import type {
  LabPrincipals,
  LeavingStep,
  MembersOf,
} from "@/lib/platform-client/core/access-list";
import type {
  AccessRoutesConfig,
  AccessServiceConfig,
} from "@/lib/platform-client/next/access-routes";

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
 * return a shorter list; no role derived from `productRole` here for a chat, a
 * run or a personal key, the context already comes without the admin roles then.
 */
export const labPrincipals: LabPrincipals = () => [];

/**
 * Names of own groups that work like an administrator, for example `["hr"]`.
 * An agent that acts for a person never carries them, and a personal key of that
 * person or a program he signed in to neither. Groups that machines carry
 * stand in `machine-groups.ts`.
 */
export const ADMIN_LIKE_GROUPS: readonly string[] = [];

/* ------------------------------------------- What a Lab with groups adds */

/*
 * The template hands in nothing: every export below is `undefined`, and every
 * answer is the one without groups. A Lab writes a function in its place.
 * `routes.ts`, `sources.ts`, `outbox.ts` and `service.ts` in `src/server/access`
 * pass them on, so nothing is changed there.
 *
 * The registry imports this file, so it may not reach anything that is for the
 * server alone (tests/unit/parity.test.ts). `@/lib/db` is fine.
 */

/**
 * The user ids of a group of this Lab, `null` for every principal it does not
 * know. Read for the messages to whoever manages a thing, for "who can still see
 * this", and for the number of people. Without it nobody knows who is in a
 * group. A share with a group sends no message, as with the whole company.
 */
export const membersOf: MembersOf | undefined = undefined;

/** The names of these groups for the dialog. Leave out what is no group of this organisation. */
export const labGroupLabels: AccessRoutesConfig["labGroupLabels"] = undefined;

/**
 * THE GUARD. May this caller put these groups on a list? Asked at every save,
 * whether he searched or not. Answer `{ ok: true, label }` only for a group that
 * exists in `caller.organisationId`; what is missing in the answer is not saved.
 * Without it no group can be saved.
 */
export const checkLabGroups: AccessRoutesConfig["checkLabGroups"] = undefined;

/**
 * The groups whose name fits the search field of the dialog, only those this
 * caller may know. It gives names and never a right. A Lab that offers groups
 * here hands in the three functions above as well
 * (`tests/support/lab-groups-check.ts`). The type of the thing needs
 * `lab_group` in its `allowed`.
 */
export const labGroups: AccessRoutesConfig["labGroups"] = undefined;

/**
 * The Lab's own step when a person leaves: numbers of open work, its own rows to
 * the successor (or, without one, to the place), and back again. Each function
 * runs inside a transaction and may run more than once for one case, so it has to
 * reach the same end. No network call: set a mark, and a job does it. A
 * `{ code }` from `execute` refuses with 409 and undoes what the step wrote.
 */
export const leaving: LeavingStep | undefined = undefined;

/**
 * Did he have access to this Lab when he left? Needed when somebody can own no
 * thing and still have open work here; else the tables say it.
 */
export const personHadAccess: AccessServiceConfig["personHadAccess"] =
  undefined;

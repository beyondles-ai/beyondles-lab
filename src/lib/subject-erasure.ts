import "server-only";

import type { Actor } from "@/lib/actor";
import { levelOf, type AccessThing } from "@/lib/platform-client/core/access-list";
import { isProductAdmin } from "@/lib/platform/access";

/**
 * Erasure by the customer (docs/FRAME.md 9.4). A Lab that stores personal
 * data of the customer's OWN visitors, contacts, guests or leads (people who
 * are not Suite users) lets the organisation answer a data-protection erasure
 * request itself, inside the Lab, on all three doors:
 *
 *  - erase ONE record (a conversation, a booking, a submission), and
 *  - erase EVERYTHING of one person (by the identifier the Lab stores, for
 *    example the e-mail address, sent in the request BODY, never in the URL).
 *
 * The template stores no such data, so it has no erase function. This file
 * is the permission skeleton every such Lab uses; the reference is an existing Lab
 * (`mayEraseVisitorData` in `src/lib/permissions.ts`,
 * `src/lib/operator-erasure.ts`, `POST /api/v1/contacts/erase`).
 *
 * WHO MAY: a person who SEES the thing the records hang on (its access list
 * decides, `src/lib/access`) AND owns it or is a product admin of this Lab. An
 * edit right is NOT enough: an erasure cannot be undone and answers a request
 * the organisation is accountable for. Refused: company keys, jobs, and every
 * chat, agent and run: there is no human behind them who took the request. A
 * personal key acts as a member: the owner's works, the one of a product admin
 * does not. The SAME function hides the
 * button in the screen and refuses in the service, so nobody sees a button
 * that would be refused.
 *
 * THE AUDIT LINE carries counts only (`erasureAuditDetails`): how many
 * records, messages, files were erased or skipped. Never the address, a name
 * or any text of the erased records.
 */

/** Why an erasure is refused; `null` = allowed. */
export type ErasureRefusal = "no_person" | "agent" | "not_visible" | "not_owner_or_admin";

/** `thing` and `parent` as `openThing` or `loadThing` returns them. */
export function erasureRefusal(actor: Actor, thing: AccessThing, parent: AccessThing | null = null): ErasureRefusal | null {
  const { caller } = actor;
  if (caller.callerKind === "via" || caller.callerKind === "run" || actor.agentLevel !== null) return "agent";
  if (caller.callerKind !== "human" || caller.personUserId === null) return "no_person";
  const level = levelOf(thing, actor.organisationId, caller, parent);
  if (level === null) return "not_visible";
  const admin = caller.context !== null && isProductAdmin(caller.context);
  return level === "owner" || admin ? null : "not_owner_or_admin";
}

/**
 * May this actor erase the data subject's records on this thing? Use it
 * for the button AND in the service. In the service, answer `not_found` for
 * `not_visible` (existence is not revealed) and `forbidden` for the rest.
 */
export function mayEraseSubjectData(actor: Actor, thing: AccessThing, parent: AccessThing | null = null): boolean {
  return erasureRefusal(actor, thing, parent) === null;
}

/**
 * The `details` of the one audit line an erasure writes: whole, non-negative
 * counts only. Anything else (an address, a name, a text) throws, so personal
 * data can never reach the audit trail through this helper.
 */
export function erasureAuditDetails(
  target: "record" | "person",
  counts: Record<string, number>,
): Record<string, string | number> {
  const details: Record<string, string | number> = { target };
  for (const [key, value] of Object.entries(counts)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`erasureAuditDetails: "${key}" is not a count; the audit line carries counts only`);
    }
    details[key] = value;
  }
  return details;
}

/**
 * brain-client: why something is taken out of The Brain. The ONE place of the list (contract 1.5 of
 * The Brain): no other file of a product repeats one of these words.
 *
 * On the old store every forget erases, whatever the reason is. On the new store the reason decides:
 * `retention` erases nothing, `owner_deleted` puts the entry into the trash of the person who
 * decided. So never read `deleted` alone, ask `isForgotten`.
 *
 * This file imports nothing.
 */

export const FORGET_REASONS = [
  /** A person asked for the deletion of his data. */
  "person_request",
  /** The whole company is deleted. */
  "customer_leaves",
  /** A member left and what was private to him goes. Never for a thing that is handed over. */
  "leaver_private",
  /** The source does not allow it any more: an objection, a deletion no person decided. */
  "source_forbids",
  /** A person deleted the thing in the product. Needs `decidedByUserId`. */
  "owner_deleted",
  /** A deadline of the product ran out. What reached the new store stays there. */
  "retention",
] as const;

export type ForgetReason = (typeof FORGET_REASONS)[number];

/** The reasons that name the person who decided. */
export type DecidedForgetReason = "owner_deleted";
const DECIDED: DecidedForgetReason = "owner_deleted";

export function isForgetReason(value: unknown): value is ForgetReason {
  return typeof value === "string" && (FORGET_REASONS as readonly string[]).includes(value);
}

export function needsDecider(reason: ForgetReason): reason is DecidedForgetReason {
  return reason === DECIDED;
}

/** The one warning that takes nothing back. */
const HARMLESS = "finished_after_switch";

/**
 * Is everything the call named gone? `false` when The Brain kept something or said a warning this
 * build does not know: then never report a deletion as done. After a `retention` the new store keeps
 * on purpose; the call is finished then, but nothing was erased.
 */
export function isForgotten(result: { deleted: number; kept?: number; warnings?: readonly string[] }): boolean {
  return (result.kept ?? 0) === 0 && (result.warnings ?? []).every((warning) => warning === HARMLESS);
}

/** The refusals every Lab has words for. */
const KNOWN: ReadonlySet<string> = new Set([
  "not_found",
  "forbidden",
  "invalid_request",
  "conflict",
  "container_required",
  "maintenance",
  "key_frozen",
  "rate_limited",
  "access_unavailable",
  "ai_not_configured",
  "ai_unavailable",
]);

/**
 * The message key for a code of the one mapping (`actionErrorCode`). `extra`:
 * the Lab's own codes, each with a message beside the others. An unknown code
 * never reaches the page.
 */
export const errorKeyOf = (
  code: string,
  extra?: ReadonlySet<string>,
): string => (KNOWN.has(code) || extra?.has(code) ? code : "internal_error");

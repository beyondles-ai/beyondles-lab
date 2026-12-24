/** The refusals the notes screens have words for (`notes.errors.<code>`). */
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

/** The message key for a code of the one mapping (`actionErrorCode`). An unknown code never reaches the page. */
export const errorKeyOf = (code: string): string =>
  KNOWN.has(code) ? code : "internal_error";

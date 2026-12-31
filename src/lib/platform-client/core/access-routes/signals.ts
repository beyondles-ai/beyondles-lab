/**
 * platform-client, access routes: errors a framework throws on purpose (contract 24m.5).
 *
 * Next steers a request with errors: `redirect()`, `notFound()`, a dynamic API used while a page
 * is prerendered, a postponed render. They are no failure and have to reach the framework. Next 15
 * has `unstable_rethrow` for this, Next 14 has nothing, and Express has no Next at all. So they are
 * recognised here by the mark they carry, their `digest`, and nothing is imported.
 *
 * The list is what `unstable_rethrow` of Next 15.5 hands on, and the marks of Next 14.2 beside it.
 */
const MARKS: ReadonlySet<string> = new Set([
  "NEXT_REDIRECT",
  "NEXT_NOT_FOUND", // Next 14
  "NEXT_HTTP_ERROR_FALLBACK", // Next 15: notFound(), forbidden(), unauthorized()
  "DYNAMIC_SERVER_USAGE",
  "BAILOUT_TO_CLIENT_SIDE_RENDERING",
  "HANGING_PROMISE_REJECTION",
]);
const POSTPONED = Symbol.for("react.postpone");
/** Both stand in the text of a postponed render of Next 15, which has no `digest`. */
const POSTPONED_TEXT = ["needs to bail out of prerendering at this point because it used", "nextjs.org/docs/messages/ppr-caught-error"];

function isSignal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { digest, message, $$typeof } = error as { digest?: unknown; message?: unknown; $$typeof?: unknown };
  // The mark stands before the first semicolon; behind it are the address and the status.
  if (typeof digest === "string" && MARKS.has(digest.split(";", 1)[0] as string)) return true;
  return $$typeof === POSTPONED || (typeof message === "string" && POSTPONED_TEXT.every((part) => message.includes(part)));
}

/** First line of every `catch`. Throws a signal again, also one that is the `cause`; returns for every other error. */
export function rethrowSignal(error: unknown): void {
  const seen = new Set<unknown>();
  for (let at = error; !seen.has(at); at = at instanceof Error ? (at as { cause?: unknown }).cause : undefined) {
    if (isSignal(at)) throw at;
    seen.add(at);
  }
}

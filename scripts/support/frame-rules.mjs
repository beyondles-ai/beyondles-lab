/**
 * Rules the frame check applies in both profiles (scripts/check-frame.mjs):
 * profile lab (a Lab built from this template) and profile core (the core
 * products, scripts/support/core-profile.mjs). One list, so both profiles
 * judge a line the same way.
 */

/** SDKs of AI providers: AI goes through the platform door, never directly. */
export const AI_PROVIDER_SDKS = [
  "@anthropic-ai/sdk",
  "openai",
  "@google/generative-ai",
  "@google/genai",
  "@mistralai/mistralai",
];

/** SDKs of mail providers: mail goes through the platform door (POST /api/mail/send). */
export const MAIL_SDKS = ["resend", "nodemailer"];

/** Environment variables of AI providers (keys live on the platform only). */
export const AI_PROVIDER_ENV =
  /\b(ANTHROPIC_API_KEY|OPENAI_API_KEY|GOOGLE_[A-Z_]*API_KEY|MISTRAL_API_KEY|DEEPSEEK_API_KEY)\b/;

/**
 * The platform's own names for AI provider keys (PLATFORM_LLM_OPENAI_KEY and
 * so on). A product that reads them holds provider keys itself.
 */
export const PLATFORM_PROVIDER_KEY_ENV = /\bPLATFORM_LLM_[A-Z0-9_]*_KEY\b/;

/** API hosts of AI providers: a product that calls them bypasses the platform door. */
export const AI_PROVIDER_HOST =
  /\b(api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|api\.mistral\.ai|api\.deepseek\.com)\b/;

/** Environment variables of mail providers. */
export const MAIL_ENV =
  /\b(RESEND_API_KEY|RESEND_ENDPOINT|MAILER_MODE|SMTP_(HOST|PORT|USER|PASS|PASSWORD))\b/;

/** Retired variable names (PLATFORM_SSO_URL became NEXT_PUBLIC_PLATFORM_URL). */
export const RETIRED_ENV = /\bPLATFORM_SSO_URL\b/;

/**
 * The end date of a retired name (block 4, docs/FRAME.md 10.1). Until then
 * ONE file under src/ may still read it, only as the fallback of its
 * replacement (the file names both); never a second file, never a setting in
 * .env.example, Compose or CI. From the day after `until` every read fails.
 * The date is the template's, the same for every Lab.
 */
export const RETIRED_ENV_GRACE = [
  { name: "PLATFORM_SSO_URL", replacedBy: "NEXT_PUBLIC_PLATFORM_URL", until: "2027-01-31" },
];

/** The src files whose only forbidden lines are a grace read of a retired name (at most one file per name). */
export function retiredGraceFiles(files, today = new Date()) {
  const allowed = new Set();
  const day = today.toISOString().slice(0, 10);
  for (const g of RETIRED_ENV_GRACE) {
    if (day > g.until) continue;
    const re = new RegExp(String.raw`\b${g.name}\b`);
    const users = files.filter((f) => re.test(f.code));
    if (users.length !== 1) continue;
    const [only] = users;
    if (only.rel.startsWith("src/") && new RegExp(String.raw`\b${g.replacedBy}\b`).test(only.code)) allowed.add(only.rel);
  }
  return allowed;
}

/** A comment line: it may NAME a rule; reading a forbidden name is the finding. */
export const COMMENT_LINE = /^\s*(#|\/\/|\*|\/\*)/;

/**
 * Swallowed failures (lab learnings, rule 2). An empty handler in any form
 * (`(e: unknown) => {}`, `async () => {}`) or one that returns undefined
 * discards the failure. A fallback value the caller then checks
 * (`res.json().catch(() => null)`, the door clients' way to read a body that
 * may not be JSON) is handling, not swallowing, and passes.
 */
export const SWALLOW = [
  [/catch\s*(\([^)]*\))?\s*\{\s*\}/, "empty catch block"],
  [
    /\.catch\(\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*=>\s*(?:\{\s*\}|(?:undefined|void\s+0)\s*\))/,
    "promise error swallowed by .catch",
  ],
  [/\|\|\s*true\b/, "`|| true` hides a failed command"],
];

/**
 * Owner decision D2 (2026-12-01): a catch that carries a written reason is
 * allowed. The comment inside the catch body must state the reason as a
 * sentence. Placeholder words ("ignore", "swallow", "intentionally", "noop",
 * "fine", "error", ...) are taken out wherever they stand; what remains must
 * hold at least four distinct words of two letters or more, at least two
 * of them outside a small list of filler words ("it", "is", "this", ...),
 * and at least two distinct words of four letters or more outside that list.
 * A to-do marker is never a reason. So "ignore it, it is fine", "We
 * intentionally swallow this error", "do nothing on failure here",
 * "a b c d", "noop" or an empty comment fail.
 */
const PLACEHOLDER_WORDS =
  /\b(?:ignor(?:e|es|ed|ing)|swallow(?:s|ed|ing)?|intentional(?:ly)?|deliberate(?:ly)?|on purpose|no-?op|no op|nothing|empty|silent(?:ly)?|expected|best[- ]effort|ok(?:ay)?|fine|safe|errors?|exceptions?)\b/gi;
const FILLER_WORDS = new Set([
  "it",
  "is",
  "this",
  "the",
  "an",
  "we",
  "to",
  "here",
  "anyway",
  "always",
  "that",
  "be",
  "and",
  "or",
  "so",
  "just",
]);
const TODO_MARKER = /\b(?:todo|fixme|xxx|tbd|hack)\b/i;
const TOOL_DIRECTIVE =
  /^\s*(?:eslint-disable|eslint-enable|@ts-|prettier-ignore|istanbul|c8 )/i;

/** The comments of `text` (line and block comments), each trimmed, tool directives left out. */
export function commentsIn(text) {
  return [...String(text).matchAll(/\/\/([^\n]*)|\/\*([\s\S]*?)\*\//g)]
    .map((m) =>
      (m[1] ?? m[2] ?? "")
        .split("\n")
        .map((l) => l.replace(/^\s*\*+\s?/, "").trim())
        .join(" ")
        .trim(),
    )
    .filter((c) => c && !TOOL_DIRECTIVE.test(c));
}

/** Is `comment` a written reason (a sentence), not a placeholder? */
export function isWrittenReason(comment) {
  const text = String(comment).replace(/\s+/g, " ").trim();
  if (!text || TODO_MARKER.test(text)) return false;
  const rest = text.replace(PLACEHOLDER_WORDS, " ");
  const words = new Set(
    (rest.match(/[\p{L}][\p{L}'’-]*/gu) ?? [])
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 2),
  );
  const meaningful = [...words].filter((w) => !FILLER_WORDS.has(w));
  const long = meaningful.filter((w) => w.length >= 4);
  return words.size >= 4 && meaningful.length >= 2 && long.length >= 2;
}

/** The reason written in a catch body (`slice` is the raw text of the match), or null. */
export function catchReason(slice) {
  const text = commentsIn(slice).join(" ");
  return isWrittenReason(text) ? text : null;
}

/** Light only, no dark mode (closed-pages design, card #350). */
export const DARK_MODE = [
  // Anything that follows the colon directly is a variant (`dark:bg-x`,
  // `dark:*:x`, `dark:2xl:x`, `dark:@lg:x`); only an object key, where a
  // space, a quote or a brace follows (`dark: "#000"`, `dark: {`), is no class.
  [/(^|[\s"'`{(])dark:(?![\s"'`{,}]|$)/, "dark: class (light only, no dark mode)"],
  [/prefers-color-scheme/, "prefers-color-scheme (light only)"],
  [/color-scheme:\s*dark/, "color-scheme: dark (light only)"],
  // `@custom-variant dark (&:not(*));` switches the variant off: it matches nothing.
  [/@custom-variant\s+dark(?!\s*\(\s*&:not\(\s*\*\s*\)\s*\)\s*;)/, "dark variant (light only)"],
  [
    /next-themes|\bThemeProvider\b|\buseTheme\b/,
    "theme switching (light only)",
  ],
];

/** Both message trees as sorted dotted keys. */
export function messageKeys(obj, prefix = "") {
  return Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === "object"
      ? messageKeys(v, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

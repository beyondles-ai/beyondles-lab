/**
 * Customer-surface rules (docs/FRAME.md 9.1 and 9.6), used by
 * `npm run check:frame` (block 15, every finding FAILS) and by
 * tests/unit/customer-surfaces.test.ts, so both read the same rule.
 *
 *  1. No AI cost on a customer surface (9.1): a field of the three doors
 *     (the zod schemas in `src/server/schemas`, the `/api/v1` routes, the MCP
 *     catalogue in `src/lib/mcp`) or a message key named like a token count,
 *     or like cost, euro or cents together with usage, AI, model, credit,
 *     door or platform, and a message text with a token count or a euro
 *     amount of AI use, fails. Customers never see what the platform costs.
 *     The customer's own business money (an event budget, personnel cost,
 *     "etwa {amount} EUR") is product data and passes. A name that is a cap
 *     the customer sets (`maxTokens`, `costLimit`, `maxCostCentsPerDay`)
 *     is not flagged: customer-set caps may stay.
 *  2. Prose in the messages (9.6): no dash used as punctuation (" – ", " — ",
 *     " - " between words) and no arrow ("→", "->", "=>") in a text.
 *  3. No usage figure in a Lab (9.1): usage, package and limits are shown in
 *     the Beyondles Suite only. Code that fetches or renders the Suite's usage
 *     (`fetchSuiteUsage`, `packageUsageTile`, `/api/platform/usage-status`,
 *     an import of `suite-usage` or `package-usage-view`) fails.
 *
 * One strictness for every Lab: an internal field that must not reach a
 * customer is named so that it does not read as cost (or it lives outside
 * the three doors' files).
 *
 * Text only, no TypeScript import: the frame check runs with plain Node.
 */

/** Places that make up the three doors' answers (relative to the Lab root). */
export const DOOR_SURFACES = ["src/server/schemas", "src/app/api/v1", "src/lib/mcp"];

/** Words that name money or AI consumption. "token" alone is a credential, not consumption. */
const COST_WORDS = new Set(["cost", "costs", "euro", "euros", "eur", "cent", "cents", "tokens"]);
const TOKEN_COUNT_PARTNERS = new Set(["count", "counts", "usage", "used", "total", "input", "output", "prompt", "completion", "spent"]);

/** `costCents` -> ["cost", "cents"]; `input_tokens` -> ["input", "tokens"]. */
export function identifierWords(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Words that make a name a CAP the customer sets (`maxTokens`,
 * `maxCostCentsPerDay`, `costLimit`): allowed by 9.1, so not flagged.
 */
const CAP_WORDS = new Set(["max", "maximum", "limit", "limits", "cap", "ceiling", "budget"]);

/**
 * Words that tie money to the platform's AI consumption. A cost or euro name
 * fails only together with one of them: the customer's own business money
 * (an event budget `costEstimate`, personnel `costPerHour`, a funding
 * programme's `coveredCosts`) is product data, not what Beyondles charges.
 */
const CONSUMPTION_WORDS = new Set(["usage", "ai", "llm", "model", "models", "credit", "credits", "door", "platform", "inference", "generation", "prompt", "completion"]);

/** Does this field or key name AI consumption or its cost (and is not a cap)? */
export function isCostName(name) {
  const words = identifierWords(name);
  if (words.some((w) => CAP_WORDS.has(w))) return false;
  if (words.includes("tokens") && !words.includes("access") && !words.includes("refresh")) return true;
  if (words.some((w) => COST_WORDS.has(w) && w !== "tokens") && words.some((w) => CONSUMPTION_WORDS.has(w))) return true;
  return words.some(
    (w, i) => w === "token" && (TOKEN_COUNT_PARTNERS.has(words[i - 1]) || TOKEN_COUNT_PARTNERS.has(words[i + 1])),
  );
}

/** A message text that shows a token count, or a euro amount of AI use. */
const TOKEN_TEXT = /\btokens\b/i;
const EURO_TEXT = /€|\bEUR\b|\bEuros?\b/i;
const CONSUMPTION_TEXT = /\b(KI|AI|LLM|Modell|model|Nutzung|usage|Verbrauch|consumption|Credits?|Guthaben)\b/i;
const COST_TEXT = {
  test: (value) => TOKEN_TEXT.test(value) || (EURO_TEXT.test(value) && CONSUMPTION_TEXT.test(value)),
};

/** A dash used as punctuation, or an arrow, inside a text. */
const DASH_TEXT = /\s[–—]\s|\s[–—]$|^[–—]\s|[A-Za-zÄÖÜäöüß]\s-\s[A-Za-zÄÖÜäöüß]/;
const ARROW_TEXT = /→|←|⇒|->|=>/;

/** Every `{ key, value }` of a message tree, dotted keys. */
export function messageEntries(tree, prefix = "") {
  if (!tree || typeof tree !== "object") return [];
  return Object.entries(tree).flatMap(([k, v]) =>
    v && typeof v === "object" ? messageEntries(v, `${prefix}${k}.`) : [{ key: `${prefix}${k}`, value: v }],
  );
}

/** Placeholder names that form a range, compared case-insensitively. */
const RANGE_PAIRS = [
  ["from", "to"],
  ["start", "end"],
  ["min", "max"],
  ["von", "bis"],
];

/**
 * True when two placeholder names form a known pair: `{from}` and `{to}`, or
 * the same name with the pair word swapped (`{startDate}` and `{endDate}`).
 */
function isRangePair(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return RANGE_PAIRS.some(([first, second]) => {
    for (let i = x.indexOf(first); i !== -1; i = x.indexOf(first, i + 1))
      if (x.slice(0, i) + second + x.slice(i + first.length) === y) return true;
    return false;
  });
}

/**
 * `value` with the en dashes that are a range taken out: between digits,
 * times and dates ("9–17", "09:00–17:00", "1.12.–5.12."), or between two
 * placeholders whose names form a known pair ("{from} – {to}"). Any other en
 * dash, also one between two placeholders, stays and counts as punctuation.
 */
export function withoutRanges(value) {
  return value
    .replace(/(\d\.?)\s?–\s?(?=\d)/g, "$1 ")
    .replace(/\{(\w+)\}\s?–\s?\{(\w+)\}/g, (match, a, b) =>
      isRangePair(a, b) ? `{${a}} {${b}}` : match,
    );
}

/**
 * Findings for the messages of one language. Keys of the generated `share`
 * namespace are skipped (beyondles-shared owns them).
 */
export function messageWarnings(label, tree) {
  const out = [];
  for (const { key, value } of messageEntries(tree)) {
    if (key.startsWith("share.")) continue;
    if (key.split(".").some(isCostName)) out.push(`${label} "${key}": the key names cost, euro or tokens; customers never see cost, euro or token counts; rename it or keep it off the customer surfaces (docs/FRAME.md 9.1)`);
    if (typeof value !== "string") continue;
    if (COST_TEXT.test(value)) out.push(`${label} "${key}": the text shows a euro amount or tokens; customers never see cost, euro or token counts; rename it or keep it off the customer surfaces (docs/FRAME.md 9.1)`);
    const prose = withoutRanges(value);
    if (DASH_TEXT.test(prose)) out.push(`${label} "${key}": a dash used as punctuation; write two short sentences or use a comma (docs/FRAME.md 9.6)`);
    if (ARROW_TEXT.test(value)) out.push(`${label} "${key}": an arrow in a text; say it in words (docs/FRAME.md 9.6)`);
  }
  return out;
}

/** Field names declared on one line of TypeScript: `name:`, `"name":`, `name?:`. */
const FIELD = /(?:^|[\s{,(])["']?([A-Za-z_$][\w$]*)["']?\s*\??:(?!:)/g;

/**
 * Findings for the door files. `files` is a list of `{ rel, text }`. Comment
 * lines and block comments are skipped, so a comment may NAME the rule.
 */
export function doorFieldWarnings(files) {
  const out = [];
  for (const { rel, text } of files) {
    const lines = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split("\n");
    lines.forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      const code = line.replace(/(["'`])(?:\\.|(?!\1).)*\1(?!\s*\??:)/g, '""');
      for (const m of code.matchAll(FIELD)) {
        if (isCostName(m[1])) {
          out.push(`${rel}:${i + 1}: field "${m[1]}" names cost, euro or tokens on a customer door; customers never see cost, euro or token counts; rename it or keep it off the customer surfaces (docs/FRAME.md 9.1)`);
        }
      }
    });
  }
  return out;
}

/** Block 15 names (the rules are the same as before; they now fail). */
export const messageFindings = messageWarnings;
export const doorFieldFindings = doorFieldWarnings;

/** Code that fetches or shows the Suite's usage inside a Lab. */
export const USAGE_IN_LAB = [
  [/\bfetchSuiteUsage\b/, "fetches the Suite's usage (fetchSuiteUsage)"],
  [/\bpackageUsageTile\b/, "renders a usage tile (packageUsageTile)"],
  [/\/api\/platform\/usage-status\b/, "calls the Suite's usage endpoint (/api/platform/usage-status)"],
  [/["'`][^"'`]*\b(suite-usage|package-usage-view)["'`]/, "imports the usage view (suite-usage / package-usage-view)"],
];

/**
 * Findings for code files (`[{ rel, text }]`; block comments and comment
 * lines are skipped): a Lab shows no usage figure, usage lives in the Suite.
 */
export function usageInLabFindings(files) {
  const out = [];
  for (const { rel, text } of files) {
    const lines = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const [re, what] of USAGE_IN_LAB)
        if (re.test(line))
          out.push(`${rel}:${i + 1}: ${what}; a Lab shows no usage figure, usage is shown in the Beyondles Suite only (docs/FRAME.md 9.1). Remove it`);
    });
  }
  return out;
}


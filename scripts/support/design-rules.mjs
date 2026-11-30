/**
 * Additions to block 13 of the frame check (closed-pages design, docs/FRAME.md 3a):
 *
 *  - inline colour functions (rgb(), rgba(), hsl(), hsla(), oklch()) outside
 *    the theme mapping of globals.css: colours only from the Beyondles names
 *  - native browser dialogs (alert, confirm, prompt) in a page: unstyled,
 *    English-only, blocking; use the frame's dialog components
 *  - a link to an outside address (`<a href="https://...">`) opens a new tab
 *    with rel="noopener" (the Lab stays open and the other site cannot reach
 *    back into it)
 *
 * Every function takes the code of one file (comments already blanked, line
 * numbers kept) and returns `[{ n, what }]`.
 */
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** A colour function with a literal colour; relative syntax (`oklch(from currentColor ...)`) has none. */
export const INLINE_COLOUR = /(?<![\w-])(rgba?|hsla?|oklch)\((?!\s*from\b)/;

/**
 * The closed-pages surface, where colours come only from the Beyondles names:
 * the pages and components (`src/app/**\/*.tsx`, `src/components/**`) and
 * every stylesheet under src/. Mail and public HTML renderers (src/lib,
 * src/server) must carry literal colours, because mail clients do not read
 * CSS variables; the raw hex and inline colour rules leave them alone.
 */
export const isClosedPagesSurface = (rel) =>
  /^src\/app\/.*\.[jt]sx$/.test(rel) ||
  /^src\/components\//.test(rel) ||
  /^src\/.*\.css$/.test(rel);

/**
 * Owner decision D1 (2026-12-01): the colour rules of block 13 apply only to
 * the pages behind the login and their components. Out of scope, because
 * they cannot read the Lab's stylesheet:
 *
 *  - public pages: a file under src/app whose address (route groups and
 *    parallel slots taken out) lies under a public path of src/middleware.ts
 *    (`PUBLIC_PATHS`), such as a page rendered with inline styles for a
 *    visitor;
 *  - HTML mail templates, report renderers and embeddable scripts or
 *    widgets, recognised by a folder (`emails/`, `mail/`, `embed/`,
 *    `widgets/`, ...) or a file name (`widget.css`, `mail-theme.ts`,
 *    `report-render.ts`, `embed.js`, ...). Never inside the signed-in route
 *    group `src/app/(app)/`: a page there is a closed page whatever its name.
 *
 * Everything else under src/ keeps every colour rule.
 */
const OUT_OF_SCOPE_FOLDER =
  /^(?:e-?mails?|mails?|mailers?|e-?mail-templates|mail-templates|embeds?|widgets?)(?:\.js)?$/i;
const OUT_OF_SCOPE_NAME =
  /^(?:(?:e-?mails?|mails?|mailers?|embeds?|widgets?)(?:[-_.](?:templates?|layout|theme|render|renderer|frame|html|styles?|js))?|(?:report|pdf)[-_](?:render|renderer|templates?|html|styles?))$/i;

/** The string entries of `PUBLIC_PATHS` in src/middleware.ts (comments ignored). */
export function publicPathsOf(middleware) {
  const text = String(middleware)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const list = /\bPUBLIC_PATHS\b[^=]*=\s*\[([\s\S]*?)\]/.exec(text);
  if (!list) return [];
  return [...list[1].matchAll(/["'`](\/[^"'`]*)["'`]/g)].map((m) => m[1]);
}

/** The address of a file under src/app (its folder, route groups and slots taken out), or null. */
export function appAddressOf(rel) {
  if (!rel.startsWith("src/app/")) return null;
  const segments = rel
    .slice("src/app/".length)
    .split("/")
    .slice(0, -1)
    .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
  return `/${segments.join("/")}`;
}

/** `(rel) => true` for a file outside the colour rules (see above). */
export function colourOutOfScope(publicPaths) {
  const isPublic = (address) =>
    publicPaths.some(
      (p) =>
        p !== "/" &&
        (address === p.replace(/\/+$/, "") ||
          address.startsWith(p.endsWith("/") ? p : `${p}/`)),
    );
  return (rel) => {
    const address = appAddressOf(rel);
    if (address !== null && isPublic(address)) return true;
    if (rel.startsWith("src/app/(app)/")) return false;
    const parts = rel.split("/");
    const base = parts.pop().replace(/\.[^.]+$/, "");
    return (
      parts.some((p) => OUT_OF_SCOPE_FOLDER.test(p)) ||
      OUT_OF_SCOPE_NAME.test(base)
    );
  };
}

/** A CSS mask uses black as "fully shown", not as a colour. */
export const isMaskLine = (line) => /\bmask(-image|-composite)?\s*:/.test(line);

export function inlineColourHits(code) {
  const out = [];
  code.split("\n").forEach((line, i) => {
    if (INLINE_COLOUR.test(line))
      out.push({
        n: i + 1,
        what: "inline colour function: use the Beyondles names from src/app/globals.css",
      });
  });
  return out;
}

const DIALOG =
  /(?<![\w.$])(confirm|alert|prompt)\s*\(|\bwindow\.(confirm|alert|prompt)\s*\(/;

export function nativeDialogHits(code) {
  const out = [];
  code.split("\n").forEach((line, i) => {
    // An import or a function declaration with that name is not a call.
    if (/^\s*(import|export\s+(async\s+)?function|function)\b/.test(line))
      return;
    if (DIALOG.test(line))
      out.push({
        n: i + 1,
        what: "native browser dialog (alert, confirm, prompt): ask in the page with the frame's components, in both languages",
      });
  });
  return out;
}

/** The text of the JSX opening tag that starts at `start` (`<a ...>`), braces and quotes respected. */
function openingTag(code, start) {
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < code.length; i += 1) {
    const c = code[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
    else if (c === ">" && depth === 0) return code.slice(start, i + 1);
  }
  return code.slice(start);
}

export function externalLinkHits(code) {
  const out = [];
  for (const m of code.matchAll(/<a(?=[\s>])/g)) {
    const tag = openingTag(code, m.index);
    if (!/\bhref\s*=\s*\{?\s*["'`]https?:\/\//.test(tag)) continue;
    const blank = /\btarget\s*=\s*\{?\s*["'`]_blank["'`]/.test(tag);
    const rel = /\brel\s*=\s*\{?\s*["'`][^"'`]*\bnoopener\b/.test(tag);
    if (!blank || !rel)
      out.push({
        n: lineOf(code, m.index),
        what: 'a link to an outside address needs target="_blank" and rel="noopener noreferrer"',
      });
  }
  return out;
}

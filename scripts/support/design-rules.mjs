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

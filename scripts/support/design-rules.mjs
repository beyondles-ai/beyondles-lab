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
 *  - HTML mail templates, report renderers and embeddable scripts,
 *    recognised by a folder (`emails/`, `mail/`, `embed/`, ...) or a file
 *    name (`mail-theme.ts`, `report-render.ts`, `embed.js`, ...);
 *  - embeddable widget assets: a `widget`/`widgets` folder or file name
 *    exempts only a script or stylesheet (`widget.css`, `widgets/loader.js`),
 *    never a React component (`.tsx`, `.jsx`), because a dashboard tile is
 *    a closed component whatever its name.
 *
 * Never inside the signed-in route group `src/app/(app)/`: its layout
 * requires access, so everything there is closed, whatever its name and
 * whatever PUBLIC_PATHS says. A page or component anywhere else under
 * src/app is out of scope only under a public path: the middleware protects
 * every other path, so a folder or file name (`src/app/mail/page.tsx`) does
 * not exempt it; the name rules apply there only to non-component files such
 * as `src/app/embed.js/route.ts`. And a file that a closed page or a closed
 * component imports, directly or through further imports, keeps the colour
 * rules too (`closedImports`).
 *
 * Everything else under src/ keeps every colour rule.
 */
const OUT_OF_SCOPE_FOLDER =
  /^(?:e-?mails?|mails?|mailers?|e-?mail-templates|mail-templates|embeds?)(?:\.js)?$/i;
const OUT_OF_SCOPE_NAME =
  /^(?:(?:e-?mails?|mails?|mailers?|embeds?)(?:[-_.](?:templates?|layout|theme|render|renderer|frame|html|styles?|js))?|(?:report|pdf)[-_](?:render|renderer|templates?|html|styles?))$/i;
const WIDGET_FOLDER = /^widgets?(?:\.js)?$/i;
const WIDGET_NAME =
  /^widgets?(?:[-_.](?:templates?|layout|theme|render|renderer|frame|html|styles?|js))?$/i;
const COMPONENT_FILE = /\.[jt]sx$/;

/** The string entries of `PUBLIC_PATHS` (src/middleware.ts, src/lib/public-paths-rules.ts, src/lib/public-paths.ts; comments ignored). */
export function publicPathsOf(middleware) {
  const text = String(middleware)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  // Dev #496: the frame list (FRAME_PUBLIC_PATHS) and the Lab's list
  // (LAB_PUBLIC_PATHS, `path:` entries only) count as well.
  const out = [];
  for (const list of text.matchAll(/\b(FRAME_|LAB_)?PUBLIC_PATHS\b[^=]*=\s*\[([\s\S]*?)\]/g)) {
    const pattern = list[1] === "LAB_" ? /\bpath\s*:\s*["'`](\/[^"'`]*)["'`]/g : /["'`](\/[^"'`]*)["'`]/g;
    for (const m of list[2].matchAll(pattern)) out.push(m[1]);
  }
  return out;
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
    // First: the signed-in layout makes everything in (app) closed.
    if (rel.startsWith("src/app/(app)/")) return false;
    const address = appAddressOf(rel);
    if (address !== null && isPublic(address)) return true;
    // A page or component under src/app outside a public path is behind the
    // login (the middleware protects every path that is not public), so a
    // folder or file name never exempts it; only PUBLIC_PATHS decides there.
    if (address !== null && COMPONENT_FILE.test(rel)) return false;
    const parts = rel.split("/");
    const base = parts.pop().replace(/\.[^.]+$/, "");
    if (
      parts.some((p) => OUT_OF_SCOPE_FOLDER.test(p)) ||
      OUT_OF_SCOPE_NAME.test(base)
    )
      return true;
    if (COMPONENT_FILE.test(rel)) return false;
    return parts.some((p) => WIDGET_FOLDER.test(p)) || WIDGET_NAME.test(base);
  };
}

/**
 * The module specifiers `code` imports or re-exports (static and dynamic).
 * With `{ values: true }` a type-only import or re-export (`import type`,
 * `export type`) is left out: it is erased at build and carries nothing.
 */
export function importSpecifiers(code, { values = false } = {}) {
  const out = [];
  const text = String(code);
  for (const m of text.matchAll(
    /\b(?:import|export)\s+(type\s+)?(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/g,
  ))
    if (!(values && m[1])) out.push(m[2]);
  for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g))
    out.push(m[1]);
  return out;
}

const IMPORT_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".css"];

/** The repo path an `@/` or relative import of `fromRel` points to, or null (a package, or no such file). */
export function resolveImport(fromRel, spec, exists) {
  let target;
  if (spec.startsWith("@/")) target = `src/${spec.slice(2)}`;
  else if (spec.startsWith("./") || spec.startsWith("../")) {
    const parts = fromRel.split("/").slice(0, -1);
    for (const seg of spec.split("/")) {
      if (seg === "..") parts.pop();
      else if (seg !== ".") parts.push(seg);
    }
    target = parts.join("/");
  } else return null;
  const candidates = [
    target,
    ...IMPORT_EXTENSIONS.map((e) => `${target}${e}`),
    ...IMPORT_EXTENSIONS.map((e) => `${target}/index${e}`),
  ];
  return candidates.find((c) => /\.[a-z]+$/i.test(c) && exists(c)) ?? null;
}

/**
 * D1, closed by imports: a file that a closed page or a closed component
 * imports is part of that page, so a name or a folder does not exempt it.
 * Returns a Map `exempt file -> the closed file that imports it`, followed
 * through every further import, in scope or not (a closed page -> lib/ui.ts
 * -> mail/classes.ts, or a closed page -> widgets/a.tsx -> widgets/b.css).
 * Closed importers are the pages and components inside the colour rules:
 * `src/app/**\/*.tsx|jsx` and `src/components/**`.
 *
 * Only imports that can carry a colour to a page count: a type-only import
 * is not followed, and the walk follows only stylesheet imports out of server
 * code (`isServerCode`).
 * A mail template behind a server action never reaches the page; a server
 * helper that returns class names is a review finding.
 */
export function closedImports(files, read, exists, outOfScope) {
  const pulled = new Map();
  const isCode = (rel) => /\.(?:[jt]sx?|mjs)$/.test(rel);
  const isClosedImporter = (rel) =>
    /\.[jt]sx?$/.test(rel) &&
    (/^src\/app\/.*\.[jt]sx$/.test(rel) || rel.startsWith("src/components/")) &&
    !outOfScope(rel);
  // origin: every reached file -> the closed file whose imports reach it.
  const origin = new Map();
  // Server code reached from a page: its own code is not followed, but a
  // stylesheet it imports still ships with the page.
  const server = new Set();
  let queue = files.filter(isClosedImporter);
  for (const rel of queue) origin.set(rel, rel);
  while (queue.length > 0) {
    const next = [];
    for (const importer of queue)
      for (const spec of importSpecifiers(read(importer), { values: true })) {
        const target = resolveImport(importer, spec, exists);
        if (!target || origin.has(target)) continue;
        if (server.has(importer) && isCode(target)) continue;
        if (isCode(target) && isServerCode(target, read(target))) {
          origin.set(target, origin.get(importer));
          server.add(target);
          next.push(target);
          continue;
        }
        origin.set(target, origin.get(importer));
        if (outOfScope(target)) pulled.set(target, origin.get(importer));
        if (isCode(target)) next.push(target);
      }
    queue = next;
  }
  return pulled;
}

/**
 * Server code: a file under `src/server/`, a file whose first statement is
 * "use server", or a file that imports "server-only". It runs on the server
 * and hands a page data, never a class list of its own; a stylesheet it
 * imports is still followed (`closedImports`).
 */
export function isServerCode(rel, code) {
  if (rel.startsWith("src/server/")) return true;
  const text = String(code);
  return (
    /^\s*["']use server["']/.test(text) ||
    /^\s*import\s+["']server-only["']/m.test(text)
  );
}

/** A CSS mask uses black as "fully shown", not as a colour. */
export const isMaskLine = (line) => /\bmask(-image|-composite)?\s*:/.test(line);

const MASK_PROPERTY = /^(?:-webkit-)?mask(?:-image|-composite)?$/;

/**
 * The 0-based line indexes of a stylesheet that belong to a mask
 * declaration, each declaration read as one unit up to its `;` (a
 * `linear-gradient(` may span lines). A mask declaration is `mask`,
 * `mask-image` or `mask-composite` (also with `-webkit-`), or a custom
 * property that a mask declaration reads with `var(--name)` and no visible
 * declaration reads. Black in a mask is alpha, never a visible colour.
 */
export function maskLineIndexes(css) {
  const text = String(css);
  const decls = [];
  for (const m of text.matchAll(
    /(?<![\w-])(--[\w-]+|-?[a-zA-Z][\w-]*)\s*:([^;{}]*)/g,
  ))
    decls.push({
      prop: m[1],
      reads: [...m[2].matchAll(/var\(\s*(--[\w-]+)/g)].map((v) => v[1]),
      start: m.index,
      end: m.index + m[0].length,
    });
  const isCustom = (d) => d.prop.startsWith("--");
  const visible = new Set(
    decls
      .filter((d) => !isCustom(d) && !MASK_PROPERTY.test(d.prop))
      .flatMap((d) => d.reads),
  );
  // A custom property a visible custom property reads is painted too.
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of decls)
      if (isCustom(d) && visible.has(d.prop))
        for (const name of d.reads)
          if (!visible.has(name)) {
            visible.add(name);
            grew = true;
          }
  }
  const masked = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const d of decls) {
      if (!MASK_PROPERTY.test(d.prop) && !masked.has(d.prop)) continue;
      for (const name of d.reads)
        if (!visible.has(name) && !masked.has(name)) {
          masked.add(name);
          grew = true;
        }
    }
  }
  const lineAt = (i) => text.slice(0, i).split("\n").length - 1;
  const lines = new Set();
  for (const d of decls)
    if (MASK_PROPERTY.test(d.prop) || (isCustom(d) && masked.has(d.prop)))
      for (let n = lineAt(d.start); n <= lineAt(d.end); n += 1) lines.add(n);
  return lines;
}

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

/**
 * A colour set in an inline style object of a closed page
 * (`style={{ background: stage.color }}`). A colour the customer stored is
 * data and goes through `customerColourStyle()` / `<CustomerColour>`
 * (src/lib/customer-colour.ts), which checks it is a hex colour; a UI colour
 * is a Beyondles class. Passes: a theme variable (`"var(--bad)"`), the
 * keywords `transparent`, `currentColor`, `inherit`, and a spread of the
 * helper (`{ ...customerColourStyle(label.colour), width: 8 }`). A style
 * object built in a variable first is left to the review.
 */
const STYLE_COLOUR_PROPS =
  /(?<![\w-])(color|background|backgroundColor|borderColor|border(?:Top|Right|Bottom|Left)Color|outlineColor|fill|stroke|accentColor|caretColor|textDecorationColor)\s*:\s*/g;
const STYLE_COLOUR_OK = /^(["'`])(?:var\(--[\w-]+\)|transparent|currentColor|inherit)\1$/;

export function inlineStyleColourHits(code) {
  const out = [];
  for (const m of code.matchAll(/\bstyle\s*=\s*\{\s*\{/g)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    let quote = null;
    for (; i < code.length && depth > 0; i += 1) {
      const c = code[i];
      if (quote) {
        if (c === "\\") i += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{" || c === "(" || c === "[") depth += 1;
      else if (c === "}" || c === ")" || c === "]") depth -= 1;
    }
    const body = code.slice(start, i - 1);
    // A spread that brings its own colour (`...{ color: x }`,
    // `...(on ? { background: x } : {})`) is a colour from code too; only a
    // spread of the helper passes.
    for (const s of body.matchAll(/\.\.\.\s*/g)) {
      const before = body.slice(0, s.index);
      const level = [...before].reduce((d, c) => d + ("{([".includes(c) ? 1 : ")}]".includes(c) ? -1 : 0), 0);
      if (level !== 0) continue;
      const rest = body.slice(s.index + s[0].length);
      let d = 0;
      let end = rest.length;
      for (let k = 0; k < rest.length; k += 1) {
        const c = rest[k];
        if ("{([".includes(c)) d += 1;
        else if (")}]".includes(c)) d -= 1;
        else if (c === "," && d === 0) {
          end = k;
          break;
        }
      }
      const expr = rest.slice(0, end);
      if (/^customerColourStyle\s*\(/.test(expr)) continue;
      if (new RegExp(STYLE_COLOUR_PROPS.source).test(expr))
        out.push({
          n: lineOf(code, start + s.index),
          what: "inline colour from code (a spread that sets a colour): a colour the customer stored goes through customerColourStyle() or <CustomerColour> (src/lib/customer-colour.ts)",
        });
    }
    for (const p of body.matchAll(STYLE_COLOUR_PROPS)) {
      // Only properties at the top level of the object.
      const before = body.slice(0, p.index);
      const level = [...before].reduce((d, c) => d + ("{([".includes(c) ? 1 : ")}]".includes(c) ? -1 : 0), 0);
      if (level !== 0) continue;
      const rest = body.slice(p.index + p[0].length);
      const value = rest.split(/,(?![^(]*\))|\n/)[0].trim();
      if (STYLE_COLOUR_OK.test(value)) continue;
      // A quoted hex literal is already the raw hex rule's finding (one finding per cause).
      if (/^(["'`])#[0-9a-fA-F]{3,8}\1$/.test(value)) continue;
      out.push({
        n: lineOf(code, start + p.index),
        what: `inline colour from code (${p[1]}: ${value}): a UI colour is a Beyondles class; a colour the customer stored goes through customerColourStyle() or <CustomerColour> (src/lib/customer-colour.ts)`,
      });
    }
  }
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

const HEX_LITERAL = /(["'`])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\1/g;
const CUSTOMER_COLOUR_PROPS = ["value", "defaultValue", "placeholder"];
/** A constant that holds a customer's default brand colour (DEFAULT_BRAND_COLOUR, defaultBrandColor). */
const BRAND_DEFAULT_NAME = /^(default_?brand_?colou?r|DEFAULT_BRAND_COLOU?R)$/i;

/**
 * The value spans of `value=`, `defaultValue=` and `placeholder=` in one JSX
 * opening tag: `[start, end]` offsets relative to the tag.
 */
function customerColourPropSpans(tag) {
  const spans = [];
  for (const m of tag.matchAll(/\s(value|defaultValue|placeholder)\s*=\s*/g)) {
    if (!CUSTOMER_COLOUR_PROPS.includes(m[1])) continue;
    const start = m.index + m[0].length;
    const open = tag[start];
    if (open === '"' || open === "'") {
      const end = tag.indexOf(open, start + 1);
      if (end !== -1) spans.push([start, end + 1]);
    } else if (open === "{") {
      let depth = 0;
      for (let i = start; i < tag.length; i += 1) {
        if (tag[i] === "{") depth += 1;
        else if (tag[i] === "}" && --depth === 0) {
          spans.push([start, i + 1]);
          break;
        }
      }
    }
  }
  return spans;
}

/**
 * Blanks the hex literals that are customer data, not a UI colour (block 13):
 * a hex literal passed to `value`, `defaultValue` or `placeholder` of an
 * `<input type="color">`, and the hex value of a constant named like a default
 * brand colour (`DEFAULT_BRAND_COLOUR`) that the file uses ONLY in those props
 * of an `<input>`. A hex anywhere else (className, style, any other prop or
 * element) stays visible to the hex rule. Line numbers are kept.
 */
export function maskCustomerColourHex(code) {
  const blankAt = new Set();
  const inputSpans = [];
  for (const m of code.matchAll(/<input(?=[\s/>])/g)) {
    const tag = openingTag(code, m.index);
    const isColour = /\stype\s*=\s*\{?\s*["']color["']/.test(tag);
    for (const [s, e] of customerColourPropSpans(tag)) {
      const span = [m.index + s, m.index + e];
      inputSpans.push(span);
      if (!isColour) continue;
      for (const h of code.slice(span[0], span[1]).matchAll(HEX_LITERAL))
        blankAt.add(span[0] + h.index);
    }
  }
  const inSpan = (i) => inputSpans.some(([s, e]) => i >= s && i < e);
  for (const m of code.matchAll(
    /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*(["'`]#[0-9a-fA-F]{3,8}["'`])/g,
  )) {
    const name = m[1];
    if (!BRAND_DEFAULT_NAME.test(name)) continue;
    const uses = [...code.matchAll(new RegExp(`(?<![\w$.])${name}(?![\w$])`, "g"))].filter(
      (u) => u.index !== m.index + m[0].indexOf(name),
    );
    if (uses.length > 0 && uses.every((u) => inSpan(u.index)))
      blankAt.add(m.index + m[0].length - m[2].length);
  }
  if (blankAt.size === 0) return code;
  let out = code;
  for (const i of blankAt) {
    const len = /^["'`]#[0-9a-fA-F]+["'`]/.exec(out.slice(i))?.[0].length ?? 0;
    out = out.slice(0, i) + " ".repeat(len) + out.slice(i + len);
  }
  return out;
}

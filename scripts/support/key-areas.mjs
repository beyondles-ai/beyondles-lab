/**
 * The key areas rule (card #495, docs/FRAME.md 5.3a): every function of a
 * Lab belongs to one product AREA, and the Lab publishes its function
 * catalogue. The text half of the rule; the runtime half is the parity test
 * (`manifestProblems(catalogueInput())` must be empty), which also sees
 * entries built by helper functions.
 *
 * Used by `npm run check:frame` (block 32) and by
 * tests/unit/key-areas.test.ts, so both read the same rule:
 *
 *  1. `src/lib/areas.ts` declares the areas with `defineAreas([...])`: 1 to
 *     15 areas, each with an id matching `^[a-z][a-z0-9_]{1,30}$` (never
 *     `read` or `write`, no repeat) and a title with an English AND a German
 *     text.
 *  2. Every entry of `FUNCTIONS` in `src/server/functions.manifest.ts`
 *     declares `area: "<id>"` with one of those ids, and every area has at
 *     least one entry. Entries spread in from constant objects in other
 *     files (`...CORE_FUNCTIONS`) are read too; a spread that cannot be
 *     read fails.
 *  3. Collision rule: no area id `A` with an extra scope `A:read` or
 *     `A:write` in `LAB_SCOPES` (`src/lib/scopes.ts`), nor with a legacy
 *     name the Lab adds to `vocabulary` in `src/server/function-catalogue.ts`.
 *  4. The route `src/app/api/v1/functions.json/route.ts` serves the
 *     catalogue (`functionCatalogueResponse`).
 *  5. `src/instrumentation.ts` starts the publisher
 *     (`startCataloguePublisher()` from `src/lib/platform/function-catalogue.ts`,
 *     which calls the shared `startFunctionCataloguePublisher`).
 *
 * A missing manifest, scopes file or instrumentation fails: the rule never
 * skips silently. Text only, no TypeScript import: the frame check runs
 * with plain Node.
 */
import { manifestEntries } from "./memory-door.mjs";

const AREAS_FILE = "src/lib/areas.ts";
const MANIFEST = "src/server/functions.manifest.ts";
const SCOPES_FILE = "src/lib/scopes.ts";
const ROUTE = "src/app/api/v1/functions.json/route.ts";
const INSTRUMENTATION = "src/instrumentation.ts";
const PUBLISHER = "src/lib/platform/function-catalogue.ts";
const CATALOGUE = "src/server/function-catalogue.ts";

export const AREA_ID = /^[a-z][a-z0-9_]{1,30}$/;
const RESERVED = ["read", "write"];
const MAX_AREAS = 15;

/** Code without block and line comments (a comment may name a rule). */
function code(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Index after the string literal that starts at `i`. */
function skipString(src, i) {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") j += 2;
    else if (src[j] === quote) return j + 1;
    else j += 1;
  }
  return src.length;
}

/**
 * The top-level `{...}` objects inside the bracket that opens at `open`
 * (`[` or `(`), as texts. Strings are stepped over, so a brace inside a text
 * is no brace.
 */
function topLevelObjects(src, open) {
  const objects = [];
  let depth = 0;
  let start = -1;
  for (let i = open; i < src.length;) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(src, i);
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth += 1;
      if (c === "{" && depth === 2) start = i;
    } else if (c === ")" || c === "]" || c === "}") {
      if (c === "}" && depth === 2 && start >= 0) {
        objects.push(src.slice(start, i + 1));
        start = -1;
      }
      depth -= 1;
      if (depth === 0) return objects;
    }
    i += 1;
  }
  return objects;
}

/** The string value of `key: "..."` directly in `text`, or undefined. */
function stringProp(text, key) {
  const match = new RegExp(
    `\\b${key}\\s*:\\s*(["'\`])((?:\\\\.|(?!\\1).)*)\\1`,
  ).exec(text);
  return match ? match[2] : undefined;
}

/** The `{...}` text of `key: { ... }` in `text`, or undefined. */
function objectProp(text, key) {
  const at = new RegExp(`\\b${key}\\s*:\\s*\\{`).exec(text);
  if (!at) return undefined;
  const open = at.index + at[0].length - 1;
  return topLevelObjects(`[${text.slice(open)}`, 0)[0];
}

/** The declared areas: `[{ id, en, de }]`, or null when there is no `defineAreas([...])`. */
export function readAreas(text) {
  const clean = code(text);
  const at = /\bdefineAreas\s*\(\s*\[/.exec(clean);
  if (!at) return null;
  const open = at.index + at[0].length - 1;
  return topLevelObjects(clean, open).map((object) => {
    // The title is the first `title: { ... }`; the description has its own key.
    const title = objectProp(object, "title") ?? "";
    return {
      id: stringProp(
        object.replace(/\b(title|description)\s*:\s*\{[^}]*\}/g, ""),
        "id",
      ),
      en: stringProp(title, "en"),
      de: stringProp(title, "de"),
    };
  });
}

/** The extra scope names of `LAB_SCOPES` in `src/lib/scopes.ts`. */
function labScopeNames(text) {
  const clean = code(text);
  const at = /\bLAB_SCOPES\s*=\s*\{/.exec(clean);
  if (!at) return [];
  const body =
    topLevelObjects(`[${clean.slice(at.index + at[0].length - 1)}`, 0)[0] ?? "";
  return [...body.matchAll(/(["'])([a-z][a-z0-9_]*:[a-z0-9_:-]+)\1\s*:/g)].map(
    (m) => m[2],
  );
}

/**
 * The scope-shaped names written into the `vocabulary: [...]` array of
 * `src/server/function-catalogue.ts` (legacy names next to
 * `SCOPE_MODEL.ALL_SCOPES`). A plain `vocabulary: SCOPE_MODEL.ALL_SCOPES`
 * adds none.
 */
function vocabularyNames(text) {
  const clean = code(text);
  const at = /\bvocabulary\s*:\s*\[/.exec(clean);
  if (!at) return [];
  const open = at.index + at[0].length - 1;
  let depth = 0;
  let end = clean.length;
  for (let i = open; i < clean.length;) {
    const c = clean[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(clean, i);
      continue;
    }
    if (c === "[") depth += 1;
    else if (c === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
    i += 1;
  }
  return [
    ...clean
      .slice(open, end)
      .matchAll(/(["'`])([a-z][a-z0-9_]*:[a-z0-9_:-]+)\1/g),
  ].map((m) => m[2]);
}

/**
 * The findings of the key areas rule. `io` = `{ read(rel), exists(rel) }`
 * with paths relative to the repo root.
 */
export function keyAreaFindings(io) {
  const findings = [];
  const fail = (message) => findings.push(message);

  // 1. The areas.
  let areas = [];
  if (!io.exists(AREAS_FILE))
    fail(`missing ${AREAS_FILE} (the Lab's areas, card #495)`);
  else {
    const declared = readAreas(io.read(AREAS_FILE));
    if (declared === null)
      fail(
        `${AREAS_FILE} does not declare its areas with defineAreas([...]) from @/lib/doors/areas`,
      );
    else {
      areas = declared;
      if (areas.length < 1 || areas.length > MAX_AREAS)
        fail(
          `${AREAS_FILE} declares ${areas.length} areas; a Lab has 1 to ${MAX_AREAS}`,
        );
      const seen = new Set();
      areas.forEach((area, index) => {
        const label = area.id ? `area "${area.id}"` : `area ${index + 1}`;
        if (!area.id) fail(`${AREAS_FILE}: ${label} has no id: "..."`);
        else if (!AREA_ID.test(area.id) || RESERVED.includes(area.id))
          fail(
            `${AREAS_FILE}: ${label}: the id must match ${AREA_ID} and not be read or write`,
          );
        else if (seen.has(area.id))
          fail(`${AREAS_FILE}: ${label} is declared twice`);
        if (area.id) seen.add(area.id);
        if (!area.en?.trim() || !area.de?.trim())
          fail(
            `${AREAS_FILE}: ${label} needs a title with an English and a German text ({ en: "...", de: "..." })`,
          );
      });
    }
  }
  const ids = areas.map((area) => area.id).filter(Boolean);

  // 2. Every function names one of them; every area has a function.
  if (!io.exists(MANIFEST))
    fail(`missing ${MANIFEST} (every function with its area, card #495)`);
  else {
    const { entries, problems } = manifestEntries(io, MANIFEST);
    problems.forEach(fail);
    const used = new Set();
    for (const entry of entries) {
      const value = entry.props.get("area");
      if (value === undefined) {
        fail(
          `${MANIFEST}: ${entry.name} declares no area (area: "<id>" from ${AREAS_FILE})`,
        );
        continue;
      }
      const id = /^["'`]([^"'`]*)["'`]$/.exec(value)?.[1];
      if (id === undefined)
        fail(
          `${MANIFEST}: ${entry.name}.area must be a string literal, one of ${ids.join(", ") || "the declared areas"}`,
        );
      else if (!ids.includes(id))
        fail(
          `${MANIFEST}: ${entry.name} names the unknown area "${id}" (declared: ${ids.join(", ") || "none"})`,
        );
      else used.add(id);
    }
    // Entries built by helper functions are invisible to this scan; the parity test sees them.
    if (entries.length > 0) {
      for (const id of ids)
        if (!used.has(id))
          fail(`${AREAS_FILE}: area "${id}" has no function in ${MANIFEST}`);
    }
  }

  // 3. The collision rule against the Lab's extra scopes and the legacy
  //    names in the catalogue's vocabulary.
  const extras = new Set();
  if (!io.exists(SCOPES_FILE))
    fail(`missing ${SCOPES_FILE} (the Lab's scopes, card #495)`);
  else for (const name of labScopeNames(io.read(SCOPES_FILE))) extras.add(name);
  const legacy = new Set(
    io.exists(CATALOGUE) ? vocabularyNames(io.read(CATALOGUE)) : [],
  );
  for (const id of ids)
    for (const verb of ["read", "write"]) {
      const name = `${id}:${verb}`;
      if (extras.has(name))
        fail(
          `${AREAS_FILE}: area "${id}" collides with the extra scope "${name}" in ${SCOPES_FILE}; choose another area id`,
        );
      else if (legacy.has(name))
        fail(
          `${AREAS_FILE}: area "${id}" collides with the legacy scope "${name}" in ${CATALOGUE} (vocabulary); choose another area id`,
        );
    }

  // 3b. Doorless areas stay out of the published document (item 13): the
  //     catalogue builds through the template-owned filter.
  if (!io.exists(CATALOGUE))
    fail(`missing ${CATALOGUE} (the function catalogue input)`);
  else if (
    !/buildFunctionCatalogue\s*\(\s*withPublishedAreasOnly\s*\(/.test(
      code(io.read(CATALOGUE)),
    )
  )
    fail(
      `${CATALOGUE} must build the catalogue as buildFunctionCatalogue(withPublishedAreasOnly(...)) so an area without a machine-door function is not published`,
    );

  // 4. The catalogue route.
  if (!io.exists(ROUTE))
    fail(
      `missing ${ROUTE} (GET /api/v1/functions.json, the function catalogue)`,
    );
  else if (!/\bfunctionCatalogueResponse\s*\(/.test(code(io.read(ROUTE))))
    fail(
      `${ROUTE} does not answer with functionCatalogueResponse from @/lib/doors/catalogue`,
    );

  // 5. The publisher at start.
  if (!io.exists(PUBLISHER))
    fail(
      `missing ${PUBLISHER} (pushes the function catalogue to the platform)`,
    );
  else if (
    !/\bstartFunctionCataloguePublisher\s*\(/.test(code(io.read(PUBLISHER)))
  )
    fail(
      `${PUBLISHER} does not start the shared startFunctionCataloguePublisher`,
    );
  if (!io.exists(INSTRUMENTATION))
    fail(
      `missing ${INSTRUMENTATION} (starts the publisher of the function catalogue)`,
    );
  else if (
    !/\bstartCataloguePublisher\s*\(\s*\)/.test(code(io.read(INSTRUMENTATION)))
  )
    fail(
      `${INSTRUMENTATION} does not call startCataloguePublisher() (the function catalogue is never published)`,
    );

  return findings;
}

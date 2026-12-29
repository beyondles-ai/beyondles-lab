import {
  AREA_ID,
  TEXT_MAX,
  areaProblems,
  hasControlCharacter,
  isAreaId,
  isObjectPrototypeName,
  localisedTextProblems,
  type AreaDefinition,
  type LocalisedText,
} from "./areas";
import { isExcluded, type FunctionEffect, type FunctionEntry, type HttpMethod, type InfrastructureRoute } from "./manifest";

/**
 * The FUNCTION CATALOGUE of a product (card #495): what a person choosing a Beyondles key's rights
 * needs to see, built from the product's functions manifest, its areas and its scope texts. Nothing
 * is kept by hand anywhere else: the product serves it at `GET /api/v1/functions.json` and pushes
 * it to the platform (`PUT <PLATFORM_API_URL>/api/registry/self/functions`), the platform turns it
 * into the grantable names, and the Suite's key screen shows it.
 *
 * Version 1 of the document:
 *
 *   { "catalogue": 1, "product": "leadlab", "name": "LeadLab", "baseScopes": ["read", "write"],
 *     "areas":     [{ "id", "title": { en, de }, "description"?: { en, de } }],         declared order
 *     "scopes":    [{ "name", "title", "description"?, "dangerous", "grantable" }],       by name
 *     "functions": [{ "id", "area", "title", "scopes": [...], "rest": { method, path } | null,
 *                     "mcp": { tool } | null, "effects": [...], "humanOnly" }] }        by area, then id
 *
 *  - `effects`: what the manifest names, "cost" (spends money) before "outward" (acts outside the
 *    product), [] for none. `humanOnly`: true = only a person in a signed-in session, never a key,
 *    a token or a run. The builder always writes both; a document from before them has neither,
 *    and there absent means unknown, not none.
 *  - Scope names are SHORT (no product prefix) everywhere in the document.
 *  - Included: every function with a REST door or an MCP door that requires at least one scope.
 *    Left out: screen-only functions, public ones (`scopes: []`) and worker-only ones
 *    (`trigger: "worker"`). `manifestProblems` still checks ALL functions for an area.
 *  - Function title: `entry.title`, else the MCP tool's title (`toolTitles`), else the REST
 *    summary (in both languages), else the function id. German falls back to English.
 *  - No cost, price or rate fields. Limits: `FUNCTION_CATALOGUE_LIMITS`.
 *  - No id, area id, scope name, tool name or product key is a name of the JavaScript object
 *    prototype (`constructor`, `__proto__`, `toString`; `isObjectPrototypeName`).
 *
 * `parseFunctionCatalogue` is the strict reader (platform-api carries a CommonJS port of it with
 * the same limits; both validate `tests/fixtures/function-catalogue.v1.json`).
 *
 * No `node:` import: the builder and the parser may run in a browser bundle; the publisher uses
 * the global `fetch` and `AbortController` (Node 18+, Next).
 */

export type { LocalisedText } from "./areas";

/** The texts and flags of one non-base scope of the product. */
export interface ScopeText {
  title: LocalisedText;
  description?: LocalisedText;
  /**
   * Explicit, default `false`. Set `true` by hand on scopes that delete, erase, send to the outside,
   * cancel, publish, revoke, administer or spend credits. The key screen marks them "sensitive".
   */
  dangerous?: boolean;
  /**
   * Default `true`. `false` for a scope that must never be on a Beyondles key (an owner decision
   * such as ContentLab `posts:publish`, a worker-only or own-key-only scope).
   */
  grantable?: boolean;
}

/** The texts of one base scope (see `FunctionCatalogueInput.baseScopeTexts`). */
export interface BaseScopeText {
  title: LocalisedText;
  description?: LocalisedText;
}

export interface FunctionCatalogueInput {
  /** The product's registry key: `leadlab`, `suite`, `horaizon`, `brain`. */
  product: string;
  /** As customers see it: `LeadLab`; `Beyondles HorAIzon` in full. */
  name: string;
  /** The functions manifest, every entry (also screen-only and worker ones: they need an area too). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  functions: Readonly<Record<string, FunctionEntry<any, any, any>>>;
  areas: readonly AreaDefinition[];
  /** The product's base scopes: `["read", "write"]` in a Lab. */
  baseScopes: readonly string[];
  /** Every NON-base scope the product knows, by its short name. */
  scopes: Readonly<Record<string, ScopeText>>;
  /**
   * Optional texts for base scopes, by name. Needed only for a base scope other than `read` and
   * `write` (InsightLab's `events:read`): the key screen shows its title instead of the raw name.
   * Every name must be a base scope. Written into the document as `baseScopeTexts`, only when set.
   */
  baseScopeTexts?: Readonly<Record<string, BaseScopeText>>;
  /**
   * EVERY scope name the product knows, in the names its manifest uses: its scope model's
   * `ALL_SCOPES` (`defineScopes(...).ALL_SCOPES`), plus any legacy name still stored on keys.
   * Not part of the document. `manifestProblems` uses it for the collision rule, so an extra that
   * only a service checks (`hasScopes(actor.scopes, ["people:write"])`) still blocks the area
   * `people`, and reports every name here that is neither a base scope nor in `scopes`.
   */
  vocabulary: readonly string[];
  /** MCP tool name -> title: the fallback for a function without `title`. */
  toolTitles?: Readonly<Record<string, LocalisedText>>;
  /** Resolves a manifest tool name to the real one, for products that keep template names. */
  toolName?: (tool: string) => string;
}

export interface CatalogueArea {
  id: string;
  title: LocalisedText;
  description?: LocalisedText;
}

export interface CatalogueScope {
  name: string;
  title: LocalisedText;
  description?: LocalisedText;
  dangerous: boolean;
  grantable: boolean;
}

export interface CatalogueBaseScopeText {
  name: string;
  title: LocalisedText;
  description?: LocalisedText;
}

export interface CatalogueFunction {
  id: string;
  area: string;
  title: LocalisedText;
  /** The required scopes, short names, as in the manifest. */
  scopes: string[];
  rest: { method: HttpMethod; path: string } | null;
  mcp: { tool: string } | null;
  /** "cost" before "outward", [] for none. Absent only in a document from before the field. */
  effects?: FunctionEffect[];
  /** Only a person in a signed-in session. Absent only in a document from before the field. */
  humanOnly?: boolean;
}

export interface FunctionCatalogue {
  catalogue: 1;
  product: string;
  name: string;
  baseScopes: string[];
  /** Only when the product gives any; by name. */
  baseScopeTexts?: CatalogueBaseScopeText[];
  areas: CatalogueArea[];
  scopes: CatalogueScope[];
  functions: CatalogueFunction[];
}

export type ParseFunctionCatalogueResult =
  | { ok: true; catalogue: FunctionCatalogue }
  | { ok: false; problems: string[] };

export const FUNCTION_CATALOGUE_VERSION = 1;

export const FUNCTION_CATALOGUE_LIMITS = {
  functions: 600,
  areas: 15,
  scopes: 64,
  baseScopes: 8,
  scopesPerFunction: 16,
  /** Every text (titles, descriptions, the product name, a REST path) at most this long. */
  text: TEXT_MAX,
  /** The whole document as UTF-8 JSON. */
  bytes: 1024 * 1024,
} as const;

/** A registry key: lower case, starts with a letter, 2 to 40 characters (the `scp` prefix rule). */
export const PRODUCT_KEY = /^[a-z][a-z0-9_]{1,39}$/;
/** A short scope name: `read`, `mail:send`, `notes:delete`; at most 60 characters. */
export const SCOPE_NAME = /^[a-z][a-z0-9_]*(?::[a-z0-9_-]+)*$/;
export const SCOPE_NAME_MAX = 60;
/** A function id is the service export's name. */
export const FUNCTION_ID = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** An MCP tool name (`TOOL_NAME_MAX` of `tool-door/markers.ts`). */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
/** A REST path in OpenAPI form, relative to the product. */
export const REST_PATH = /^\/[A-Za-z0-9_\-.~/{}]*$/;
export const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/** Where a product serves its catalogue: public, like `/api/v1/openapi.json`. */
export const FUNCTION_CATALOGUE_ROUTE = "/api/v1/functions.json";
/** Where a product pushes it, at its platform, with its service key. */
export const FUNCTION_CATALOGUE_PUBLISH_PATH = "/api/registry/self/functions";
export const FUNCTION_CATALOGUE_CACHE_CONTROL = "public, max-age=300";
export const FUNCTION_CATALOGUE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": FUNCTION_CATALOGUE_CACHE_CONTROL,
};
/** The catalogue route is not a function of the product: list it in the manifest's infrastructure routes. */
export const FUNCTION_CATALOGUE_INFRASTRUCTURE_ROUTE: InfrastructureRoute = {
  method: "GET",
  path: FUNCTION_CATALOGUE_ROUTE,
  reason: "the function catalogue of the product (#495), generated from this manifest",
};

const MAX_PROBLEMS = 50;
/** Every `FunctionEffect`, in the order the document writes them. */
const EFFECTS: readonly FunctionEffect[] = ["cost", "outward"];

// --- small helpers ------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An OWN property only: nothing inherited (`constructor`, `toString`, a polluted prototype). */
function own(record: unknown, key: string): unknown {
  return isRecord(record) && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function ownKeys(record: unknown): string[] {
  return isRecord(record) ? Object.keys(record) : [];
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isScopeName(value: unknown): value is string {
  return typeof value === "string" && value.length <= SCOPE_NAME_MAX && SCOPE_NAME.test(value) && !isObjectPrototypeName(value);
}

function isProductKey(value: unknown): value is string {
  return typeof value === "string" && PRODUCT_KEY.test(value) && !isObjectPrototypeName(value);
}

function isFunctionId(value: unknown): value is string {
  return typeof value === "string" && FUNCTION_ID.test(value) && !isObjectPrototypeName(value);
}

function isToolName(value: unknown): value is string {
  return typeof value === "string" && TOOL_NAME.test(value) && !isObjectPrototypeName(value);
}

function utf8Length(text: string): number {
  // UTF-8 never needs fewer bytes than UTF-16 code units: the quick bound first.
  if (text.length > FUNCTION_CATALOGUE_LIMITS.bytes) return text.length;
  return new TextEncoder().encode(text).length;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function copyText(value: unknown): LocalisedText {
  return { en: String(own(value, "en") ?? ""), de: String(own(value, "de") ?? "") };
}

/** The first source with a usable English text; German falls back to English. */
function pickTitle(sources: readonly unknown[], fallback: string): LocalisedText {
  for (const source of sources) {
    const en = own(source, "en");
    if (!nonBlank(en)) continue;
    const de = own(source, "de");
    return { en, de: nonBlank(de) ? de : en };
  }
  return { en: fallback, de: fallback };
}

interface Door {
  rest: { method: HttpMethod; path: string; summary: unknown } | null;
  tool: string | null;
}

function doorsOf(entry: unknown, toolName: ((tool: string) => string) | undefined): Door {
  const rest = own(entry, "rest");
  const mcp = own(entry, "mcp");
  const restDoor =
    isRecord(rest) && !isExcluded(rest) && typeof own(rest, "path") === "string" && typeof own(rest, "method") === "string"
      ? { method: own(rest, "method") as HttpMethod, path: own(rest, "path") as string, summary: own(rest, "summary") }
      : null;
  const rawTool = isRecord(mcp) && !isExcluded(mcp) ? own(mcp, "tool") : undefined;
  const tool = typeof rawTool === "string" ? (toolName ? toolName(rawTool) : rawTool) : null;
  return { rest: restDoor, tool };
}

function requiredScopes(entry: unknown): string[] {
  const scopes = own(entry, "scopes");
  return Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [];
}

/** The known effects a list names, each once, in the order of the document. */
function knownEffects(effects: unknown): FunctionEffect[] {
  return Array.isArray(effects) ? EFFECTS.filter((effect) => effects.includes(effect)) : [];
}

/** In the document: a machine door, at least one scope, not worker-only. */
function isIncluded(entry: unknown, doors: Door): boolean {
  return (doors.rest !== null || doors.tool !== null) && requiredScopes(entry).length > 0 && own(entry, "trigger") !== "worker";
}

function functionTitle(id: string, entry: unknown, doors: Door, toolTitles: unknown): LocalisedText {
  const toolTitle = doors.tool !== null ? own(toolTitles, doors.tool) : undefined;
  const summary = doors.rest && nonBlank(doors.rest.summary) ? { en: doors.rest.summary, de: doors.rest.summary } : undefined;
  return pickTitle([own(entry, "title"), toolTitle, summary], id);
}

// --- build --------------------------------------------------------------------------------

/**
 * The catalogue document of one product. Deterministic: areas in declared order, scopes by name,
 * functions by area (declared order) then id. A function without a declared area is left out
 * (`manifestProblems` reports it; the product's parity test fails on it).
 */
export function buildFunctionCatalogue(input: FunctionCatalogueInput): FunctionCatalogue {
  const baseScopes = [...new Set(Array.isArray(input.baseScopes) ? input.baseScopes : [])];
  const base = new Set<string>(baseScopes);

  const areas: CatalogueArea[] = [];
  const areaIndex = new Map<string, number>();
  for (const area of Array.isArray(input.areas) ? input.areas : []) {
    const id = own(area, "id");
    if (!isAreaId(id) || areaIndex.has(id)) continue;
    areaIndex.set(id, areas.length);
    const description = own(area, "description");
    areas.push({
      id,
      title: copyText(own(area, "title")),
      ...(description !== undefined && description !== null ? { description: copyText(description) } : {}),
    });
  }

  const scopes: CatalogueScope[] = ownKeys(input.scopes)
    .filter((name) => !base.has(name))
    .sort(compare)
    .map((name) => {
      const text = own(input.scopes, name);
      const description = own(text, "description");
      return {
        name,
        title: copyText(own(text, "title")),
        ...(description !== undefined && description !== null ? { description: copyText(description) } : {}),
        dangerous: own(text, "dangerous") === true,
        grantable: own(text, "grantable") !== false,
      };
    });

  const baseScopeTexts: CatalogueBaseScopeText[] = ownKeys(input.baseScopeTexts)
    .filter((name) => base.has(name))
    .sort(compare)
    .map((name) => {
      const text = own(input.baseScopeTexts, name);
      const description = own(text, "description");
      return {
        name,
        title: copyText(own(text, "title")),
        ...(description !== undefined && description !== null ? { description: copyText(description) } : {}),
      };
    });

  const functions: CatalogueFunction[] = [];
  for (const id of ownKeys(input.functions)) {
    const entry = own(input.functions, id);
    if (!isRecord(entry)) continue;
    const area = own(entry, "area");
    if (typeof area !== "string" || !areaIndex.has(area)) continue;
    const doors = doorsOf(entry, input.toolName);
    if (!isIncluded(entry, doors)) continue;
    functions.push({
      id,
      area,
      title: functionTitle(id, entry, doors, input.toolTitles),
      scopes: [...new Set(requiredScopes(entry))],
      rest: doors.rest ? { method: doors.rest.method, path: doors.rest.path } : null,
      mcp: doors.tool !== null ? { tool: doors.tool } : null,
      effects: knownEffects(own(entry, "effects")),
      humanOnly: own(entry, "humanOnly") === true,
    });
  }
  functions.sort((a, b) => (areaIndex.get(a.area)! - areaIndex.get(b.area)!) || compare(a.id, b.id));

  return {
    catalogue: FUNCTION_CATALOGUE_VERSION,
    product: input.product,
    name: input.name,
    baseScopes,
    // Only when set: a document without texts keeps its form and hash from before.
    ...(baseScopeTexts.length > 0 ? { baseScopeTexts } : {}),
    areas,
    scopes,
    functions,
  };
}

// --- manifest problems --------------------------------------------------------------------

/**
 * Every reason the product's manifest, areas and scope texts are not ready for the catalogue, as
 * one English line each. [] = fine. Every product's parity test asserts it is empty
 * (`assertNoManifestProblems` in `parity.ts`): this is the "a function without an area fails the
 * build" rule, run on the real manifest object, so entries built by helper functions are covered.
 *
 * Reports: a function without an area or with an unknown one; an area without a function; a bad,
 * reserved or repeated area id; the collision rule (`<area>:read` / `<area>:write` may not be an
 * existing scope name: base, listed, in the vocabulary, or required by any function); a missing
 * `en` or `de` on an area, scope or function title; a required scope, or a vocabulary name, that is
 * neither a base scope nor in `scopes`;
 * fewer than 1 or more than 15 areas; and anything else that would make the built document fail
 * `parseFunctionCatalogue` (names, ids, tools, paths, lengths, limits). Never throws.
 */
export function manifestProblems(input: FunctionCatalogueInput): string[] {
  try {
    return collectManifestProblems(input);
  } catch (error) {
    return [`the manifest could not be checked: ${error instanceof Error ? error.message : String(error)}`];
  }
}

function collectManifestProblems(input: FunctionCatalogueInput): string[] {
  const problems: string[] = [];
  const raw = (isRecord(input) ? input : {}) as Partial<FunctionCatalogueInput>;
  const limits = FUNCTION_CATALOGUE_LIMITS;

  if (!isProductKey(raw.product)) {
    problems.push(`product key "${String(raw.product)}" must match ${PRODUCT_KEY} and not be a prototype name`);
  }
  if (!nonBlank(raw.name) || raw.name.length > limits.text || hasControlCharacter(raw.name)) {
    problems.push(`the product name must be 1 to ${limits.text} characters, without control or direction characters`);
  }

  const baseScopes = Array.isArray(raw.baseScopes) ? raw.baseScopes : [];
  if (!Array.isArray(raw.baseScopes)) problems.push("baseScopes must be a list");
  if (baseScopes.length > limits.baseScopes) problems.push(`the product has more than ${limits.baseScopes} base scopes`);
  for (const name of baseScopes) {
    if (!isScopeName(name)) problems.push(`base scope "${String(name)}": the name must match ${SCOPE_NAME}`);
  }
  const base = new Set<string>(baseScopes.filter((name): name is string => typeof name === "string"));

  problems.push(...areaProblems(raw.areas as readonly unknown[]));
  const areaIds: string[] = [];
  for (const area of Array.isArray(raw.areas) ? raw.areas : []) {
    const id = own(area, "id");
    if (isAreaId(id) && !areaIds.includes(id)) areaIds.push(id);
  }

  if (!isRecord(raw.scopes)) problems.push("scopes must be an object of scope texts");
  const listed = ownKeys(raw.scopes);
  const listedNonBase = listed.filter((name) => !base.has(name)).length;
  if (listedNonBase > limits.scopes) {
    problems.push(`the product lists ${listedNonBase} scopes; at most ${limits.scopes}`);
  }
  for (const name of listed) {
    const text = own(raw.scopes, name);
    if (!isScopeName(name)) {
      problems.push(`scope "${name}": the name must match ${SCOPE_NAME} (at most ${SCOPE_NAME_MAX} characters, no prototype name)`);
    }
    if (base.has(name)) problems.push(`scope "${name}" is a base scope; list only the other scopes`);
    problems.push(...localisedTextProblems(own(text, "title"), `scope "${name}": title`));
    problems.push(...localisedTextProblems(own(text, "description") ?? undefined, `scope "${name}": description`, true));
    for (const flag of ["dangerous", "grantable"]) {
      const value = own(text, flag);
      if (value !== undefined && typeof value !== "boolean") problems.push(`scope "${name}": ${flag} must be true or false`);
    }
  }
  const baseTexts = own(raw, "baseScopeTexts");
  if (baseTexts !== undefined && baseTexts !== null && !isRecord(baseTexts)) {
    problems.push("baseScopeTexts must be an object of base scope texts");
  }
  for (const name of ownKeys(baseTexts)) {
    const text = own(baseTexts, name);
    if (!base.has(name)) problems.push(`base scope text "${name}" names no base scope`);
    problems.push(...localisedTextProblems(own(text, "title"), `base scope text "${name}": title`));
    problems.push(...localisedTextProblems(own(text, "description") ?? undefined, `base scope text "${name}": description`, true));
  }
  const declared = (name: string) => base.has(name) || Object.prototype.hasOwnProperty.call(raw.scopes ?? {}, name);

  const vocabulary: string[] = [];
  if (!Array.isArray(raw.vocabulary)) {
    problems.push("vocabulary must be a list (the scope model's ALL_SCOPES, in the names the manifest uses)");
  }
  for (const name of Array.isArray(raw.vocabulary) ? raw.vocabulary : []) {
    if (!isScopeName(name)) {
      problems.push(`vocabulary name "${String(name)}" must match ${SCOPE_NAME} (at most ${SCOPE_NAME_MAX} characters, no prototype name)`);
      continue;
    }
    vocabulary.push(name);
    if (!declared(name)) {
      problems.push(
        `scope "${name}" is in the product's vocabulary but not in scopes; list it with its texts (grantable: false if it must never be on a key)`,
      );
    }
  }

  if (!isRecord(raw.functions)) problems.push("functions must be an object (the functions manifest)");
  const existing = new Set<string>([...base, ...listed, ...vocabulary]);
  const used = new Set<string>();
  let included = 0;
  for (const id of ownKeys(raw.functions)) {
    const entry = own(raw.functions, id);
    if (!isRecord(entry)) {
      problems.push(`function ${id} is not an object`);
      continue;
    }
    const area = own(entry, "area");
    if (area === undefined || area === null || area === "") problems.push(`function ${id} has no area`);
    else if (typeof area !== "string" || !areaIds.includes(area)) problems.push(`function ${id} names the unknown area "${String(area)}"`);
    else used.add(area);

    const scopes = own(entry, "scopes");
    if (!Array.isArray(scopes)) problems.push(`function ${id}: scopes must be a list`);
    for (const scope of Array.isArray(scopes) ? scopes : []) {
      if (typeof scope !== "string") {
        problems.push(`function ${id}: every scope must be a name`);
        continue;
      }
      existing.add(scope);
      if (!declared(scope)) problems.push(`function ${id} requires the scope "${scope}", which is neither a base scope nor in scopes`);
    }

    const title = own(entry, "title");
    if (title !== undefined) problems.push(...localisedTextProblems(title, `function ${id}: title`));

    const doors = doorsOf(entry, raw.toolName);
    if (!isIncluded(entry, doors)) continue;
    included++;
    if (!isFunctionId(id)) problems.push(`function "${id}": the id must match ${FUNCTION_ID} and not be a prototype name`);
    if (requiredScopes(entry).length > limits.scopesPerFunction) {
      problems.push(`function ${id} requires more than ${limits.scopesPerFunction} scopes`);
    }
    const effects = own(entry, "effects");
    if (effects !== undefined && !Array.isArray(effects)) problems.push(`function ${id}: effects must be a list`);
    for (const effect of Array.isArray(effects) ? effects : []) {
      if (!EFFECTS.includes(effect as FunctionEffect)) {
        problems.push(`function ${id}: effect "${String(effect)}" is not one of ${EFFECTS.join(", ")}`);
      }
    }
    const humanOnly = own(entry, "humanOnly");
    if (humanOnly !== undefined && typeof humanOnly !== "boolean") problems.push(`function ${id}: humanOnly must be true or false`);
    if (doors.tool !== null && !isToolName(doors.tool)) {
      problems.push(`function ${id}: tool "${doors.tool}" must match ${TOOL_NAME} and not be a prototype name`);
    }
    if (doors.rest) {
      if (!HTTP_METHODS.includes(doors.rest.method)) problems.push(`function ${id}: method "${doors.rest.method}" is not one of ${HTTP_METHODS.join(", ")}`);
      if (!REST_PATH.test(doors.rest.path) || doors.rest.path.length > limits.text) {
        problems.push(`function ${id}: path "${doors.rest.path}" must start with / and match ${REST_PATH} (at most ${limits.text} characters)`);
      }
    }
    if (title === undefined) {
      problems.push(...localisedTextProblems(functionTitle(id, entry, doors, raw.toolTitles), `function ${id}: title`));
    }
  }
  if (included > limits.functions) problems.push(`the catalogue would hold ${included} functions; at most ${limits.functions}`);

  for (const id of areaIds) {
    if (!used.has(id)) problems.push(`area "${id}" has no function`);
    for (const verb of ["read", "write"]) {
      const name = `${id}:${verb}`;
      if (existing.has(name)) problems.push(`area "${id}" collides with the existing scope "${name}"; choose another area id`);
    }
  }

  if (problems.length === 0) {
    const parsed = parseFunctionCatalogue(buildFunctionCatalogue(input));
    if (!parsed.ok) problems.push(...parsed.problems.map((line) => `the built catalogue is not valid: ${line}`));
  }
  return problems;
}

// --- parse --------------------------------------------------------------------------------

class Problems {
  readonly lines: string[] = [];
  add(line: string): void {
    if (this.lines.length < MAX_PROBLEMS) this.lines.push(line);
  }
}

function readText(value: unknown, label: string, problems: Problems, optional = false): LocalisedText | undefined {
  if (optional && (value === undefined || value === null)) return undefined;
  const lines = localisedTextProblems(value, label);
  for (const line of lines) problems.add(line);
  return lines.length === 0 ? copyText(value) : undefined;
}

function readList(value: unknown, label: string, max: number, problems: Problems): unknown[] | null {
  if (!Array.isArray(value)) {
    problems.add(`${label} must be a list`);
    return null;
  }
  if (value.length > max) {
    problems.add(`the catalogue may hold at most ${max} ${label}`);
    return null;
  }
  return value;
}

/**
 * The strict reader of a catalogue document (an object, or its JSON text). Unknown fields are
 * dropped, every limit of `FUNCTION_CATALOGUE_LIMITS` is enforced, only own properties are read,
 * and the output is sorted like the builder's (areas as declared, scopes by name, functions by area
 * position then id). `tests/fixtures/function-catalogue.v1.invalid.json` holds one refused document
 * per rule; platform-api's port runs the same list.
 * Refused: another version, names or ids outside their patterns, duplicates, a function whose area
 * or scopes are not declared, an area whose area scope is a declared scope, a function without a
 * machine door or without a scope. Never throws.
 */
export function parseFunctionCatalogue(value: unknown): ParseFunctionCatalogueResult {
  try {
    return parseUnsafe(value);
  } catch {
    return { ok: false, problems: ["the catalogue could not be read"] };
  }
}

function parseUnsafe(value: unknown): ParseFunctionCatalogueResult {
  const limits = FUNCTION_CATALOGUE_LIMITS;
  const tooLarge = { ok: false as const, problems: ["the catalogue is larger than 1 MB"] };
  let doc: unknown = value;
  if (typeof value === "string") {
    if (utf8Length(value) > limits.bytes) return tooLarge;
    try {
      doc = JSON.parse(value);
    } catch {
      return { ok: false, problems: ["the catalogue is not valid JSON"] };
    }
  } else {
    const text = JSON.stringify(value);
    if (typeof text !== "string") return { ok: false, problems: ["the catalogue must be an object"] };
    if (utf8Length(text) > limits.bytes) return tooLarge;
  }
  if (!isRecord(doc)) return { ok: false, problems: ["the catalogue must be an object"] };

  const problems = new Problems();
  if (own(doc, "catalogue") !== FUNCTION_CATALOGUE_VERSION) problems.add(`catalogue must be ${FUNCTION_CATALOGUE_VERSION}`);
  const product = own(doc, "product");
  if (!isProductKey(product)) problems.add(`product must match ${PRODUCT_KEY} and not be a prototype name`);
  const name = own(doc, "name");
  if (!nonBlank(name) || name.length > limits.text || hasControlCharacter(name)) {
    problems.add(`name must be 1 to ${limits.text} characters, without control or direction characters`);
  }

  const baseScopes: string[] = [];
  for (const entry of readList(own(doc, "baseScopes"), "baseScopes", limits.baseScopes, problems) ?? []) {
    if (!isScopeName(entry)) problems.add(`base scope name "${String(entry)}" must match ${SCOPE_NAME}`);
    else if (baseScopes.includes(entry)) problems.add(`base scope name "${entry}" appears twice`);
    else baseScopes.push(entry);
  }

  const baseScopeTexts: CatalogueBaseScopeText[] = [];
  const rawBaseTexts = own(doc, "baseScopeTexts");
  if (rawBaseTexts !== undefined && rawBaseTexts !== null) {
    for (const [index, entry] of (readList(rawBaseTexts, "baseScopeTexts", limits.baseScopes, problems) ?? []).entries()) {
      if (!isRecord(entry)) {
        problems.add(`base scope text ${index + 1} is not an object`);
        continue;
      }
      const scopeName = own(entry, "name");
      if (typeof scopeName !== "string" || !baseScopes.includes(scopeName)) {
        problems.add(`base scope text "${String(scopeName)}" names no base scope`);
        continue;
      }
      if (baseScopeTexts.some((known) => known.name === scopeName)) {
        problems.add(`base scope text "${scopeName}" appears twice`);
        continue;
      }
      const title = readText(own(entry, "title"), `base scope text "${scopeName}": title`, problems);
      const description = readText(own(entry, "description"), `base scope text "${scopeName}": description`, problems, true);
      if (title) baseScopeTexts.push({ name: scopeName, title, ...(description ? { description } : {}) });
    }
  }

  const areas: CatalogueArea[] = [];
  const rawAreas = readList(own(doc, "areas"), "areas", limits.areas, problems);
  if (rawAreas && rawAreas.length < 1) problems.add("the catalogue needs at least 1 area");
  for (const [index, area] of (rawAreas ?? []).entries()) {
    if (!isRecord(area)) {
      problems.add(`area ${index + 1} is not an object`);
      continue;
    }
    const id = own(area, "id");
    if (!isAreaId(id)) {
      problems.add(`area id "${String(id)}" must match ${AREA_ID} and not be read, write or a prototype name`);
      continue;
    }
    if (areas.some((known) => known.id === id)) {
      problems.add(`area id "${id}" appears twice`);
      continue;
    }
    const title = readText(own(area, "title"), `area "${id}": title`, problems);
    const description = readText(own(area, "description"), `area "${id}": description`, problems, true);
    if (title) areas.push({ id, title, ...(description ? { description } : {}) });
  }

  const scopes: CatalogueScope[] = [];
  for (const [index, scope] of (readList(own(doc, "scopes"), "scopes", limits.scopes, problems) ?? []).entries()) {
    if (!isRecord(scope)) {
      problems.add(`scope ${index + 1} is not an object`);
      continue;
    }
    const scopeName = own(scope, "name");
    if (!isScopeName(scopeName)) {
      problems.add(`scope name "${String(scopeName)}" must match ${SCOPE_NAME} (at most ${SCOPE_NAME_MAX} characters, no prototype name)`);
      continue;
    }
    if (baseScopes.includes(scopeName)) {
      problems.add(`scope "${scopeName}" is a base scope; it does not belong in scopes`);
      continue;
    }
    if (scopes.some((known) => known.name === scopeName)) {
      problems.add(`scope name "${scopeName}" appears twice`);
      continue;
    }
    const title = readText(own(scope, "title"), `scope "${scopeName}": title`, problems);
    const description = readText(own(scope, "description"), `scope "${scopeName}": description`, problems, true);
    const dangerous = own(scope, "dangerous");
    const grantable = own(scope, "grantable");
    if (typeof dangerous !== "boolean") problems.add(`scope "${scopeName}": dangerous must be true or false`);
    if (typeof grantable !== "boolean") problems.add(`scope "${scopeName}": grantable must be true or false`);
    if (title && typeof dangerous === "boolean" && typeof grantable === "boolean") {
      scopes.push({ name: scopeName, title, ...(description ? { description } : {}), dangerous, grantable });
    }
  }

  const declaredScopes = new Set<string>([...baseScopes, ...scopes.map((scope) => scope.name)]);
  for (const area of areas) {
    for (const verb of ["read", "write"]) {
      const areaName = `${area.id}:${verb}`;
      if (declaredScopes.has(areaName)) problems.add(`area "${area.id}" collides with the scope "${areaName}"`);
    }
  }

  const functions: CatalogueFunction[] = [];
  const seenIds = new Set<string>();
  for (const [index, fn] of (readList(own(doc, "functions"), "functions", limits.functions, problems) ?? []).entries()) {
    if (!isRecord(fn)) {
      problems.add(`function ${index + 1} is not an object`);
      continue;
    }
    const id = own(fn, "id");
    if (!isFunctionId(id)) {
      problems.add(`function id "${String(id)}" must match ${FUNCTION_ID} and not be a prototype name`);
      continue;
    }
    if (seenIds.has(id)) {
      problems.add(`function id "${id}" appears twice`);
      continue;
    }
    seenIds.add(id);
    let valid = true;
    const area = own(fn, "area");
    if (typeof area !== "string" || !areas.some((known) => known.id === area)) {
      problems.add(`function ${id} names the undeclared area "${String(area)}"`);
      valid = false;
    }
    const title = readText(own(fn, "title"), `function ${id}: title`, problems);
    if (!title) valid = false;

    const required: string[] = [];
    const rawScopes = own(fn, "scopes");
    if (!Array.isArray(rawScopes) || rawScopes.length < 1) {
      problems.add(`function ${id} needs at least one scope`);
      valid = false;
    } else if (rawScopes.length > limits.scopesPerFunction) {
      problems.add(`function ${id} lists more than ${limits.scopesPerFunction} scopes`);
      valid = false;
    } else {
      for (const scope of rawScopes) {
        if (!isScopeName(scope)) {
          problems.add(`function ${id}: scope name "${String(scope)}" must match ${SCOPE_NAME} (no prototype name)`);
          valid = false;
        } else if (!declaredScopes.has(scope)) {
          problems.add(`function ${id} requires the undeclared scope "${scope}"`);
          valid = false;
        } else if (required.includes(scope)) {
          problems.add(`function ${id} lists the scope "${scope}" twice`);
          valid = false;
        } else required.push(scope);
      }
    }

    let rest: CatalogueFunction["rest"] = null;
    const rawRest = own(fn, "rest");
    if (rawRest !== undefined && rawRest !== null) {
      const method = own(rawRest, "method");
      const path = own(rawRest, "path");
      if (typeof method !== "string" || !HTTP_METHODS.includes(method as HttpMethod)) {
        problems.add(`function ${id}: rest.method must be one of ${HTTP_METHODS.join(", ")}`);
        valid = false;
      } else if (typeof path !== "string" || !REST_PATH.test(path) || path.length > limits.text) {
        problems.add(`function ${id}: rest.path must start with / and match ${REST_PATH} (at most ${limits.text} characters)`);
        valid = false;
      } else rest = { method: method as HttpMethod, path };
    }
    let mcp: CatalogueFunction["mcp"] = null;
    const rawMcp = own(fn, "mcp");
    if (rawMcp !== undefined && rawMcp !== null) {
      const tool = own(rawMcp, "tool");
      if (!isToolName(tool)) {
        problems.add(`function ${id}: tool "${String(tool)}" must match ${TOOL_NAME} and not be a prototype name`);
        valid = false;
      } else mcp = { tool };
    }
    if (valid && rest === null && mcp === null) {
      problems.add(`function ${id} has neither a REST door nor a tool`);
      valid = false;
    }
    // Both optional: a document from before them stays as it is. Present, they are read strictly.
    let effects: FunctionEffect[] | undefined;
    const rawEffects = own(fn, "effects");
    if (rawEffects !== undefined && rawEffects !== null) {
      if (!Array.isArray(rawEffects)) {
        problems.add(`function ${id}: effects must be a list`);
        valid = false;
      } else {
        const unknown = rawEffects.findIndex((effect) => !EFFECTS.includes(effect as FunctionEffect));
        const twice = EFFECTS.find((effect) => rawEffects.indexOf(effect) !== rawEffects.lastIndexOf(effect));
        if (unknown >= 0) {
          problems.add(`function ${id}: effect "${String(rawEffects[unknown])}" is not one of ${EFFECTS.join(", ")}`);
          valid = false;
        } else if (twice) {
          problems.add(`function ${id} lists the effect "${twice}" twice`);
          valid = false;
        } else effects = knownEffects(rawEffects);
      }
    }
    const rawHumanOnly = own(fn, "humanOnly");
    let humanOnly: boolean | undefined;
    if (typeof rawHumanOnly === "boolean") humanOnly = rawHumanOnly;
    else if (rawHumanOnly !== undefined && rawHumanOnly !== null) {
      problems.add(`function ${id}: humanOnly must be true or false`);
      valid = false;
    }

    if (valid && title && typeof area === "string") {
      functions.push({
        id,
        area,
        title,
        scopes: required,
        rest,
        mcp,
        ...(effects !== undefined ? { effects } : {}),
        ...(humanOnly !== undefined ? { humanOnly } : {}),
      });
    }
  }

  if (problems.lines.length > 0) return { ok: false, problems: [...problems.lines] };
  // The output is always in the builder's order, whatever order the sender used: areas as
  // declared, scopes by name, functions by area position then id (equal documents hash equally).
  scopes.sort((a, b) => compare(a.name, b.name));
  baseScopeTexts.sort((a, b) => compare(a.name, b.name));
  const areaPosition = new Map(areas.map((area, position) => [area.id, position] as const));
  functions.sort((a, b) => (areaPosition.get(a.area)! - areaPosition.get(b.area)!) || compare(a.id, b.id));
  return {
    ok: true,
    catalogue: {
      catalogue: FUNCTION_CATALOGUE_VERSION,
      product: product as string,
      name: name as string,
      baseScopes,
      ...(baseScopeTexts.length > 0 ? { baseScopeTexts } : {}),
      areas,
      scopes,
      functions,
    },
  };
}

// --- serve --------------------------------------------------------------------------------

/**
 * The answer of `GET /api/v1/functions.json` in a product with WHATWG `Response` (Next route
 * handlers): the document, public, cached five minutes. Express products send
 * `FUNCTION_CATALOGUE_HEADERS` with `JSON.stringify(catalogue)`.
 */
export function functionCatalogueResponse(catalogue: FunctionCatalogue): Response {
  return new Response(JSON.stringify(catalogue), { status: 200, headers: { ...FUNCTION_CATALOGUE_HEADERS } });
}

// --- publish ------------------------------------------------------------------------------

export interface PublishFunctionCatalogueOptions {
  /** `PLATFORM_API_URL` of this environment. Empty = not configured, nothing is sent. */
  platformUrl: string | undefined;
  /** The product's own platform service key (`PLATFORM_API_KEY`). Empty = not configured. Never logged. */
  serviceKey: string | undefined;
  catalogue: FunctionCatalogue;
  fetchImpl?: typeof fetch;
  /** Default 10 seconds. */
  timeoutMs?: number;
}

export type PublishFunctionCatalogueReason = "not_configured" | "invalid_catalogue" | "network" | "timeout" | "http";

export interface PublishFunctionCatalogueResult {
  ok: boolean;
  /** The platform's HTTP status; 0 when nothing was sent or nothing came back. */
  status: number;
  /** Why it did not work; absent on success. */
  reason?: PublishFunctionCatalogueReason;
}

const DEFAULT_PUBLISH_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;

/** The platform address without trailing slashes, or null when it is not an http(s) URL. */
function platformBase(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.trim().replace(/\/+$/, "");
  if (!base || /\s/.test(base) || !/^https?:\/\/[^/]+/i.test(base)) return null;
  try {
    const url = new URL(base);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") return null;
  } catch {
    return null;
  }
  return base;
}

function unrefTimer(timer: unknown): void {
  if (timer && typeof timer === "object" && typeof (timer as { unref?: unknown }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
}

/**
 * `PUT <platformUrl>/api/registry/self/functions` with the document as the body and the product's
 * service key as `X-API-Key` (the header every product already uses towards the platform:
 * `/api/keys/exchange`, `/api/registry/released`, `/api/on-behalf/token`). The platform derives
 * the product from the key.
 *
 * Sends nothing without a URL (http or https) or a key, or when the document does not pass
 * `parseFunctionCatalogue`. Never follows a redirect (the key must not reach another host): a 3xx
 * answer is a refusal (`reason: "http"`). Does not read the answer body. Plain `http:` is accepted,
 * as everywhere else towards the platform (`platform-client` accepts http and https too): products
 * on the platform's own server reach it on localhost. Never throws and never logs; the key is
 * never part of the result.
 */
export async function publishFunctionCatalogue(opts: PublishFunctionCatalogueOptions): Promise<PublishFunctionCatalogueResult> {
  try {
    const base = platformBase(opts.platformUrl);
    const key = typeof opts.serviceKey === "string" ? opts.serviceKey.trim() : "";
    if (base === null || !key) return { ok: false, status: 0, reason: "not_configured" };
    const parsed = parseFunctionCatalogue(opts.catalogue);
    if (!parsed.ok) return { ok: false, status: 0, reason: "invalid_catalogue" };

    const doFetch: typeof fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    const timeoutMs =
      typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.min(opts.timeoutMs, MAX_TIMER_MS)
        : DEFAULT_PUBLISH_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    unrefTimer(timer);
    try {
      const response = await doFetch(`${base}${FUNCTION_CATALOGUE_PUBLISH_PATH}`, {
        method: "PUT",
        headers: { "X-API-Key": key, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(parsed.catalogue),
        signal: controller.signal,
        redirect: "manual",
      });
      try {
        // The body is not needed: cancel it (frees the connection, reads nothing into memory).
        await response.body?.cancel();
      } catch {
        // Nothing to free.
      }
      const status = typeof response.status === "number" ? response.status : 0;
      // A redirect (3xx, or an opaque redirect with status 0) is never a success.
      return response.ok === true && status >= 200 && status < 300 ? { ok: true, status } : { ok: false, status, reason: "http" };
    } catch {
      return { ok: false, status: 0, reason: timedOut ? "timeout" : "network" };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, status: 0, reason: "network" };
  }
}

export interface FunctionCataloguePublisherOptions {
  /** `process.env.PLATFORM_API_URL`; empty or missing = the publisher does nothing. */
  platformUrl: string | undefined;
  /** `process.env.PLATFORM_API_KEY`; empty or missing = the publisher does nothing. */
  serviceKey: string | undefined;
  /** Builds the document (`() => buildFunctionCatalogue({...})`); called on every run. */
  build: () => FunctionCatalogue;
  /** Default 6 hours. */
  intervalMs?: number;
  /** The waits after the 1st, 2nd, 3rd failure in a row; later failures wait `intervalMs`. Default 1, 5, 30 minutes. */
  retryMs?: readonly number[];
  /** One line per failure, never the key. Default `console.warn`. */
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const FUNCTION_CATALOGUE_INTERVAL_MS = 6 * 60 * 60_000;
export const FUNCTION_CATALOGUE_RETRY_MS: readonly number[] = [60_000, 300_000, 1_800_000];

function validDelay(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1_000;
}

function humanDelay(ms: number): string {
  if (ms >= 60 * 60_000 && ms % (60 * 60_000) === 0) return `${ms / (60 * 60_000)} h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 1_000)} s`;
}

/**
 * Publishes the catalogue once now and then every `intervalMs` (default 6 hours), retrying after
 * 1, 5 and 30 minutes when a run fails. For the place where the product already runs start-up code
 * (`instrumentation.ts` in a Next product, the server start of an API), never during `next build`.
 *
 * Does nothing when `platformUrl` or `serviceKey` is empty (local, CI, build), and nothing during
 * `next build` (`NEXT_PHASE=phase-production-build`). An address that is not http(s) logs ONE
 * line ("PLATFORM_API_URL is not an http(s) address") and does nothing more. Never throws, never
 * blocks the start (the first run is asynchronous), never keeps the process alive (timers are
 * unref'd). Logs one line per failure without the key. Returns `stop`.
 */
export function startFunctionCataloguePublisher(options: FunctionCataloguePublisherOptions): () => void {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    if (env?.NEXT_PHASE === "phase-production-build") return () => {};
    const platformUrl = typeof options.platformUrl === "string" ? options.platformUrl.trim() : "";
    const serviceKey = typeof options.serviceKey === "string" ? options.serviceKey.trim() : "";
    if (!platformUrl || !serviceKey || typeof options.build !== "function") return () => {};

    const interval = Math.min(validDelay(options.intervalMs) ? options.intervalMs : FUNCTION_CATALOGUE_INTERVAL_MS, MAX_TIMER_MS);
    const retries = (Array.isArray(options.retryMs) ? options.retryMs : FUNCTION_CATALOGUE_RETRY_MS)
      .filter(validDelay)
      .map((ms) => Math.min(ms, MAX_TIMER_MS));
    const redact = (text: string) => text.split(serviceKey).join("[key]").replace(/\s+/g, " ").slice(0, 300);
    const log = (line: string) => {
      try {
        (options.log ?? ((message: string) => console.warn(message)))(redact(line));
      } catch {
        // A broken logger must not stop the publisher.
      }
    };

    if (platformBase(platformUrl) === null) {
      // The address itself is never logged (it could carry credentials).
      log("function catalogue: PLATFORM_API_URL is not an http(s) address; the catalogue is not published");
      return () => {};
    }

    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (ms: number) => {
      if (stopped) return;
      timer = setTimeout(() => {
        void run();
      }, ms);
      unrefTimer(timer);
    };

    const run = async (): Promise<void> => {
      if (stopped) return;
      let ok = false;
      let problem: string | null = null;
      try {
        let catalogue: FunctionCatalogue | undefined;
        try {
          catalogue = options.build();
        } catch (error) {
          problem = `could not be built (${error instanceof Error ? error.message : String(error)})`;
        }
        if (catalogue !== undefined) {
          const result = await publishFunctionCatalogue({
            platformUrl,
            serviceKey,
            catalogue,
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
          });
          ok = result.ok;
          if (!ok) {
            problem =
              result.reason === "invalid_catalogue"
                ? "is not valid (parseFunctionCatalogue refuses it; run manifestProblems)"
                : `was not accepted by the platform (${result.reason ?? "http"}${result.status ? ` ${result.status}` : ""})`;
          }
        }
      } catch (error) {
        problem = `failed (${error instanceof Error ? error.message : String(error)})`;
      }
      if (stopped) return;
      let next = interval;
      if (ok) failures = 0;
      else {
        next = failures < retries.length ? retries[failures]! : interval;
        failures++;
      }
      if (problem) log(`function catalogue: ${problem}; next try in ${humanDelay(next)}`);
      schedule(next);
    };

    void Promise.resolve().then(run);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  } catch {
    return () => {};
  }
}

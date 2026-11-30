/**
 * Product AREAS (card #495, owner decision 29.11.2026): every product groups its functions into a
 * short, ordered list of areas in customer words ("Contacts", "Deals"), and a Beyondles key can
 * hold, per area, no access, read, or read and write.
 *
 *  - An area is `{ id, title: { en, de }, description?: { en, de } }`; the id matches `AREA_ID`
 *    and is never `read`, `write` or a name of the object prototype (`constructor`). A product has 1 to 15 areas (4 to 15 is the design guide).
 *  - Each function entry of the manifest names its area (`FunctionEntry.area`).
 *  - The area scopes are `<area>:read` and `<area>:write` inside the product
 *    (`<product>:<area>:read` on a Beyondles key). They stand in for the base scopes `read` and
 *    `write` of the functions in THEIR area and nothing else (`missingScopesFor` in `scopes.ts`).
 *  - Collision rule: neither `<area>:read` nor `<area>:write` may be a scope name the product
 *    already has (`manifestProblems` in `catalogue.ts` fails the build).
 *
 * Pure, no imports: a key form in a browser bundle may load it.
 */

/** The pattern of an area id: lower case, starts with a letter, 2 to 31 characters. */
export const AREA_ID = /^[a-z][a-z0-9_]{1,30}$/;

/** Ids that are never an area: `read:read` must not look like an area scope. */
export const RESERVED_AREA_IDS: readonly string[] = ["read", "write"];

/**
 * True for a name of the JavaScript object prototype (`constructor`, `toString`, `__proto__`,
 * `prototype`, ...). Such a name is never an id, an area id, a scope name or a tool name: a
 * consumer that indexes by name with a plain object (`byId[f.id] = f`) would otherwise replace
 * or read the prototype. platform-api's port of the catalogue parser applies the same rule.
 */
export function isObjectPrototypeName(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value === "__proto__" || value === "prototype" || Object.prototype.hasOwnProperty.call(Object.prototype, value))
  );
}

export const MIN_AREAS = 1;
export const MAX_AREAS = 15;

/** Every area and scope text, and every function title, has at most this many characters. */
export const TEXT_MAX = 300;

/**
 * Control characters (C0 and DEL) and the bidirectional embedding, override and isolate
 * characters. No text a product declares (area, scope and function texts, the product name) may
 * contain one: a direction override can make a dangerous scope read like a harmless one.
 */
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/;

/** True when `value` is a string with at least one of `CONTROL_CHARACTERS`. */
export function hasControlCharacter(value: unknown): boolean {
  return typeof value === "string" && CONTROL_CHARACTERS.test(value);
}

export type AreaVerb = "read" | "write";

export interface LocalisedText {
  en: string;
  de: string;
}

export interface AreaDefinition {
  id: string;
  title: LocalisedText;
  description?: LocalisedText;
}

/** The union of the area ids of a `defineAreas` list: `AreaIdOf<typeof AREAS>`. */
export type AreaIdOf<T extends readonly AreaDefinition[]> = T[number]["id"];

/** True for a string that is a usable area id: the pattern, not `read` / `write`, no prototype name. */
export function isAreaId(value: unknown): value is string {
  return typeof value === "string" && AREA_ID.test(value) && !RESERVED_AREA_IDS.includes(value) && !isObjectPrototypeName(value);
}

/** `${area}:${verb}`. Throws for an id that is not an area id, so no odd name is ever built. */
export function areaScope(area: string, verb: AreaVerb): string {
  if (!isAreaId(area)) throw new TypeError(`areaScope: "${String(area)}" is not an area id (${AREA_ID}, not read, write or a prototype name).`);
  if (verb !== "read" && verb !== "write") throw new TypeError(`areaScope: the verb must be read or write, not "${String(verb)}".`);
  return `${area}:${verb}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * Problems of one `{ en, de }` text, each prefixed with `label` (`area "notes": title`). Both
 * languages are required, non-blank and at most `TEXT_MAX` characters. `optional`: a missing
 * (undefined) text is fine.
 */
export function localisedTextProblems(value: unknown, label: string, optional = false): string[] {
  if (value === undefined && optional) return [];
  if (!isRecord(value)) return [`${label} must have en and de`];
  const problems: string[] = [];
  for (const lang of ["en", "de"] as const) {
    const text = own(value, lang);
    if (typeof text !== "string" || text.trim() === "") problems.push(`${label}.${lang} is missing or empty`);
    else if (text.length > TEXT_MAX) problems.push(`${label}.${lang} is longer than ${TEXT_MAX} characters`);
    else if (hasControlCharacter(text)) problems.push(`${label}.${lang} contains a control or direction character`);
  }
  return problems;
}

/** Every problem of an area list, as readable lines. [] = fine. Never throws. */
export function areaProblems(areas: readonly unknown[]): string[] {
  if (!Array.isArray(areas)) return ["areas must be a list"];
  const problems: string[] = [];
  if (areas.length < MIN_AREAS || areas.length > MAX_AREAS) {
    problems.push(`the product declares ${areas.length} areas; it needs ${MIN_AREAS} to ${MAX_AREAS}`);
  }
  const seen = new Set<string>();
  areas.forEach((area, index) => {
    if (!isRecord(area)) {
      problems.push(`area ${index + 1} is not an object`);
      return;
    }
    const id = own(area, "id");
    const name = typeof id === "string" ? id : String(id);
    if (typeof id !== "string" || !AREA_ID.test(id)) problems.push(`area "${name}": the id must match ${AREA_ID}`);
    else if (RESERVED_AREA_IDS.includes(id)) problems.push(`area "${name}": the id is reserved (read and write are scopes)`);
    else if (isObjectPrototypeName(id)) problems.push(`area "${name}": the id is reserved (a name of the JavaScript object prototype)`);
    if (typeof id === "string") {
      if (seen.has(id)) problems.push(`area "${name}" is declared twice`);
      seen.add(id);
    }
    problems.push(...localisedTextProblems(own(area, "title"), `area "${name}": title`));
    problems.push(...localisedTextProblems(own(area, "description"), `area "${name}": description`, true));
  });
  return problems;
}

/**
 * Declares a product's areas once and keeps the literal ids:
 *
 *   export const AREAS = defineAreas([
 *     { id: "contacts", title: { en: "Contacts", de: "Kontakte" }, description: { en: "...", de: "..." } },
 *     { id: "deals", title: { en: "Deals", de: "Geschäfte" } },
 *   ] as const);
 *   export type AreaId = AreaIdOf<typeof AREAS>;
 *
 * Throws (at module load, so the build and every test fail) for a bad or reserved id, a
 * duplicate, a missing or too long text, or fewer than 1 or more than 15 areas.
 */
export function defineAreas<const T extends readonly AreaDefinition[]>(areas: T): T {
  const problems = areaProblems(areas);
  if (problems.length > 0) throw new Error(`defineAreas: ${problems.join("; ")}`);
  return areas;
}

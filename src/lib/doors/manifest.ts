/**
 * The shape of a product's FUNCTIONS MANIFEST: every function of the product, and where each of
 * the three doors reaches it. The rule (owner, 06.10.2026, extended to the core products by #383):
 * every function exists ONCE in a service and is reachable through the screen, the REST door
 * (programs) and the MCP tool door (agents), or says in writing why not.
 *
 * The types are generic over the product's scope names (`S`) and over the schema type its REST
 * door uses (`TSchema`): a Lab passes `z.ZodType`, a product with plain JSON schemas passes
 * `Record<string, unknown>`, and this module never looks inside a schema (OpenAPI gets a
 * converter from the product, see `openapi.ts`).
 *
 * Moved from the Lab template (`src/server/functions.manifest.ts`) for #383. Framework-free,
 * no runtime dependency.
 */

export interface Excluded {
  /** Why this door deliberately does not exist. Shown in docs/EXCLUSIONS.md. */
  excluded: string;
}

/** `action`: a server action export; `page`: an app route path such as `/notes/[noteId]`. */
export type ScreenDoor = { action: string } | { page: string } | Excluded;

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RestDoor<TSchema = unknown> {
  method: HttpMethod;
  /** OpenAPI form: `/api/v1/notes/{noteId}`. */
  path: string;
  summary: string;
  query?: TSchema;
  body?: TSchema;
  response: TSchema;
  /** Success status, default 200. */
  status?: number;
}

export type McpDoor = { tool: string } | Excluded;

export interface FunctionEntry<S extends string = string, TSchema = unknown, A extends string = string> {
  /** The service file the function lives in, without extension. */
  service: string;
  /**
   * The product AREA the function belongs to (card #495): an id of the product's `defineAreas`
   * list. Optional in the type so a product that has not declared areas yet still compiles; the
   * product's parity test fails through `manifestProblems` while any function lacks one. An area
   * scope (`<area>:read`, `<area>:write`) stands in for the base scope `read` / `write` of the
   * functions in this area, nothing else (`missingScopesFor`, door-contract.md section 2.4).
   */
  area?: A;
  /**
   * The function's title for people choosing a key's rights (EN and DE). Optional: the function
   * catalogue falls back to the MCP tool's title, then the REST summary, then the id.
   */
  title?: { en: string; de: string };
  /** What a MACHINE credential needs (people in the screen are limited by the product's own rules). */
  scopes: readonly S[];
  /** `worker`: a cron-style trigger; WORKER key only, REST only. */
  trigger?: "worker";
  screen: ScreenDoor;
  rest: RestDoor<TSchema> | Excluded;
  mcp: McpDoor;
}

/** Whole service files outside the rule (the platform's export, deletion and hand-over calls), with the reason. */
export type FrameServices = Readonly<Record<string, string>>;

/** Server actions that are screen mechanics, not functions, with the reason. */
export type ScreenHelpers = Readonly<Record<string, string>>;

/** A REST route that is not a function of the product (the OpenAPI document itself, a health route). */
export interface InfrastructureRoute {
  method: string;
  path: string;
  reason: string;
}

export type InfrastructureRoutes = ReadonlyArray<InfrastructureRoute>;

/**
 * Declares the manifest of a product and keeps its literal keys, so `keyof typeof FUNCTIONS` is
 * the union of function ids:
 *
 *   export const FUNCTIONS = defineFunctions<Scope, z.ZodType>()({ listNotes: { ... } });
 *   export type FunctionId = keyof typeof FUNCTIONS;
 *
 * A third type argument, the union of the product's area ids, makes a misspelt `area` a compile
 * error: `defineFunctions<Scope, z.ZodType, AreaId>()` (`AreaId` from `areas.ts`, `AreaIdOf`).
 *
 * Curried because TypeScript cannot infer `T` while `S` is given explicitly.
 */
export function defineFunctions<S extends string, TSchema = unknown, A extends string = string>() {
  return <T extends Record<string, FunctionEntry<S, TSchema, A>>>(functions: T): T => functions;
}

/** True when the door is `{ excluded: ... }`. */
export function isExcluded(door: unknown): door is Excluded {
  return typeof door === "object" && door !== null && "excluded" in door;
}

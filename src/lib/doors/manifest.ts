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

/** A level an access entry can carry. `own` beside it asks for the owner; nobody is given it by an entry. */
export type AccessEntryLevel = "see" | "use" | "change";

/** A second thing a function touches, with the level it needs there (the target of a move). */
export interface AccessAlso {
  type: string;
  level: AccessEntryLevel;
  idParam: string;
}

/**
 * What a function asks for ON TOP of the level: both have to hold. It describes and is probed by the
 * leak suite; the check itself stands in the service of the product and gives nobody a right.
 */
export interface AccessStep {
  /**
   * `owner-or-product-admin` needs a thing (for `list` and `create` the one in `inside`).
   * `publish-right` is the platform's right to publish; only a person at the screen has it (3.3).
   */
  needs: "owner-or-product-admin" | "product-admin" | "publish-right" | "lab-group";
  /** Only with `lab-group`: its name, as in the kind `role`. */
  group?: string;
  /** Only a person at the screen. Needs `humanOnly`, so that the door closes and not only the text says so. */
  present?: true;
}

/** Where the parameter `param` has the value `equals`, this higher level is needed (an export as CSV). */
export interface AccessRaise {
  param: string;
  equals: string;
  level: AccessEntryLevel;
}

/**
 * What a caller must be allowed to do for a function to answer him (access-core contract, 20.1).
 * `type` is a type of the product's access registry, `idParam` the parameter that holds the id.
 */
export type AccessRequirement =
  | {
      kind: "thing";
      type: string;
      level: AccessEntryLevel | "own";
      idParam: string;
      also?: readonly AccessAlso[];
      and?: AccessStep;
      raise?: readonly AccessRaise[];
    }
  /**
   * The ONE thing of this type an organisation has (its profile, its settings). The address carries
   * no id; the organisation of the caller says which thing it is.
   */
  | { kind: "company-thing"; type: string; level: AccessEntryLevel | "own"; and?: AccessStep }
  /**
   * List, search, count, export, statistics. With `inside` it is asked about ONE thing (the
   * sections of a note): who has no level there gets the answer of an unknown id, and everybody
   * else the things in it that he may see.
   */
  | { kind: "list"; type: string; level: AccessEntryLevel; inside?: AccessAlso; and?: AccessStep }
  | { kind: "create"; type: string; inside?: AccessAlso; and?: AccessStep }
  /**
   * `platform-operator`: an admin of this product, at the screen, in the organisation that runs the
   * platform (24x.29). Nobody else, no chat, no key and no token.
   */
  | { kind: "role"; needs: "org-admin" | "product-admin" | "team-manager" | "lab-group" | "platform-operator"; group?: string }
  /** Only the caller's own data. */
  | { kind: "person" }
  /** No sign-in; loads one thing by its address. */
  | { kind: "public"; type: string; level: "see" | "use" }
  /** A machine route between products; `callers` are product keys. */
  | { kind: "service"; callers: readonly string[] }
  /**
   * A key or token of the organisation, for example the site that sends its events. No thing is
   * loaded and no list decides, only the scope word. The reason has at least 10 characters.
   */
  | { kind: "credential"; reason: string }
  /** Health, sign-in, static. The reason has at least 10 characters. */
  | { kind: "open"; reason: string };

/** `cost`: spends money or credits. `outward`: something leaves the product (mail, post, message). */
export type FunctionEffect = "cost" | "outward";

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
  /**
   * Which access list decides, and at which level. Optional in the type so that a product that has
   * not moved to access lists still compiles; `parityProblems(…, { requireAccess: true })` fails for
   * every function without it. A level never replaces a scope word, nor the other way round.
   */
  access?: AccessRequirement;
  /** Set when the function spends money or acts outside the product. Needs at least level `use`. */
  effects?: readonly FunctionEffect[];
  /** Only a person in a signed-in session: no key, no token, no run (contract 3.3). */
  humanOnly?: boolean;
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

/**
 * Scopes on machine credentials (the REST door and the MCP door).
 *
 * A small generic model: two base scopes (`read`, `write` in a Lab; `brain:read`, `brain:write` in
 * a core product) plus the product's own extra scopes for operations that cannot be taken back or
 * that reach outside the organisation. A route or tool needs ALL scopes it names. `missingScopes`
 * compares names only: no scope implies another (`write` does not imply `read`, nor any extra).
 *
 * The ONE substitution (card #495, `missingScopesFor`): a function that names its product AREA
 * (`area: "contacts"`) and requires the base scope `read` is also satisfied by the area scope
 * `contacts:read`; one that requires `write`, by `contacts:write`. Nothing else: `contacts:write`
 * does not satisfy `read`, an area scope never satisfies an extra (`mail:send`, `people:write`),
 * another area's scope does nothing, broad `read` / `write` and `*` behave exactly as before.
 * Only a verb that IS a base scope of the product is substituted: in Beyondles HorAIzon (base
 * `read`, `tasks:write`) `write` is an extra, so `approvals:write` stands in for nothing there.
 * An area scope is a narrower stand-in for a base scope, so no existing key gains or loses rights.
 *
 *  - A new key gets the default scopes (read only) unless its creator ticks more.
 *  - Keys that existed before scopes carry the legacy marker `*` (full access, also to scopes added
 *    later).
 *  - An on-behalf token WITH a `scp` claim (a `beyondles-obo-key+jwt` token, issued for a Beyondles
 *    key, #383) carries exactly those scopes, and only the entries for its own audience
 *    (`<aud>:...`). A token without `scp` gets the fallback rule: a person = every scope of the
 *    product, no person (organisation or collection agent) = the base scopes only. The product
 *    reads a token's scopes with `scopesFromClaims`; `onBehalfScopes` alone refuses a token that
 *    carries `scp` (it answers no scopes), so a key's limit can never be dropped on the way.
 *  - The four run types (`on-behalf-run.ts`: `via`, `cap`, `thing`, `orgkey`) carry exactly their
 *    `scp`. The fallback never applies to them, not even when a caller hands in claims without one.
 *  - People in the screen are not scoped: their limit is the product's own rule in the service.
 *
 * Naming rule for products (#383): `<product>:<verb>` or `<product>:<object>:<verb>`
 * (`brain:read`, `horaizon:tasks:write`, `contentlab:write`). The Lab template's unprefixed names
 * (`read`, `write`, `notes:delete`) are the transition form.
 *
 * Moved from the Lab template (`src/lib/scopes.ts`) for #383. The template's vocabulary
 * (`LAB_SCOPES`) stays in the product; this file takes it as an argument, or binds it once with
 * `defineScopes`. Pure: its only import is `areas.ts`, which is pure as well.
 */

import { isAreaId } from "./areas";

export const BASE_SCOPES = ["read", "write"] as const;

/** Stored on keys created before scopes existed: everything, also future scopes. */
export const FULL_ACCESS = "*";

/** What a credential carries: scope names, or `*`. */
export type GrantedScopes = readonly string[];

export function missingScopes<S extends string>(granted: GrantedScopes, needed: readonly S[]): S[] {
  if (granted.includes(FULL_ACCESS)) return [];
  return needed.filter((scope) => !granted.includes(scope));
}

export function hasScopes<S extends string>(granted: GrantedScopes, needed: readonly S[]): boolean {
  return missingScopes(granted, needed).length === 0;
}

/** What `missingScopesFor` reads of a function entry: its required scopes and its area. */
export interface AreaScopedFunction<S extends string = string> {
  scopes: readonly S[];
  area?: string;
}

/**
 * The scopes a credential lacks for ONE function, with the substitution rule of card #495: for a
 * function in area `A`, a required `read` is also satisfied by the granted `A:read`, a required
 * `write` by `A:write`, but only when that verb is one of the product's BASE scopes (`base`,
 * default `BASE_SCOPES` = `read`, `write`: every Lab). Every other required name must be granted
 * literally, as in `missingScopes`. A function without an area, or with anything that is not an
 * area id (`isAreaId`: the pattern, not `read` / `write`, no prototype name), is checked exactly
 * like `missingScopes(granted, fn.scopes)`.
 *
 * Pass the manifest entry itself: `missingScopesFor(granted, FUNCTIONS[functionId])`. A product
 * whose base scopes are NOT exactly `read` and `write` (Beyondles HorAIzon, InsightLab) uses its
 * scope model's bound version, `SCOPES.missingScopesFor(granted, entry)`, or passes its base.
 * Use it in every place that checks a function's scopes for a machine caller (REST door, MCP
 * availability), so all doors agree.
 */
export function missingScopesFor<S extends string>(
  granted: GrantedScopes,
  fn: AreaScopedFunction<S>,
  base: readonly string[] = BASE_SCOPES,
): S[] {
  const missing = missingScopes(granted, fn.scopes);
  const area: unknown = fn.area;
  if (missing.length === 0 || !isAreaId(area) || !Array.isArray(base)) return missing;
  const readInArea = base.includes("read") ? `${area}:read` : null;
  const writeInArea = base.includes("write") ? `${area}:write` : null;
  return missing.filter(
    (scope) =>
      !(
        (scope === "read" && readInArea !== null && granted.includes(readInArea)) ||
        (scope === "write" && writeInArea !== null && granted.includes(writeInArea))
      ),
  );
}

export function hasScopesFor(granted: GrantedScopes, fn: AreaScopedFunction, base: readonly string[] = BASE_SCOPES): boolean {
  return missingScopesFor(granted, fn, base).length === 0;
}

/**
 * What the key form may store: known scopes in vocabulary order; nothing usable = `defaults`.
 * Never the legacy marker.
 */
export function normaliseKeyScopes<S extends string>(
  values: readonly unknown[],
  allScopes: readonly S[],
  defaults: readonly S[],
): S[] {
  const known = new Set<string>(allScopes);
  const chosen = new Set(values.filter((value): value is S => typeof value === "string" && known.has(value)));
  const out = allScopes.filter((scope) => chosen.has(scope));
  return out.length > 0 ? out : [...defaults];
}

/** The two halves of the fallback rule for tokens without `scp`. */
export interface ScopeFallback<S extends string = string> {
  /** Every scope of the product: what a token that names a person gets. */
  all: readonly S[];
  /** What a token without a person (organisation or collection agent) gets: read and write. */
  withoutPerson: readonly S[];
}

/**
 * THE fallback mapping from an on-behalf token WITHOUT `scp` to scopes. A token that names a person
 * (or a private agent's owner) acts with that person's rights, checked at the platform per request,
 * and the calling product's own agent safety asks a human before a `destructive` tool: every scope.
 * A token without a person gets read and write only: nothing irreversible without somebody behind
 * it.
 *
 * `scp` is a required member on purpose: pass the token's `claims.scp`. When it is present the
 * token was exchanged for a Beyondles key and the fallback does not apply; this function then
 * answers NO scopes (fail closed) instead of every scope. Use `scopesFromClaims` for any token.
 */
export function onBehalfScopes<S extends string>(
  input: { personUserId: string | null; scp: readonly string[] | undefined },
  fallback: ScopeFallback<S>,
): S[] {
  if (input.scp !== undefined) return [];
  return input.personUserId ? [...fallback.all] : [...fallback.withoutPerson];
}

export interface ScopesFromClaimsOptions {
  /**
   * The person the product found behind the token, when it decides that itself (a private agent's
   * owner, the person the platform's access check named). Default: the token's `sub`.
   */
  personUserId?: string | null;
  /**
   * For a vocabulary in the Lab template's unprefixed transition form (`read`, `notes:delete`):
   * `contentlab:notes:delete` at audience `contentlab` becomes `notes:delete`. Only entries of the
   * token's OWN audience are ever stripped; every other entry is dropped first.
   */
  stripProductPrefix?: boolean;
}

/** What `scopesFromClaims` reads of a verified token of any type. */
export interface ScopedClaims {
  aud: string;
  sub?: string;
  scp?: readonly string[];
  /** The header type, as `verifyOnBehalfTokenAny` sets it. */
  typ?: string;
  via?: unknown;
  cap?: unknown;
  thing?: unknown;
}

/** `ON_BEHALF_TYP`, written out: this file is pure and `on-behalf.ts` needs `node:crypto`. */
const CLASSIC_TYP = "beyondles-obo+jwt";

/** Only a classic token has a fallback. Every other type must carry its scopes. */
function needsOwnScopes(claims: ScopedClaims): boolean {
  if (claims.typ !== undefined && claims.typ !== CLASSIC_TYP) return true;
  return claims.via !== undefined || claims.cap !== undefined || claims.thing !== undefined;
}

/**
 * The scopes of a verified on-behalf token. With a `scp` claim (a token exchanged for a Beyondles
 * key, and every run type): exactly those of them that belong to the token's audience
 * (`<aud>:...`), never more, never another product's, never `*`. Without one: the fallback rule,
 * decided by whether the token names a person (`sub`, or `options.personUserId`), for the classic
 * type only; any other type without `scp` gets nothing.
 */
export function scopesFromClaims(
  claims: ScopedClaims,
  fallback: ScopeFallback,
  options: ScopesFromClaimsOptions = {},
): string[] {
  if (claims.scp !== undefined) {
    if (!Array.isArray(claims.scp)) return [];
    const prefix = `${claims.aud}:`;
    const own = claims.scp.filter(
      (entry) =>
        typeof entry === "string" &&
        entry.startsWith(prefix) &&
        entry.length > prefix.length &&
        entry.slice(prefix.length) !== FULL_ACCESS,
    );
    return options.stripProductPrefix ? own.map((entry) => entry.slice(prefix.length)) : [...own];
  }
  if (needsOwnScopes(claims)) return [];
  const person = options.personUserId !== undefined ? options.personUserId : (claims.sub ?? null);
  return onBehalfScopes({ personUserId: person, scp: undefined }, fallback);
}

/** The helpers bound to one product's vocabulary. */
export interface ScopeModel<S extends string> {
  ALL_SCOPES: readonly S[];
  BASE: readonly S[];
  DEFAULT_KEY_SCOPES: readonly S[];
  missingScopes(granted: GrantedScopes, needed: readonly S[]): S[];
  hasScopes(granted: GrantedScopes, needed: readonly S[]): boolean;
  /** `missingScopesFor` with this product's `BASE`: only a base verb is ever substituted. */
  missingScopesFor(granted: GrantedScopes, fn: AreaScopedFunction<S>): S[];
  hasScopesFor(granted: GrantedScopes, fn: AreaScopedFunction<S>): boolean;
  normaliseKeyScopes(values: readonly unknown[]): S[];
  onBehalfScopes(input: { personUserId: string | null; scp: readonly string[] | undefined }): S[];
  scopesFromClaims(
    claims: ScopedClaims,
    options?: Pick<ScopesFromClaimsOptions, "personUserId">,
  ): string[];
}

/**
 * Binds the helpers to a product's vocabulary once:
 *
 *   export const SCOPES = defineScopes({ base: ["read", "write"], extra: ["notes:delete"] });
 *
 * `base` is what a token without a person gets; `defaults` (default: the first base scope) is what
 * a new key gets when nothing usable was chosen. `stripProductPrefix` for a vocabulary in the
 * unprefixed transition form (see `ScopesFromClaimsOptions`).
 */
export function defineScopes<B extends string, E extends string = never>(input: {
  base: readonly B[];
  extra?: readonly E[];
  defaults?: readonly (B | E)[];
  stripProductPrefix?: boolean;
}): ScopeModel<B | E> {
  type S = B | E;
  const all: readonly S[] = [...input.base, ...(input.extra ?? [])];
  const base: readonly S[] = [...input.base];
  const defaults: readonly S[] = input.defaults ? [...input.defaults] : base.slice(0, 1);
  const fallback: ScopeFallback<S> = { all, withoutPerson: base };
  return {
    ALL_SCOPES: all,
    BASE: base,
    DEFAULT_KEY_SCOPES: defaults,
    missingScopes: (granted, needed) => missingScopes(granted, needed),
    hasScopes: (granted, needed) => hasScopes(granted, needed),
    missingScopesFor: (granted, fn) => missingScopesFor(granted, fn, base),
    hasScopesFor: (granted, fn) => hasScopesFor(granted, fn, base),
    normaliseKeyScopes: (values) => normaliseKeyScopes(values, all, defaults),
    onBehalfScopes: (person) => onBehalfScopes(person, fallback),
    scopesFromClaims: (claims, options) =>
      scopesFromClaims(claims, fallback, { ...options, stripProductPrefix: input.stripProductPrefix === true }),
  };
}

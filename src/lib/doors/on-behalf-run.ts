/**
 * The four token types for calls that are not simply "a person" (access-core contract, section 17.1):
 *
 *  - `via`    (`beyondles-obo-via+jwt`): a chat, a direct task, or a run a human started;
 *  - `cap`    (`beyondles-obo-cap+jwt`): a run of a capability without a human;
 *  - `thing`  (`beyondles-obo-thing+jwt`): a thing of a product that works by itself;
 *  - `orgkey` (`beyondles-obo-orgkey+jwt`): a Beyondles key that outlives its creator.
 *
 * This file holds the claim types and one pure reader per type: payload in, checked claims or `null`
 * out. Signature, issuer, audience, time and keys stay in `on-behalf.ts`, which calls these readers
 * by `typ`. The import is one way: `on-behalf.ts` imports values from here, this file imports only
 * types from there, so the CommonJS emit has no cycle. Pure: no Node module, no environment.
 *
 * The readers are strict. All four types refuse a claim they do not know, because an ignored claim
 * could be a limit the platform meant (the two older types keep ignoring unknown claims).
 */
import type { OnBehalfOrgRole } from "./on-behalf";

export const ON_BEHALF_VIA_TYP = "beyondles-obo-via+jwt";
export const ON_BEHALF_CAP_TYP = "beyondles-obo-cap+jwt";
export const ON_BEHALF_THING_TYP = "beyondles-obo-thing+jwt";
export const ON_BEHALF_ORGKEY_TYP = "beyondles-obo-orgkey+jwt";
/** The four types of this file. A receiver from before them refuses each one as `unsupported`. */
export const ON_BEHALF_RUN_TYPS: readonly string[] = [
  ON_BEHALF_VIA_TYP,
  ON_BEHALF_CAP_TYP,
  ON_BEHALF_THING_TYP,
  ON_BEHALF_ORGKEY_TYP,
];

interface CommonClaims {
  /** `beyondles-platform:staging` or `beyondles-platform:production`. */
  iss: string;
  /** Product key of the target. */
  aud: string;
  /** Product key of the calling product. */
  cp: string;
  /** Organisation id (uuid, lower case). */
  org: string;
  /** 1 to 64 scopes at this audience, every one starts with `<aud>:`. */
  scp: string[];
  jti: string;
  iat: number;
  exp: number;
}

/** What a person speaks through: an agent (chat, direct task) or a capability he started by hand. */
export interface OnBehalfVia {
  kind: "agent" | "capability";
  /** Opaque for an agent, a uuid for a capability. */
  id: string;
}

/** What a run without a human may see besides the capability's own entries. */
export type OnBehalfReach = `person:${string}` | `team:${string}` | "org";

export interface OnBehalfViaClaims extends CommonClaims {
  typ: typeof ON_BEHALF_VIA_TYP;
  sub: string;
  role: OnBehalfOrgRole;
  via: OnBehalfVia;
  /** Id of the root task. */
  run: string;
  /** Only on an onward token: it cannot be passed on again. */
  onw?: true;
}

export interface OnBehalfCapClaims extends CommonClaims {
  typ: typeof ON_BEHALF_CAP_TYP;
  /** The capability. */
  cap: string;
  /** The capability's owner. With reach `person:` always present, and that person. */
  owner?: string;
  reach: OnBehalfReach;
  run: string;
  onw?: true;
}

export interface OnBehalfThingClaims extends CommonClaims {
  typ: typeof ON_BEHALF_THING_TYP;
  /** `<cp>/<type>/<id>`: always a thing of the calling product. */
  thing: string;
}

export interface OnBehalfOrgKeyClaims extends CommonClaims {
  typ: typeof ON_BEHALF_ORGKEY_TYP;
  /** The uuid of the Beyondles key. */
  key: string;
}

export type OnBehalfRunClaims = OnBehalfViaClaims | OnBehalfCapClaims | OnBehalfThingClaims | OnBehalfOrgKeyClaims;

/* -------------------------------------------------- shapes shared with on-behalf.ts */

export const ON_BEHALF_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An opaque id of another product: an agent, a run. Printable ASCII without spaces. */
export const ON_BEHALF_OPAQUE_ID = /^[\x21-\x7e]{1,128}$/;
export const ON_BEHALF_ORG_ROLES: readonly string[] = ["owner", "admin", "member"];
/** One entry of `scp`. */
export const ON_BEHALF_SCOPE_PATTERN = /^[a-z0-9_]{2,40}:[a-z0-9_:-]{1,60}$/;
/** At most this many entries in `scp`. */
export const ON_BEHALF_MAX_SCOPES = 64;

/** The form of a product key in principals (contract 2.1): the four new types take no other. */
const PRODUCT_KEY = /^[a-z][a-z0-9_]{1,39}$/;
const THING = /^([a-z][a-z0-9_]{1,39})\/[a-z_]{2,40}\/[a-z0-9_-]{1,128}$/;
const PERSON_REACH = "person:";
const TEAM_REACH = "team:";

const COMMON = ["iss", "aud", "cp", "org", "scp", "jti", "iat", "exp"] as const;

const isUuid = (value: unknown): value is string => typeof value === "string" && ON_BEHALF_UUID.test(value);
const isOpaqueId = (value: unknown): value is string => typeof value === "string" && ON_BEHALF_OPAQUE_ID.test(value);
const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** True when `value` has no member outside `allowed`. A name must be known, not only its value. */
function onlyKnown(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((name) => allowed.includes(name));
}

/** The claims every one of the four types has, `scp` with its rules included. */
function readCommon(payload: Record<string, unknown>, own: readonly string[]): CommonClaims | null {
  if (!onlyKnown(payload, [...COMMON, ...own])) return null;
  const { iss, aud, cp, org, scp, jti, iat, exp } = payload;
  if (typeof iss !== "string" || iss === "") return null;
  if (typeof aud !== "string" || !PRODUCT_KEY.test(aud)) return null;
  if (typeof cp !== "string" || !PRODUCT_KEY.test(cp)) return null;
  if (!isUuid(org)) return null;
  if (typeof jti !== "string" || jti === "" || jti.length > 64) return null;
  if (!isInteger(iat) || !isInteger(exp)) return null;
  if (!Array.isArray(scp) || scp.length === 0 || scp.length > ON_BEHALF_MAX_SCOPES) return null;
  const prefix = `${aud}:`;
  if (!scp.every((entry) => typeof entry === "string" && ON_BEHALF_SCOPE_PATTERN.test(entry) && entry.startsWith(prefix))) {
    return null;
  }
  return { iss, aud, cp, org, scp: [...(scp as string[])], jti, iat, exp };
}

/** `{}` or `{ onw: true }`; `null` for any other value of the claim. */
function readOnward(payload: Record<string, unknown>): { onw?: true } | null {
  if (!("onw" in payload)) return {};
  return payload["onw"] === true ? { onw: true } : null;
}

function readVia(value: unknown): OnBehalfVia | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const member = value as Record<string, unknown>;
  if (!onlyKnown(member, ["kind", "id"])) return null;
  const { kind, id } = member;
  if (kind === "agent") return isOpaqueId(id) ? { kind, id } : null;
  if (kind === "capability") return isUuid(id) ? { kind, id } : null;
  return null;
}

function readReach(value: unknown, owner: string | undefined): OnBehalfReach | null {
  if (typeof value !== "string") return null;
  if (value === "org") return value;
  if (value.startsWith(TEAM_REACH)) {
    return isUuid(value.slice(TEAM_REACH.length)) ? (value as OnBehalfReach) : null;
  }
  // `person:` is always the capability's owner; without one, or with another person, it is refused.
  if (value.startsWith(PERSON_REACH) && owner !== undefined && value === `${PERSON_REACH}${owner}`) {
    return value as OnBehalfReach;
  }
  return null;
}

export function readViaClaims(payload: Record<string, unknown>): OnBehalfViaClaims | null {
  const common = readCommon(payload, ["sub", "role", "via", "run", "onw"]);
  const onward = readOnward(payload);
  const via = readVia(payload["via"]);
  if (!common || !onward || !via) return null;
  const { sub, role, run } = payload;
  if (!isUuid(sub) || typeof role !== "string" || !ON_BEHALF_ORG_ROLES.includes(role) || !isOpaqueId(run)) return null;
  return { typ: ON_BEHALF_VIA_TYP, ...common, sub, role: role as OnBehalfOrgRole, via, run, ...onward };
}

export function readCapClaims(payload: Record<string, unknown>): OnBehalfCapClaims | null {
  const common = readCommon(payload, ["cap", "owner", "reach", "run", "onw"]);
  const onward = readOnward(payload);
  if (!common || !onward) return null;
  const { cap, run } = payload;
  if (!isUuid(cap) || !isOpaqueId(run)) return null;
  let owner: string | undefined;
  if ("owner" in payload) {
    if (!isUuid(payload["owner"])) return null;
    owner = payload["owner"];
  }
  const reach = readReach(payload["reach"], owner);
  if (!reach) return null;
  return { typ: ON_BEHALF_CAP_TYP, ...common, cap, ...(owner !== undefined ? { owner } : {}), reach, run, ...onward };
}

export function readThingClaims(payload: Record<string, unknown>): OnBehalfThingClaims | null {
  const common = readCommon(payload, ["thing"]);
  const thing = payload["thing"];
  if (!common || typeof thing !== "string") return null;
  // A product speaks only for its own things.
  if (THING.exec(thing)?.[1] !== common.cp) return null;
  return { typ: ON_BEHALF_THING_TYP, ...common, thing };
}

export function readOrgKeyClaims(payload: Record<string, unknown>): OnBehalfOrgKeyClaims | null {
  const common = readCommon(payload, ["key"]);
  const key = payload["key"];
  if (!common || !isUuid(key)) return null;
  return { typ: ON_BEHALF_ORGKEY_TYP, ...common, key };
}

/** The reader of one of the four types; `null` for a payload its type does not allow, and for any other type. */
export function readRunClaims(typ: string, payload: Record<string, unknown>): OnBehalfRunClaims | null {
  switch (typ) {
    case ON_BEHALF_VIA_TYP:
      return readViaClaims(payload);
    case ON_BEHALF_CAP_TYP:
      return readCapClaims(payload);
    case ON_BEHALF_THING_TYP:
      return readThingClaims(payload);
    case ON_BEHALF_ORGKEY_TYP:
      return readOrgKeyClaims(payload);
    default:
      return null;
  }
}

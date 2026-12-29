/**
 * Who carries what: principals and callers (SPEC-access-core sections 2, 3, 4 and 8).
 *
 * A principal names who an entry is for, or who a caller is. Every principal of the package is
 * built by `P` or accepted by `parsePrincipal`; there is no third way in. A caller is built by
 * the functions of this file only, one per kind of proof.
 *
 * Three rules decide every doubt here:
 *  - A person without access to the product carries nothing, however a thing is shared (3.4).
 *  - "We could not ask" is `AccessUnavailableError`, never "carries nothing" (3.4).
 *  - What an agent does for a person never holds that person's admin roles (8.2).
 *
 * Pure: the platform and the Lab's own groups come in as functions. The one piece of
 * module state is the memory of what was already reported (2.1, "once per process and value").
 */
import type { AccessContext, SessionIdentity } from "../types";
import {
  AccessRefusedError,
  AccessUnavailableError,
  AccessUsageError,
  type AccessUsageCode,
  type Caller,
  type CallerKind,
  type FetchPersonContext,
  type LabPrincipals,
  type Log,
  type OnBehalfClaimsAny,
  type OnBehalfTokenType,
  type ParsedPrincipal,
  type PersonAndProduct,
  type PrincipalKind,
  type PrincipalsOptions,
  type Reach,
  type ReachInput,
  type ReachTeam,
  type RunPrincipalsOptions,
} from "./types";

/* ------------------------------------------------------------------------------- forms */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const KEY = "[a-z][a-z0-9_]{1,39}";
const NAME = "[a-z][a-z0-9-]{1,39}";
const OID = "[a-z0-9_-]{1,128}";

const ONE_ID = new RegExp(`^(user|org|team|cap|runs):(${UUID})$`);
const KEY_FORM = new RegExp(`^key:(${OID})$`);
const SVC_FORM = new RegExp(`^svc:(${KEY}):(${UUID})$`);
const THING_FORM = new RegExp(`^thing:(${KEY})/([a-z_]{2,40})/(${OID})$`);
const TEAM_MANAGERS_FORM = new RegExp(`^group:team-managers:(${UUID})$`);
const ORG_ADMINS_FORM = new RegExp(`^group:org-admins:(${UUID})$`);
const PRODUCT_ADMINS_FORM = new RegExp(`^group:product-admins:(${KEY}):(${UUID})$`);
const LAB_GROUP_FORM = new RegExp(`^group:(${KEY}):(${NAME}):(${UUID})(?::(${OID}))?$`);
const PRODUCT_KEY = new RegExp(`^${KEY}$`);
const UUID_ONLY = new RegExp(`^${UUID}$`);

const PRINCIPAL_MAX = 300;

/** Words that can never be a product key (2.1). The first three break the pattern as well. */
const RESERVED_KEYS: readonly string[] = ["team-managers", "org-admins", "product-admins", "platform"];

/** May this string be the key of a product (2.1)? */
export function isProductKey(value: unknown): value is string {
  return typeof value === "string" && PRODUCT_KEY.test(value) && !RESERVED_KEYS.includes(value);
}

/**
 * Takes a principal apart, or answers `null`: malformed, not lower case, too long, an unknown
 * form, a reserved product key. `none` and `any` are constants of the search store and no
 * principals. The value is never repaired here; only `P` lower-cases.
 */
export function parsePrincipal(value: unknown): ParsedPrincipal | null {
  if (typeof value !== "string" || value.length > PRINCIPAL_MAX) return null;
  const make = (kind: PrincipalKind, parts: Partial<ParsedPrincipal> = {}): ParsedPrincipal => ({
    principal: value,
    kind,
    organisationId: null,
    productKey: null,
    group: null,
    type: null,
    id: null,
    ...parts,
  });
  // `$` without the flag `m` matches at the very end only, so a trailing line break never fits.
  if (value === "public") return make("public");

  let match = ONE_ID.exec(value);
  if (match !== null) {
    const kind = match[1] as "user" | "org" | "team" | "cap" | "runs";
    const id = match[2] as string;
    return kind === "org" || kind === "runs"
      ? make(kind, { organisationId: id })
      : make(kind, { id });
  }
  match = TEAM_MANAGERS_FORM.exec(value);
  if (match !== null) {
    return make("platform_group", { group: "team-managers", id: match[1] as string });
  }
  match = ORG_ADMINS_FORM.exec(value);
  if (match !== null) {
    return make("platform_group", { group: "org-admins", organisationId: match[1] as string });
  }
  match = PRODUCT_ADMINS_FORM.exec(value);
  if (match !== null) {
    if (!isProductKey(match[1])) return null;
    return make("platform_group", {
      group: "product-admins",
      productKey: match[1],
      organisationId: match[2] as string,
    });
  }
  match = LAB_GROUP_FORM.exec(value);
  if (match !== null) {
    if (!isProductKey(match[1])) return null;
    return make("lab_group", {
      productKey: match[1],
      group: match[2] as string,
      organisationId: match[3] as string,
      id: match[4] ?? null,
    });
  }
  match = SVC_FORM.exec(value);
  if (match !== null) {
    if (!isProductKey(match[1])) return null;
    return make("svc", { productKey: match[1], organisationId: match[2] as string });
  }
  match = KEY_FORM.exec(value);
  if (match !== null) return make("key", { id: match[1] as string });
  match = THING_FORM.exec(value);
  if (match !== null) {
    if (!isProductKey(match[1])) return null;
    return make("thing", { productKey: match[1], type: match[2] as string, id: match[3] as string });
  }
  return null;
}

/** `parts` alternates: fixed text, a value from outside, fixed text, a value, ... */
function build(kind: PrincipalKind, ...parts: string[]): string {
  // No value may bring a separator along: a name `hr:<id>` would become a different group.
  const clean = parts.every(
    (part, index) => typeof part === "string" && (index % 2 === 0 || !/[:/=]/.test(part)),
  );
  const value = clean ? parts.join("").toLowerCase() : "";
  const parsed = parsePrincipal(value);
  if (parsed === null || parsed.kind !== kind) {
    throw new AccessUsageError("PRINCIPAL_INVALID", `This does not make a principal of kind ${kind}.`);
  }
  return value;
}

/** The only way to build a principal (2.1). Lower-cases, and throws on anything malformed. */
export const P = Object.freeze({
  user: (id: string): string => build("user", "user:", id),
  org: (id: string): string => build("org", "org:", id),
  team: (id: string): string => build("team", "team:", id),
  teamManagers: (id: string): string => build("platform_group", "group:team-managers:", id),
  orgAdmins: (id: string): string => build("platform_group", "group:org-admins:", id),
  productAdmins: (key: string, orgId: string): string =>
    build("platform_group", "group:product-admins:", key, ":", orgId),
  labGroup: (key: string, name: string, orgId: string, id?: string): string =>
    id === undefined
      ? build("lab_group", "group:", key, ":", name, ":", orgId)
      : build("lab_group", "group:", key, ":", name, ":", orgId, ":", id),
  cap: (id: string): string => build("cap", "cap:", id),
  runs: (orgId: string): string => build("runs", "runs:", orgId),
  svc: (key: string, orgId: string): string => build("svc", "svc:", key, ":", orgId),
  key: (id: string): string => build("key", "key:", id),
  thing: (key: string, type: string, id: string): string =>
    build("thing", "thing:", key, "/", type, "/", id),
  public: "public",
});

/* --------------------------------------------------------------- what a caller may carry */

/**
 * The principals of a caller that count, for the rule and for every filter alike.
 *
 * The functions below only ever build good callers. This is the second lock, for a caller that
 * was put together by hand: `public` is never carried, a malformed string is nobody, a
 * principal of another organisation counts as nothing, and the caller of the emergency route
 * is nobody everywhere but there (10.5).
 */
export function countingPrincipals(
  caller: Pick<Caller, "principals"> & Partial<Pick<Caller, "organisationId" | "emergency">>,
): readonly ParsedPrincipal[] {
  if (caller.emergency === true) return [];
  const known = parsedLists.get(caller.principals);
  if (known !== undefined && known.organisationId === caller.organisationId) return known.parsed;

  const parsed: ParsedPrincipal[] = [];
  for (const value of new Set(caller.principals)) {
    const principal = parsePrincipal(value);
    if (principal === null || principal.kind === "public") continue;
    if (
      caller.organisationId !== undefined &&
      principal.organisationId !== null &&
      principal.organisationId !== caller.organisationId
    ) {
      continue;
    }
    parsed.push(principal);
  }
  // Remembered for lists nobody can change any more, so for every caller of this file.
  if (Object.isFrozen(caller.principals)) {
    parsedLists.set(caller.principals, { organisationId: caller.organisationId, parsed });
  }
  return parsed;
}

const parsedLists = new WeakMap<
  readonly string[],
  { organisationId: string | undefined; parsed: readonly ParsedPrincipal[] }
>();

/* --------------------------------------------------------------------------- reporting */

/** Enough for every value that is wrong for a reason, and a limit for a source that has none. */
const REPORTED_MAX = 1_000;
const reported = new Set<string>();

const toConsole: Log = (entry) => {
  console.warn(`[access] ${entry.code} ${entry.message}`, entry.detail ?? {});
};

function reportDropped(value: unknown, why: string, log: Log | undefined): void {
  const shown = String(typeof value === "string" ? value : typeof value).slice(0, PRINCIPAL_MAX);
  if (reported.has(shown) || reported.size >= REPORTED_MAX) return;
  reported.add(shown);
  (log ?? toConsole)({
    level: "warn",
    code: "UNKNOWN_PRINCIPAL",
    message: why,
    detail: { principal: shown },
  });
}

/* ----------------------------------------------------------------------------- callers */

function lower(value: string): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function sorted(principals: Iterable<string>): readonly string[] {
  return Object.freeze([...new Set(principals)].sort());
}

function makeCaller(
  callerKind: CallerKind,
  organisationId: string,
  principals: Iterable<string>,
  patch: Partial<Caller> = {},
): Caller {
  return {
    organisationId: lower(organisationId),
    principals: sorted(principals),
    callerKind,
    personUserId: null,
    capabilityId: null,
    viaRef: null,
    keyId: null,
    scopes: null,
    humanPresent: false,
    reach: null,
    capabilityOwnerUserId: null,
    context: null,
    ...patch,
  };
}

function assertProductKey(productKey: string): void {
  if (!isProductKey(productKey)) {
    throw new AccessUsageError("PRODUCT_KEY_INVALID", "The product key is malformed or reserved.");
  }
}

/** The kinds a platform answer may hold. Everything else comes from the package or the Lab. */
const SENT_KINDS: readonly PrincipalKind[] = ["user", "org", "team", "platform_group"];

/**
 * `user`, `org`, `team`, `team-managers`, `org-admins`, `product-admins` of one context: from
 * the platform's own list when it sent one, else derived. Both ways give the same set.
 */
function platformPrincipals(context: AccessContext, productKey: string, log?: Log): string[] {
  const userId = lower(context.userId);
  const organisationId = lower(context.organisationId);
  const isOrgAdmin = context.orgRole === "owner" || context.orgRole === "admin";
  const candidates: string[] = [];

  if (context.principals !== undefined) {
    candidates.push(...context.principals);
  } else {
    candidates.push(`user:${userId}`, `org:${organisationId}`);
    for (const team of context.collections) {
      const id = lower(team.id);
      candidates.push(`team:${id}`);
      const manages = team.role === undefined ? team.isOwner === true : team.role === "manager";
      if (manages) candidates.push(`group:team-managers:${id}`);
    }
    if (isOrgAdmin) candidates.push(`group:org-admins:${organisationId}`);
  }

  const accepted: string[] = [];
  for (const candidate of candidates) {
    const parsed = parsePrincipal(candidate);
    const fits =
      parsed !== null &&
      SENT_KINDS.includes(parsed.kind) &&
      (parsed.kind !== "user" || parsed.id === userId) &&
      (parsed.organisationId === null || parsed.organisationId === organisationId);
    if (!fits) {
      reportDropped(candidate, "Not a principal this person can carry. It was dropped.", log);
      continue;
    }
    // Follows from the final product role, below: a local ungoverned policy may have changed it.
    if (parsed.group === "product-admins") continue;
    // A sent list and a role that disagree: the narrower one counts. The machine route may not
    // know the role at all, and a reduced context has none.
    if (parsed.group === "org-admins" && !isOrgAdmin) continue;
    accepted.push(candidate);
  }
  if (context.productRole === "product_admin") {
    accepted.push(P.productAdmins(productKey, organisationId));
  }
  return accepted;
}

/** The groups the product computes itself. A failure is an outage, never "no groups" (8.1). */
async function labGroupsOf(
  context: AccessContext,
  callerKind: CallerKind,
  options: {
    productKey: string;
    labPrincipals?: LabPrincipals;
    /** Groups to leave out, because an admin role stands behind them (8.2). */
    without: readonly string[];
    log?: Log;
  },
): Promise<string[]> {
  if (options.labPrincipals === undefined) return [];
  let answer: unknown;
  try {
    answer = await options.labPrincipals(context, callerKind);
  } catch (error) {
    throw new AccessUnavailableError("The groups of this product could not be read.", error);
  }
  if (!Array.isArray(answer)) {
    throw new AccessUnavailableError("The groups of this product could not be read.");
  }
  const organisationId = lower(context.organisationId);
  const groups: string[] = [];
  for (const value of answer as unknown[]) {
    const parsed = parsePrincipal(value);
    if (
      parsed === null ||
      parsed.kind !== "lab_group" ||
      parsed.productKey !== options.productKey ||
      parsed.organisationId !== organisationId
    ) {
      reportDropped(value, "Not a group of this product and organisation. It was dropped.", options.log);
      continue;
    }
    if (parsed.group !== null && options.without.includes(parsed.group)) continue;
    groups.push(parsed.principal);
  }
  return groups;
}

/** Contexts that stand for a person. A list of what is allowed, so a new source is refused. */
const PERSON_SOURCES: readonly string[] = ["platform", "local", "api-key"];

/**
 * The caller for a person: a session, a personal key, or a verified token that names one (8.1).
 *
 * `context` is the one AFTER the product's own ungoverned policy. Without a product role the
 * caller carries nothing. A Suite token in a header is a `token`, never a `session`: only the
 * product's own session helper may say `session`, and only for the Suite's cookie.
 *
 * With `key` the person acts as a member, like through an agent (8.2; owner, 29 Dec 2026): nobody
 * sits at the screen, and a key lies in programs the company does not see. This is the only place
 * that decides it, so whoever reads `principals` or `context` of the caller follows.
 */
export async function principalsOf(
  context: AccessContext,
  options: PrincipalsOptions,
): Promise<Caller> {
  const mode: unknown = options.mode;
  if (mode !== "session" && mode !== "key" && mode !== "token") {
    throw new AccessUsageError(
      "MODE_MISSING",
      'principalsOf needs mode "session", "key" or "token". There is no default.',
    );
  }
  assertProductKey(options.productKey);
  if (!PERSON_SOURCES.includes(context.source)) {
    throw new AccessUsageError(
      "SOURCE_NOT_A_PERSON",
      `A context with source "${context.source}" stands for no person.`,
    );
  }
  if (mode === "session" && context.source === "api-key") {
    throw new AccessUsageError("MODE_MISMATCH", "This context came from the machine route.");
  }
  const acting = mode === "key" ? reduceContext(context) : context;
  const without = mode === "key" ? (options.adminLikeGroups ?? []) : [];
  const principals =
    acting.productRole === null
      ? []
      : [
          ...platformPrincipals(acting, options.productKey, options.log),
          ...(await labGroupsOf(acting, "human", { ...options, without })),
        ];
  return makeCaller("human", context.organisationId, principals, {
    personUserId: lower(context.userId),
    humanPresent: mode === "session",
    keyId: mode === "session" ? null : (options.keyId ?? null),
    scopes: mode === "session" ? null : (options.scopes ?? null),
    context: acting,
    ...(mode === "key" ? { actsAsMember: true } : {}),
  });
}

/**
 * The person without the two admin roles (8.2). Runs BEFORE the Lab is asked for its groups:
 * a Lab that derives a role from `productRole` would otherwise bring the admin back.
 */
export function reduceContext(context: AccessContext): AccessContext {
  const reduced: AccessContext = {
    ...context,
    orgRole: "member",
    productRole: context.productRole === null ? null : "user",
    // `mayPublish` of a product admin follows from that role (`parseAccessContext`), and whether
    // the switch is on for the person as well is no longer to be seen: no.
    mayPublish: context.productRole === "product_admin" ? false : context.mayPublish,
    collections: context.collections.map((team) => ({ ...team })),
  };
  if (context.principals !== undefined) {
    reduced.principals = context.principals.filter((principal) => {
      const group = parsePrincipal(principal)?.group;
      return group !== "org-admins" && group !== "product-admins";
    });
  }
  return reduced;
}

/** A job of a product, without a person (8.3). The caller has checked the product gate. */
export function servicePrincipals(productKey: string, orgId: string): Caller {
  return makeCaller("service", orgId, [P.svc(productKey, orgId), P.runs(orgId)]);
}

/** A company key: stored scopes and the company, never the view of its creator (3.2). */
export function keyPrincipals(key: {
  id: string;
  organisationId: string;
  scopes: readonly string[];
}): Caller {
  const principal = P.key(key.id);
  return makeCaller("key", key.organisationId, [principal, P.org(key.organisationId)], {
    keyId: principal.slice("key:".length),
    scopes: [...key.scopes],
  });
}

type MachineGroups = Pick<RunPrincipalsOptions, "productKey" | "groupsWithoutPerson">;

/**
 * The own groups a machine without a person carries (24x, N26). Names come in and principals go out,
 * so nobody can point at a group of another product or organisation.
 *
 * Through such a group a machine owns nothing (`levelThroughOwn`), which it tells from the reach of the
 * run. So a run with the reach of a person must never get one from here.
 */
function machineGroups({ productKey, groupsWithoutPerson: names }: MachineGroups, orgId: string): string[] {
  if (names === undefined) return [];
  if (!Array.isArray(names)) {
    throw new AccessUsageError("PRINCIPAL_INVALID", "groupsWithoutPerson is a list of names.");
  }
  return names.map((name) => P.labGroup(productKey, name, orgId));
}

/**
 * For a company key the product checks itself, after `keyPrincipals`: the key with the groups of
 * `groupsWithoutPerson` in its own organisation. A key that carries nothing stays without. Any other
 * kind of caller is a mistake and throws: a chat would get back a group that was taken from it.
 */
export function withLabGroups(caller: Caller, options: MachineGroups): Caller {
  assertProductKey(options.productKey);
  if (caller.callerKind !== "key") {
    throw new AccessUsageError("OPERATION_NOT_ALLOWED", "Only a company key gets the groups of the product this way.");
  }
  const groups = machineGroups(options, caller.organisationId);
  if (groups.length === 0 || caller.principals.length === 0) return caller;
  return { ...caller, principals: sorted([...caller.principals, ...groups]) };
}

/** A thing that acts itself. It carries exactly its own name, and so sees no company things. */
export function thingPrincipal(ref: {
  productKey: string;
  type: string;
  id: string;
  organisationId: string;
  scopes?: readonly string[];
}): Caller {
  // Checked although no principal carries it: an empty organisation must not pass unseen.
  P.org(ref.organisationId);
  return makeCaller("thing", ref.organisationId, [P.thing(ref.productKey, ref.type, ref.id)], {
    scopes: ref.scopes === undefined ? null : [...ref.scopes],
  });
}

/**
 * The caller of the emergency route and of nothing else (10.5, 13.3): an organisation admin at
 * the screen, with or without access to the product. `session` is the verified session of the
 * product's own helper, and `context` must be the same person's.
 */
export function emergencyCaller(context: AccessContext, session: SessionIdentity): Caller {
  const same =
    lower(context.userId) !== "" &&
    lower(context.userId) === lower(session.userId) &&
    lower(context.organisationId) === lower(session.organisationId);
  if (!same || (context.source !== "platform" && context.source !== "local")) {
    throw new AccessUsageError("MODE_MISMATCH", "The context does not belong to this session.");
  }
  // The role of the context, not the one in the session token: the platform's is the live one.
  if (context.orgRole !== "owner" && context.orgRole !== "admin") {
    throw new AccessRefusedError("FORBIDDEN");
  }
  return makeCaller("human", context.organisationId, [P.orgAdmins(context.organisationId)], {
    personUserId: lower(context.userId),
    humanPresent: true,
    emergency: true,
  });
}

/* -------------------------------------------------------------------------------- reach */

/**
 * What a run of this capability may see besides the entries that name it (4). Computed at every
 * token issue, never stored.
 *
 * `person:` appears only when nobody but the owner can see or edit the capability, because such
 * a run sees the owner's private things. Therefore an entry this build cannot read counts as
 * "somebody else": it ends `person:`.
 *
 * `teams` holds the platform's answer about the teams on the list. An answer that is needed and
 * missing throws: no answer means no token.
 */
export function reachOf(capability: ReachInput, teams: ReadonlyMap<string, ReachTeam>): Reach {
  const machine: readonly PrincipalKind[] = ["svc", "key", "thing", "runs"];
  const others = new Set<string>();
  for (const entry of capability.entries) {
    const kind = parsePrincipal(entry.principal)?.kind;
    if (kind === undefined || !machine.includes(kind)) others.add(entry.principal);
  }
  const owner = capability.ownerUserId;
  if (others.size === 0) {
    if (owner === null) return "org";
    P.user(owner);
    return `person:${lower(owner)}`;
  }

  const named = [...others].filter((principal) => parsePrincipal(principal)?.kind === "team");
  if (named.length !== 1) return "org";
  const teamId = (named[0] as string).slice("team:".length);
  const managers = P.teamManagers(teamId);
  if (others.size > (others.has(managers) ? 2 : 1)) return "org";
  // Without an owner only the managers of the very team keep the reach at the team.
  if (owner === null && capability.managedBy !== managers) return "org";

  const team = teams.get(teamId);
  if (team === undefined) {
    throw new AccessUnavailableError("The team of this capability could not be checked.");
  }
  if (!team.exists || team.archived) return "org";
  return owner === null || team.ownerIsMember ? `team:${teamId}` : "org";
}

/* ------------------------------------------------------------------------------- tokens */

const TOKEN_TYPES: readonly OnBehalfTokenType[] = [
  "beyondles-obo+jwt",
  "beyondles-obo-key+jwt",
  "beyondles-obo-via+jwt",
  "beyondles-obo-cap+jwt",
  "beyondles-obo-thing+jwt",
  "beyondles-obo-orgkey+jwt",
];

function claimsInvalid(message: string): AccessUsageError {
  const code: AccessUsageCode = "CLAIMS_INVALID";
  return new AccessUsageError(code, message);
}

/** The type of a verified token. The two old ones may come without `typ`. */
function tokenType(claims: OnBehalfClaimsAny): OnBehalfTokenType {
  const type = claims.typ ?? (claims.key === undefined ? "beyondles-obo+jwt" : "beyondles-obo-key+jwt");
  if (!TOKEN_TYPES.includes(type as OnBehalfTokenType)) throw claimsInvalid("Unknown type of token.");
  // Claims of a new type on an old one: some verifier did not do its work. Reading such a token
  // as "a person" would give back what the new types take away.
  const old = type === "beyondles-obo+jwt" || type === "beyondles-obo-key+jwt";
  const newClaims = [claims.via, claims.cap, claims.reach, claims.thing, claims.owner];
  if (old && newClaims.some((claim) => claim !== undefined)) {
    throw claimsInvalid("This type of token does not carry these claims.");
  }
  return type as OnBehalfTokenType;
}

function need(value: string | undefined, claim: string): string {
  if (typeof value !== "string" || value === "") throw claimsInvalid(`The claim ${claim} is missing.`);
  return value;
}

/** A person's context, freshly fetched. Every failure is a refusal or an outage, never a guess. */
async function fetchPerson(
  person: FetchPersonContext,
  orgId: string,
  userId: string,
  issuedAt: Date,
): Promise<AccessContext> {
  let context: AccessContext;
  try {
    context = await person(orgId, userId, issuedAt);
  } catch (error) {
    if (error instanceof AccessRefusedError || error instanceof AccessUnavailableError) throw error;
    throw new AccessUnavailableError("The person behind this call could not be checked.", error);
  }
  // An answer about somebody else is no answer. The template checks the same today.
  if (
    typeof context !== "object" ||
    context === null ||
    lower(context.userId) !== lower(userId) ||
    lower(context.organisationId) !== lower(orgId)
  ) {
    throw new AccessUnavailableError("The person check answered about somebody else.");
  }
  if (!PERSON_SOURCES.includes(context.source)) {
    throw new AccessUsageError("SOURCE_NOT_A_PERSON", "The person check answered with no person.");
  }
  return context;
}

/** A person who must have access to the product: a token that names somebody without it is refused. */
async function personWithProduct(
  person: FetchPersonContext,
  orgId: string,
  userId: string,
  issuedAt: Date,
): Promise<AccessContext> {
  const context = await fetchPerson(person, orgId, userId, issuedAt);
  if (context.productRole === null) throw new AccessRefusedError("KEY_OWNER_NO_ACCESS");
  return context;
}

/** The owner of a capability: missing product access is an answer here (3.4), not a refusal. */
async function ownerContext(
  person: FetchPersonContext,
  orgId: string,
  userId: string,
  issuedAt: Date,
): Promise<AccessContext | null> {
  try {
    return await personWithProduct(person, orgId, userId, issuedAt);
  } catch (error) {
    if (error instanceof AccessRefusedError && error.code === "KEY_OWNER_NO_ACCESS") return null;
    throw error;
  }
}

async function hasProduct(fetch: PersonAndProduct, orgId: string): Promise<boolean> {
  let answer: unknown;
  try {
    answer = await fetch.organisationHasProduct(orgId);
  } catch (error) {
    if (error instanceof AccessUnavailableError) throw error;
    throw new AccessUnavailableError("The product of this organisation could not be checked.", error);
  }
  if (typeof answer !== "boolean") {
    throw new AccessUnavailableError("The product of this organisation could not be checked.");
  }
  return answer;
}

/** Nothing instead of the principals when the organisation does not have the product (3.4). */
async function gated(fetch: PersonAndProduct, orgId: string, caller: Caller): Promise<Caller> {
  return (await hasProduct(fetch, orgId)) ? caller : { ...caller, principals: sorted([]) };
}

/**
 * The caller for EVERY verified on-behalf token (8.2). One function, so that no door has a
 * second reading of a token.
 *
 * Order for everything an agent does for a person: fetch, reduce, ask the Lab, and hand on the
 * reduced context only. Throws `AccessRefusedError` (person gone, floor passed, no product
 * access) and `AccessUnavailableError` (no answer).
 */
export async function runPrincipals(
  claims: OnBehalfClaimsAny,
  fetch: PersonAndProduct,
  options: RunPrincipalsOptions,
): Promise<Caller> {
  assertProductKey(options.productKey);
  const type = tokenType(claims);
  const org = lower(claims.org);
  if (!UUID_ONLY.test(org)) throw claimsInvalid("The claim org is no organisation.");
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
    throw claimsInvalid("The claim iat is missing.");
  }
  const issuedAt = new Date(claims.iat * 1000);
  // Asked for every token, so that a wrong name shows with the first call and not with the first run.
  const groups = machineGroups(options, org);
  if (groups.some((group) => options.adminLikeGroups?.includes(parsePrincipal(group)?.group ?? "") === true)) {
    throw new AccessUsageError("PRINCIPAL_INVALID", "groupsWithoutPerson: an admin role stands behind this group.");
  }

  switch (type) {
    case "beyondles-obo-via+jwt":
      return viaCaller(claims, org, issuedAt, fetch, options);
    case "beyondles-obo-cap+jwt":
      return capCaller(claims, org, issuedAt, fetch, options);
    case "beyondles-obo-thing+jwt": {
      const parsed = parsePrincipal(`thing:${lower(need(claims.thing, "thing"))}`);
      if (parsed === null || parsed.kind !== "thing" || parsed.productKey !== claims.cp) {
        throw claimsInvalid("The claim thing does not belong to the calling product.");
      }
      const caller = thingPrincipal({
        productKey: parsed.productKey,
        type: parsed.type as string,
        id: parsed.id as string,
        organisationId: org,
        scopes: claims.scp ?? [],
      });
      return gated(fetch, org, caller);
    }
    case "beyondles-obo-orgkey+jwt": {
      const id = need(claims.key, "key");
      const key = keyPrincipals({ id, organisationId: org, scopes: claims.scp ?? [] });
      return gated(fetch, org, withLabGroups(key, options));
    }
    case "beyondles-obo-key+jwt": {
      const context = await personWithProduct(fetch.person, org, need(claims.sub, "sub"), issuedAt);
      return principalsOf(context, {
        productKey: options.productKey,
        mode: "key",
        labPrincipals: options.labPrincipals,
        adminLikeGroups: options.adminLikeGroups,
        keyId: need(claims.key, "key"),
        scopes: claims.scp ?? [],
        log: options.log,
      });
    }
    default:
      return classicCaller(claims, org, issuedAt, fetch, options);
  }
}

/** One function for every verified token, under the name the doors use (8.2). */
export const callerFromClaims = runPrincipals;

/** The principals of a person as an agent may use them. `context` is already reduced. */
async function reducedPrincipals(
  context: AccessContext,
  callerKind: "via" | "run",
  options: RunPrincipalsOptions,
): Promise<string[]> {
  return [
    ...platformPrincipals(context, options.productKey, options.log),
    ...(await labGroupsOf(context, callerKind, { ...options, without: options.adminLikeGroups ?? [] })),
  ];
}

/** Chat, Telegram, a direct task, or a run a human started by hand. */
async function viaCaller(
  claims: OnBehalfClaimsAny,
  org: string,
  issuedAt: Date,
  fetch: PersonAndProduct,
  options: RunPrincipalsOptions,
): Promise<Caller> {
  const via = claims.via;
  if (via === undefined || (via.kind !== "agent" && via.kind !== "capability")) {
    throw claimsInvalid("The claim via is missing.");
  }
  const viaId = need(via.id, "via.id");
  const capability = via.kind === "capability" ? P.cap(viaId) : null;
  const context = await personWithProduct(fetch.person, org, need(claims.sub, "sub"), issuedAt);
  const reduced = reduceContext(context);
  const principals = await reducedPrincipals(reduced, "via", options);

  if (capability !== null && options.coveredCapability !== undefined) {
    // The starter with his admin groups: a consent may have been given to exactly those. The
    // Lab's groups are the reduced ones; the full context is not handed to the Lab.
    const starter = sorted([
      ...platformPrincipals(context, options.productKey, options.log),
      ...principals,
    ]);
    let covered: unknown;
    try {
      covered = await options.coveredCapability(org, capability.slice("cap:".length), starter);
    } catch (error) {
      if (error instanceof AccessUnavailableError) throw error;
      throw new AccessUnavailableError("The consents of this capability could not be read.", error);
    }
    if (covered === true) principals.push(capability);
  }
  return makeCaller("via", org, principals, {
    personUserId: lower(context.userId),
    capabilityId: capability === null ? null : capability.slice("cap:".length),
    viaRef: { kind: via.kind, id: capability === null ? viaId : capability.slice("cap:".length) },
    scopes: claims.scp ?? [],
    context: reduced,
  });
}

/** A run without a human: the capability, and what its reach adds (3.4, 4). */
async function capCaller(
  claims: OnBehalfClaimsAny,
  org: string,
  issuedAt: Date,
  fetch: PersonAndProduct,
  options: RunPrincipalsOptions,
): Promise<Caller> {
  const capability = P.cap(need(claims.cap, "cap"));
  const owner = claims.owner === undefined ? null : P.user(claims.owner).slice("user:".length);
  const reach = parseReach(need(claims.reach, "reach"));
  if (reach.kind === "person" && reach.id !== owner) {
    throw claimsInvalid("The reach names a person who is not the owner.");
  }
  const facts: Partial<Caller> = {
    capabilityId: capability.slice("cap:".length),
    scopes: claims.scp ?? [],
    reach: reach.id === null ? "org" : `${reach.kind}:${reach.id}`,
    capabilityOwnerUserId: owner,
    personUserId: reach.kind === "person" ? reach.id : null,
  };
  if (!(await hasProduct(fetch, org))) return makeCaller("run", org, [], facts);

  const context = owner === null ? null : await ownerContext(fetch.person, org, owner, issuedAt);
  // The owner lost the product: what the capability got by name stays, everything else goes.
  if (owner !== null && context === null) return makeCaller("run", org, [capability], facts);

  const principals = [capability, P.runs(org)];
  if (reach.kind === "person" && context !== null) {
    const reduced = reduceContext(context);
    principals.push(...(await reducedPrincipals(reduced, "run", options)));
    return makeCaller("run", org, principals, { ...facts, context: reduced });
  }
  principals.push(P.org(org), ...machineGroups(options, org));
  if (reach.kind === "team" && reach.id !== null) principals.push(P.team(reach.id));
  return makeCaller("run", org, principals, facts);
}

function parseReach(value: string): { kind: "person" | "team" | "org"; id: string | null } {
  const reach = lower(value);
  if (reach === "org") return { kind: "org", id: null };
  const [kind, id, rest] = reach.split(":");
  if ((kind !== "person" && kind !== "team") || id === undefined || rest !== undefined || !UUID_ONLY.test(id)) {
    throw claimsInvalid("The claim reach is malformed.");
  }
  return { kind, id };
}

/** `beyondles-obo+jwt`: a person, a job of a product, or an agent of the old kind. */
async function classicCaller(
  claims: OnBehalfClaimsAny,
  org: string,
  issuedAt: Date,
  fetch: PersonAndProduct,
  options: RunPrincipalsOptions,
): Promise<Caller> {
  // A named person is checked whenever there is one, also when an agent decides the view.
  const context =
    claims.sub === undefined
      ? null
      : await personWithProduct(fetch.person, org, need(claims.sub, "sub"), issuedAt);
  if (claims.agt !== undefined) return oldAgentCaller(claims.agt, org, issuedAt, fetch, options);
  if (context === null) {
    // Built in either case: a name that is no product never becomes a caller.
    const job = servicePrincipals(claims.cp, org);
    if (options.oldSightWithoutPerson !== true) return gated(fetch, org, job);
    // 24m.8: until the last step it sees what an old agent of the organisation sees. That sight is
    // frozen, so the groups of N26 do not come with it.
    const frozen = { ...options, groupsWithoutPerson: undefined };
    return oldAgentCaller({ id: claims.cp, level: "organisation" }, org, issuedAt, fetch, frozen);
  }

  if (claims.cp !== "horaizon") {
    const caller = await principalsOf(context, {
      productKey: options.productKey,
      mode: "token",
      labPrincipals: options.labPrincipals,
      log: options.log,
    });
    // Only a real name of another product. Anything else is left out here, not refused at a creation.
    const named = isProductKey(claims.cp) && claims.cp !== options.productKey;
    return named ? { ...caller, callingProduct: claims.cp } : caller;
  }
  // From Beyondles HorAIzon a chat could ask for this old type to get the admin roles back that
  // `via` takes away. So it gets exactly the principals of `via`, and stays a person otherwise.
  const reduced = reduceContext(context);
  return makeCaller("human", org, await reducedPrincipals(reduced, "via", options), {
    personUserId: lower(context.userId),
    context: reduced,
    actsAsMember: true,
  });
}

/**
 * An agent of the old kind, until the last step of the card: exactly today's sight
 * (`getOnBehalfAccessContext` in the Labs), as a run. `runs:` keeps company places readable.
 */
async function oldAgentCaller(
  agent: NonNullable<OnBehalfClaimsAny["agt"]>,
  org: string,
  issuedAt: Date,
  fetch: PersonAndProduct,
  options: RunPrincipalsOptions,
): Promise<Caller> {
  const reach = `agt:${agent.level}`;
  if (agent.level === "private") {
    const owner = need(agent.owner, "agt.owner");
    const context = await personWithProduct(fetch.person, org, owner, issuedAt);
    // The Lab's groups come from the full context here, as today; only the two groups of the
    // platform's admins fall away.
    const principals = [
      ...platformPrincipals(reduceContext(context), options.productKey, options.log),
      ...(await labGroupsOf(context, "run", { ...options, without: [] })),
    ];
    return makeCaller("run", org, principals, { reach, capabilityOwnerUserId: lower(owner) });
  }
  const company = [P.org(org), P.runs(org), ...machineGroups(options, org)];
  if (agent.level === "collection") {
    const team = P.team(need(agent.col, "agt.col"));
    return gated(fetch, org, makeCaller("run", org, [team, ...company], { reach }));
  }
  if (agent.level === "organisation") {
    return gated(fetch, org, makeCaller("run", org, company, { reach }));
  }
  throw claimsInvalid("The claim agt is malformed.");
}

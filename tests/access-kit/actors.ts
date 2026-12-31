/**
 * The cast and the actors of the leak suite (SPEC-access-core 20.3).
 *
 * The kit supplies them, a product only signs them in: through its session helper, its key store
 * and its token verifier, exactly as in real life. Every caller below is built by the injected
 * rule, never by hand.
 */
import type { AccessContext, AccessRule, Caller, LabPrincipals, ScopeFallback, TokenClaims } from "./rule";

const id = (head: string, last: number) => `${head}000000-0000-4000-8000-${String(last).padStart(12, "0")}`;

export const ORG1 = id("0a", 101);
export const ORG2 = id("0a", 102);
/** Anna manages it. */
export const T1 = id("11", 101);
/** Ben is in it, Anna is not. */
export const T2 = id("22", 102);
/** A team of the second organisation; Cem and Dora are in it. */
export const T9 = id("99", 109);

export const PEOPLE = {
  anna: id("aa", 101),
  ben: id("bb", 102),
  cem: id("cc", 103),
  dora: id("dd", 104),
  /** Organisation admin without a single entry. */
  olga: id("a1", 105),
  /** Member without access to the product. */
  nils: id("a2", 106),
  /** Admin of the product, and of HR where a product has that group. */
  hanna: id("a3", 107),
  /** The third person who shares C4 with Ben. */
  tom: id("a4", 108),
} as const;
export type PersonName = keyof typeof PEOPLE;

/** No product shows these by accident, so one of them in an answer is a leak. */
export const FULL_NAMES: Readonly<Record<PersonName, string>> = {
  anna: "Anna Leakproof-Albers",
  ben: "Ben Leakproof-Brandt",
  cem: "Cem Leakproof-Celik",
  dora: "Dora Leakproof-Dietz",
  olga: "Olga Leakproof-Otto",
  nils: "Nils Leakproof-Noll",
  hanna: "Hanna Leakproof-Hahn",
  tom: "Tom Leakproof-Thoma",
};

export const CAPABILITIES = {
  /** Private to Anna: its runs carry Anna without her admin roles. */
  c1: { id: id("c1", 101), owner: PEOPLE.anna, reach: `person:${PEOPLE.anna}`, circle: [`user:${PEOPLE.anna}`] },
  /** Shared with T2, but Anna is not in T2: its runs see company things only. */
  c2: { id: id("c2", 102), owner: PEOPLE.anna, reach: "org", circle: [`team:${T2}`, `user:${PEOPLE.anna}`] },
  /** Shared with T2 by Ben, who is in T2. */
  c3: { id: id("c3", 103), owner: PEOPLE.ben, reach: `team:${T2}`, circle: [`team:${T2}`, `user:${PEOPLE.ben}`] },
  /** Anna's, later shared with Ben by Tom. Whether Anna agreed is what the suite changes. */
  c4: {
    id: id("c4", 104),
    owner: PEOPLE.anna,
    reach: "org",
    circle: [`user:${PEOPLE.anna}`, `user:${PEOPLE.ben}`],
  },
  /** Company-wide. */
  c5: { id: id("c5", 105), owner: PEOPLE.anna, reach: "org", circle: [`org:${ORG1}`, `user:${PEOPLE.anna}`] },
} as const;

export const PERSONAL_KEY_ID = id("e1", 101);
export const PERSONAL_READ_KEY_ID = id("e2", 102);
export const COMPANY_KEY_ID = id("e3", 103);
export const COMPANY_READ_KEY_ID = id("e4", 104);
export const WORKER_KEY_ID = id("e6", 106);
export const ORG_ADMIN_KEY_ID = id("e7", 107);
export const PRODUCT_ADMIN_KEY_ID = id("e8", 108);
export const AGENT_ID = id("e5", 105);
/** The product that calls as a service. */
export const CALLING_PRODUCT = "suite";

export interface CastTeam {
  id: string;
  organisationId: string;
  name: string;
  members: Array<{ userId: string; role: "manager" | "member" }>;
}
export interface CastPerson {
  userId: string;
  name: string;
  email: string;
  /** What the platform answers about him, per organisation he belongs to. */
  contexts: AccessContext[];
}
/** What a product feeds its stand-in for the platform with, once, before the first call. */
export interface Cast {
  organisations: string[];
  persons: CastPerson[];
  teams: CastTeam[];
  capabilities: Array<{ id: string; organisationId: string; ownerUserId: string; reach: string; circle: readonly string[] }>;
  personalKeys: Array<{ id: string; userId: string; organisationId: string; scopes: readonly string[] }>;
  companyKeys: Array<{ id: string; organisationId: string; scopes: readonly string[] }>;
}

/** How a product has to let an actor in. */
export type SignIn =
  | { kind: "session"; userId: string; organisationId: string }
  | { kind: "personal-key"; keyId: string; userId: string; organisationId: string; scopes: readonly string[] }
  | { kind: "company-key"; keyId: string; organisationId: string; scopes: readonly string[] }
  /** The claims of an on-behalf token the product verifies as if the platform had signed it. */
  | { kind: "token"; claims: TokenClaims }
  | { kind: "none" };

export type MachineKind =
  | "personal-key"
  | "company-key"
  | "worker-key"
  | "via-agent"
  | "via-capability"
  | "run"
  | "service"
  | "thing"
  | "old-agent";

export interface Actor {
  name: string;
  signIn: SignIn;
  organisationId: string;
  /** The person behind it, if there is one. */
  userId: string | null;
  /** Which kind of machine, `null` for a person at the screen and for nobody. */
  machine: MachineKind | null;
  /** Scope words it is limited to. `null` = none apply. */
  scopes: readonly string[] | null;
}

export interface ActorOptions {
  productKey: string;
  /** Every scope word of the product, for the actors that may do everything. */
  allScopes: readonly string[];
  /** The scope words that only read. */
  readScopes: readonly string[];
  /** Type names of the product: the `thing` actor is one of them. */
  thingType: string;
  /** The scope words of the scheduled jobs (`trigger: "worker"`). Given: there is a worker key with exactly these. */
  workerScopes?: readonly string[];
  /** What the product lets a classic token do, which carries no scopes. Without it nothing limits one. */
  fallback?: ScopeFallback;
  /**
   * Every word the key form of the product offers, the old `*` included. The personal and the company key
   * that may do everything carry them beside `allScopes`; reading keys, worker keys and tokens do not.
   * Give `leakCast` and `leakActors` the same list.
   */
  keyScopes?: readonly string[];
}

/** What a key that may do everything carries. Without `keyScopes` the list of the product as it is. */
function fullKeyScopes({ allScopes, keyScopes }: Pick<ActorOptions, "allScopes" | "keyScopes">): readonly string[] {
  if (keyScopes === undefined) return allScopes;
  if (keyScopes.some((word) => word.trim() === "")) throw new Error("access-kit: keyScopes holds an empty word.");
  const twice = keyScopes.find((word, index) => keyScopes.indexOf(word) !== index);
  if (twice !== undefined) throw new Error(`access-kit: keyScopes holds "${twice}" twice.`);
  return [...new Set([...allScopes, ...keyScopes])];
}

const MANAGER = "manager" as const;
const MEMBER = "member" as const;

function teams(): CastTeam[] {
  return [
    { id: T1, organisationId: ORG1, name: "Sales", members: [{ userId: PEOPLE.anna, role: MANAGER }, { userId: PEOPLE.tom, role: MEMBER }] },
    { id: T2, organisationId: ORG1, name: "Service", members: [{ userId: PEOPLE.ben, role: MEMBER }, { userId: PEOPLE.tom, role: MANAGER }] },
    { id: T9, organisationId: ORG2, name: "Delta", members: [{ userId: PEOPLE.cem, role: MEMBER }, { userId: PEOPLE.dora, role: MANAGER }] },
  ];
}

function contextOf(name: PersonName, organisationId: string): AccessContext {
  const userId = PEOPLE[name];
  const admin = name === "olga";
  return {
    userId,
    organisationId,
    email: `${name}@leakproof.test`,
    orgRole: admin ? "admin" : "member",
    productRole: name === "nils" ? null : name === "hanna" ? "product_admin" : "user",
    governed: true,
    accessMode: "assigned",
    mayPublish: name === "hanna",
    releaseStep: null,
    collections: teams()
      .filter((team) => team.organisationId === organisationId)
      .flatMap((team) => {
        const member = team.members.find((one) => one.userId === userId);
        return member === undefined
          ? []
          : [{ id: team.id, name: team.name, isOwner: member.role === MANAGER, role: member.role }];
      }),
    grantedIds: {},
    personalAllowed: true,
    membersMayShareOrg: true,
    membersMayCreateCollections: true,
    source: "platform",
    productRoleSource: "platform",
  } as AccessContext;
}

export function leakCast(options: Pick<ActorOptions, "allScopes" | "readScopes" | "workerScopes" | "keyScopes">): Cast {
  const keyScopes = fullKeyScopes(options);
  const organisationsOf = (name: PersonName) =>
    name === "cem" ? [ORG1, ORG2] : name === "dora" ? [ORG2] : [ORG1];
  return {
    organisations: [ORG1, ORG2],
    persons: (Object.keys(PEOPLE) as PersonName[]).map((name) => ({
      userId: PEOPLE[name],
      name: FULL_NAMES[name],
      email: `${name}@leakproof.test`,
      contexts: organisationsOf(name).map((organisationId) => contextOf(name, organisationId)),
    })),
    teams: teams(),
    capabilities: Object.values(CAPABILITIES).map((one) => ({
      id: one.id,
      organisationId: ORG1,
      ownerUserId: one.owner,
      reach: one.reach,
      circle: one.circle,
    })),
    personalKeys: [
      { id: PERSONAL_KEY_ID, userId: PEOPLE.anna, organisationId: ORG1, scopes: keyScopes },
      { id: PERSONAL_READ_KEY_ID, userId: PEOPLE.anna, organisationId: ORG1, scopes: options.readScopes },
      { id: ORG_ADMIN_KEY_ID, userId: PEOPLE.olga, organisationId: ORG1, scopes: keyScopes },
      { id: PRODUCT_ADMIN_KEY_ID, userId: PEOPLE.hanna, organisationId: ORG1, scopes: keyScopes },
    ],
    companyKeys: [
      { id: COMPANY_KEY_ID, organisationId: ORG1, scopes: keyScopes },
      { id: COMPANY_READ_KEY_ID, organisationId: ORG1, scopes: options.readScopes },
      ...(options.workerScopes === undefined ? [] : [{ id: WORKER_KEY_ID, organisationId: ORG1, scopes: options.workerScopes }]),
    ],
  };
}

/** Everybody who asks. The order is the order of the calls. */
export function leakActors(options: ActorOptions): Actor[] {
  const { allScopes, readScopes, productKey } = options;
  const keyScopes = fullKeyScopes(options);
  const iat = Math.floor(Date.now() / 1000);
  const session = (name: PersonName, organisationId = ORG1, label = ""): Actor => ({
    name: `${name}${label}`,
    signIn: { kind: "session", userId: PEOPLE[name], organisationId },
    organisationId,
    userId: PEOPLE[name],
    machine: null,
    scopes: null,
  });
  const token = (
    name: string,
    machine: MachineKind,
    claims: Omit<TokenClaims, "cp" | "org" | "iat"> & { cp?: string },
    userId: string | null = null,
  ): Actor => ({
    name,
    signIn: { kind: "token", claims: { cp: "horaizon", org: ORG1, iat, ...claims } },
    organisationId: ORG1,
    userId,
    machine,
    scopes: claims.scp ?? null,
  });
  const classic = (name: string, machine: "service" | "old-agent", claims: Partial<TokenClaims>): Actor => ({
    ...token(name, machine, { typ: "beyondles-obo+jwt", ...claims }),
    scopes: options.fallback?.[claims.agt?.owner === undefined ? "withoutPerson" : "all"] ?? null,
  });
  const run = (name: string, capability: (typeof CAPABILITIES)[keyof typeof CAPABILITIES]) =>
    token(name, "run", {
      typ: "beyondles-obo-cap+jwt",
      cap: capability.id,
      owner: capability.owner,
      reach: capability.reach,
      scp: allScopes,
    });
  const via = (name: string, person: PersonName, ref: NonNullable<TokenClaims["via"]>) =>
    token(
      name,
      ref.kind === "agent" ? "via-agent" : "via-capability",
      { typ: "beyondles-obo-via+jwt", sub: PEOPLE[person], via: ref, scp: allScopes },
      PEOPLE[person],
    );
  const personalKey = (name: string, person: PersonName, keyId: string, scopes: readonly string[]): Actor => ({
    name,
    signIn: { kind: "personal-key", keyId, userId: PEOPLE[person], organisationId: ORG1, scopes },
    organisationId: ORG1,
    userId: PEOPLE[person],
    machine: "personal-key",
    scopes,
  });
  const companyKey = (
    name: string,
    keyId: string,
    scopes: readonly string[],
    machine: "company-key" | "worker-key" = "company-key",
  ): Actor => ({
    name,
    signIn: { kind: "company-key", keyId, organisationId: ORG1, scopes },
    organisationId: ORG1,
    userId: null,
    machine,
    scopes,
  });
  const agent = { kind: "agent" as const, id: AGENT_ID };
  const capability = (one: { id: string }) => ({ kind: "capability" as const, id: one.id });

  return [
    session("anna"),
    session("ben"),
    session("cem", ORG1, " in organisation 1"),
    session("cem", ORG2, " in organisation 2"),
    session("dora", ORG2),
    session("olga", ORG1, ", organisation admin"),
    session("nils", ORG1, ", without the product"),
    session("hanna", ORG1, ", product admin"),
    via("hanna, product admin, in a chat", "hanna", agent),
    personalKey("personal key of anna", "anna", PERSONAL_KEY_ID, keyScopes),
    personalKey("read-only personal key of anna", "anna", PERSONAL_READ_KEY_ID, readScopes),
    // The key of an admin acts as a member (owner, 29 December 2026).
    personalKey("personal key of olga, organisation admin", "olga", ORG_ADMIN_KEY_ID, keyScopes),
    personalKey("personal key of hanna, product admin", "hanna", PRODUCT_ADMIN_KEY_ID, keyScopes),
    companyKey("company key", COMPANY_KEY_ID, keyScopes),
    companyKey("read-only company key", COMPANY_READ_KEY_ID, readScopes),
    ...(options.workerScopes === undefined ? [] : [companyKey("worker key", WORKER_KEY_ID, options.workerScopes, "worker-key")]),
    via("ben through an agent", "ben", agent),
    via("anna through C1", "anna", capability(CAPABILITIES.c1)),
    via("anna through C4", "anna", capability(CAPABILITIES.c4)),
    via("ben through C4", "ben", capability(CAPABILITIES.c4)),
    run("run of C1, reach person", CAPABILITIES.c1),
    run("run of C2, reach organisation", CAPABILITIES.c2),
    run("run of C3, reach team", CAPABILITIES.c3),
    classic("service", "service", { cp: CALLING_PRODUCT }),
    token("thing", "thing", {
      typ: "beyondles-obo-thing+jwt",
      cp: productKey,
      thing: `${productKey}/${options.thingType}/leak-actor`,
      scp: allScopes,
    }),
    classic("old agent, private", "old-agent", {
      agt: { id: AGENT_ID, level: "private", owner: PEOPLE.anna },
    }),
    classic("old agent, team", "old-agent", {
      agt: { id: AGENT_ID, level: "collection", col: T2 },
    }),
    classic("old agent, organisation", "old-agent", {
      agt: { id: AGENT_ID, level: "organisation" },
    }),
    { name: "nobody", signIn: { kind: "none" }, organisationId: ORG1, userId: null, machine: null, scopes: null },
  ];
}

/** What the kit asks a rule for only when the registry names groups for machines (N26). */
export type GroupRule = AccessRule & {
  withLabGroups?(caller: Caller, options: { productKey: string; groupsWithoutPerson?: readonly string[] }): Caller;
};

/** Own groups that a company key and a run of a team or the company carry: `groupsWithoutPerson` of the registry. */
export type MachineGroups = { productKey: string; groupsWithoutPerson?: readonly string[] };

/**
 * Whether there are such groups. An older copy of the rule would leave them out in silence, and what a
 * right product shows a key would then be judged as a leak.
 */
export function givesGroups(rule: GroupRule, { groupsWithoutPerson }: MachineGroups): boolean {
  if (groupsWithoutPerson === undefined || groupsWithoutPerson.length === 0) return false;
  if (rule.withLabGroups === undefined) throw new Error("access-kit: this copy of the rule gives keys no groups.");
  return true;
}

/** A company key the way the product has to build it. */
export function companyKeyCaller(
  rule: GroupRule,
  key: { id: string; organisationId: string; scopes: readonly string[] },
  { productKey, groupsWithoutPerson }: MachineGroups,
): Caller {
  const caller = rule.keyPrincipals(key);
  if (!givesGroups(rule, { productKey, groupsWithoutPerson }) || rule.withLabGroups === undefined) return caller;
  return rule.withLabGroups(caller, { productKey, groupsWithoutPerson });
}

export interface CallerOptions {
  productKey: string;
  labPrincipals?: LabPrincipals;
  adminLikeGroups?: readonly string[];
  /** The names of the registry. Keys and runs of a team or the company carry them. */
  groupsWithoutPerson?: readonly string[];
  /** The same value the product gives `runPrincipals`. Until the last step of the access lists. */
  oldSightWithoutPerson?: boolean;
  /** The live second gate, asked per call: a consent that ended works at the next access. */
  coveredCapability(orgId: string, capabilityId: string, starter: readonly string[]): Promise<boolean>;
}

/**
 * The product stores the scopes of the cast, the expectation goes by those of the actor. If they differ,
 * a key holds a word nobody judges. A key the cast does not hold is one the product made itself.
 */
function assertSameScopes(cast: Cast, { name, signIn }: Actor): void {
  if (signIn.kind !== "personal-key" && signIn.kind !== "company-key") return;
  const keys = signIn.kind === "personal-key" ? cast.personalKeys : cast.companyKeys;
  const stored = keys.find((key) => key.id === signIn.keyId)?.scopes;
  if (stored === undefined) return;
  if (stored.every((word) => signIn.scopes.includes(word)) && signIn.scopes.every((word) => stored.includes(word))) return;
  throw new Error(`access-kit: the ${name} has other scopes in the cast than as an actor. Give leakCast and leakActors the same lists.`);
}

/**
 * Who this actor is for the rule, now. `null` = nobody the product lets in. Built the way a
 * product has to build it, by the functions of the injected rule.
 */
export async function callerOf(
  rule: GroupRule,
  cast: Cast,
  actor: Actor,
  options: CallerOptions,
): Promise<Caller | null> {
  const { productKey, labPrincipals, adminLikeGroups, groupsWithoutPerson } = options;
  const context = (userId: string, organisationId: string): AccessContext => {
    const found = cast.persons
      .find((person) => person.userId === userId)
      ?.contexts.find((one) => one.organisationId === organisationId);
    if (found === undefined) throw new Error(`access-kit: ${userId} is in no organisation ${organisationId}.`);
    return found;
  };
  const { signIn } = actor;
  assertSameScopes(cast, actor);
  switch (signIn.kind) {
    case "none":
      return null;
    case "session":
      return rule.principalsOf(context(signIn.userId, signIn.organisationId), {
        productKey,
        mode: "session",
        labPrincipals,
        adminLikeGroups,
      });
    case "personal-key":
      return rule.principalsOf(context(signIn.userId, signIn.organisationId), {
        productKey,
        mode: "key",
        labPrincipals,
        adminLikeGroups,
        keyId: signIn.keyId,
        scopes: signIn.scopes,
      });
    case "company-key":
      return companyKeyCaller(rule, { id: signIn.keyId, organisationId: signIn.organisationId, scopes: signIn.scopes }, options);
    case "token":
      return rule.runPrincipals(
        signIn.claims,
        {
          person: async (organisationId, userId) => context(userId, organisationId),
          organisationHasProduct: async () => true,
        },
        {
          productKey,
          labPrincipals,
          adminLikeGroups,
          coveredCapability: options.coveredCapability,
          oldSightWithoutPerson: options.oldSightWithoutPerson,
          ...(givesGroups(rule, options) ? { groupsWithoutPerson } : {}),
        },
      );
  }
}

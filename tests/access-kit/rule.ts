/**
 * What this kit needs from the access lists and from a product's manifest, as shapes.
 *
 * A product carries this folder beside its tests and `platform-client` beside its code, at paths
 * only the product knows. So the kit imports neither. The product hands in the rule it really
 * runs, `import * as rule from "<its copy>/core/access-list"`, and that is the only rule the kit
 * ever asks. There is no second copy of it here, and none may be written.
 *
 * The functions are written as methods on purpose: TypeScript compares methods in both
 * directions, so the real module fits although the shapes below name only what the kit reads.
 */
import type { AccessContext } from "./legacy-rule/types";

export type { AccessContext };

export type StoredLevel = "see" | "use" | "change";
export type Level = StoredLevel | "owner";
export type MinLevel = StoredLevel | "own";
export type CallerKind = "human" | "via" | "run" | "service" | "key" | "thing";
export type EntryOrigin = "person" | "migration" | "system";

export interface ThingRef {
  type: string;
  id: string;
  organisationId: string;
}

export interface AccessThing {
  organisationId: string;
  type: string;
  id: string;
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  parentId: string | null;
  accessVersion: number;
  accessKeys: readonly string[];
  deletedAt: Date | null;
  deletedBy: string | null;
  lockedAt: Date | null;
  purgeAfter: Date | null;
  /** 5.4: only for a type that declares `sources`. `null` = not loaded, and then the rule throws. */
  sources?: ReadonlyArray<{ thing: AccessThing; parent?: AccessThing | null } | null> | null;
  /** 24m.6: at rest. Only its owner and the managers of its place get in, whatever its list says. */
  held?: true;
}

export interface EntryInput {
  principal: string;
  level: StoredLevel;
}
export interface AccessEntry extends EntryInput {
  grantedBy: string | null;
  grantedAt: Date;
  origin: EntryOrigin;
}

/** Built by the functions of the rule only. */
export interface Caller {
  readonly organisationId: string;
  readonly principals: readonly string[];
  readonly callerKind: CallerKind;
  readonly personUserId: string | null;
  readonly scopes: readonly string[] | null;
  readonly humanPresent: boolean;
}

/** One connection inside an open transaction. Placeholders are $1, $2, … */
export interface SqlExecutor {
  query<R = Record<string, unknown>>(text: string, params: readonly unknown[]): Promise<R[]>;
}
export type RunInTransaction = <T>(work: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

export interface ColumnMap {
  id: string;
  organisationId: string | null;
  ownerUserId: string;
  managedBy: string;
  createdBy: string;
  inherits: string;
  accessVersion: string;
  firstSharedAt: string;
  privateHistory: string;
  deletedAt: string;
  deletedBy: string;
  lockedAt: string;
  purgeAfter: string;
  accessKeys: string;
  createdAt: string;
}
export interface RegisteredType {
  readonly name: string;
  readonly table: string;
  readonly columns: Readonly<ColumnMap>;
  readonly idType: "text" | "uuid";
  readonly usable: boolean;
  readonly parent?: { type: string; column: string; required: boolean };
  /** 5.4: set for a type that is made from other things. The kit only asks whether it is there. */
  readonly sources?: unknown;
  /** 24m.6: the product's own column that says a thing is at rest. Any text in it does. */
  readonly heldColumn?: string;
  /** 24b.3. The kit tells a type about a consent it wrote, like the package does. */
  readonly hooks?: { onConsentChanged?(tx: SqlExecutor, consent: SlotConsent): Promise<void> };
}
/** `AccessConsent` of the package. */
export interface SlotConsent {
  id: string;
  ref: ThingRef;
  usedBy: string;
  slotOrKind: string;
  scope: Record<string, unknown>;
  circle: readonly string[];
  requestedLevel: StoredLevel | null;
  requestedBy: string | null;
  givenBy: string | null;
  givenAt: Date | null;
  origin: EntryOrigin;
  endedAt: Date | null;
}
export interface AccessRegistry {
  readonly productKey: string;
  readonly core: boolean;
  readonly types: Readonly<Record<string, RegisteredType>>;
  /** Own groups that a company key and a run of a team or the company carry (N26). */
  readonly groupsWithoutPerson?: readonly string[];
}

/** The claims of a verified on-behalf token. */
export interface TokenClaims {
  typ: string;
  cp: string;
  org: string;
  sub?: string;
  agt?: { id: string; level: "private" | "collection" | "organisation"; owner?: string; col?: string };
  scp?: readonly string[];
  key?: string;
  via?: { kind: "agent" | "capability"; id: string };
  cap?: string;
  owner?: string;
  reach?: string;
  thing?: string;
  iat: number;
}

/** The groups a product computes itself. */
export type LabPrincipals = (
  context: AccessContext,
  callerKind: CallerKind,
) => readonly string[] | Promise<readonly string[]>;

export interface MigratedState {
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  entries: Array<EntryInput & { origin?: "migration" | "system" }>;
  blocked: string[];
  firstSharedAt: Date | null;
  privateHistory: "known" | "unknown";
  consents: Array<{ usedBy: string; slotOrKind: string; scope: Record<string, unknown>; circle: readonly string[] }>;
}

/** Where a thing lies in The Brain (24y.1). `none`: nothing of it belongs there. */
export type BrainOfList =
  | { kind: "company" }
  | { kind: "team"; teamId: string }
  | { kind: "owner"; userId: string }
  | { kind: "none" };

/** The part of `core/access-list` this kit asks. The module itself fits. */
export interface AccessRule {
  parsePrincipal(value: unknown): { principal: string; kind: string; organisationId: string | null } | null;
  placeOf(registry: AccessRegistry, orgId: string): string;
  circleOf(thing: { ownerUserId: string | null; managedBy: string | null; entries: readonly EntryInput[] }): string[];
  accessKeysOf(input: {
    ownerUserId: string | null;
    managedBy: string | null;
    entries: readonly AccessEntry[];
    /** 24m.6: at rest itself, or inside a container that is. */
    held?: boolean;
  }): string[];
  levelOf(thing: AccessThing, orgId: string, caller: Caller, parent?: AccessThing | null): Level | null;
  /** Needed only by a map with `brainToday`. */
  brainOfThing?(thing: AccessThing, parent?: AccessThing | null): BrainOfList;
  inTrashView(thing: AccessThing, orgId: string, caller: Caller, parent?: AccessThing | null): boolean;
  isPublic(
    thing: AccessThing,
    entries: readonly AccessEntry[],
    min: "see" | "use",
    parent?: AccessThing | null,
  ): boolean;
  thingFromRow(registry: AccessRegistry, type: string, row: Record<string, unknown>, orgId: string): AccessThing;
  principalsOf(
    context: AccessContext,
    options: {
      productKey: string;
      mode: "session" | "key" | "token";
      labPrincipals?: LabPrincipals;
      adminLikeGroups?: readonly string[];
      scopes?: readonly string[] | null;
      keyId?: string;
    },
  ): Promise<Caller>;
  runPrincipals(
    claims: TokenClaims,
    fetch: {
      person(orgId: string, userId: string, issuedAt: Date): Promise<AccessContext>;
      organisationHasProduct(orgId: string): Promise<boolean>;
    },
    options: {
      productKey: string;
      labPrincipals?: LabPrincipals;
      adminLikeGroups?: readonly string[];
      coveredCapability?(orgId: string, capabilityId: string, starter: readonly string[]): Promise<boolean>;
      oldSightWithoutPerson?: boolean;
    },
  ): Promise<Caller>;
  coveredCapability(
    tx: SqlExecutor,
    registry: AccessRegistry,
    orgId: string,
    capabilityId: string,
    starter: readonly string[],
  ): Promise<boolean>;
  keyPrincipals(key: { id: string; organisationId: string; scopes: readonly string[] }): Caller;
  servicePrincipals(productKey: string, orgId: string): Caller;
  writeAccess(
    tx: SqlExecutor,
    registry: AccessRegistry,
    input: {
      ref: ThingRef;
      caller: { system: true; organisationId: string; service: "migration" };
      now?: Date;
      op: "migrate";
      state: MigratedState;
    },
  ): Promise<{ ok: true; version: number } | { ok: false; status: number; code: string }>;
  accessIds(
    tx: SqlExecutor,
    registry: AccessRegistry,
    type: string,
    orgId: string,
    caller: Caller,
    min: MinLevel,
    options?: { cap?: number },
  ): Promise<string[] | null>;
  sqlAccess(
    orgId: string,
    caller: Caller,
    min: MinLevel,
    options: {
      alias: string;
      columns: ColumnMap;
      firstParam: number;
      parent?: { alias: string; columns: ColumnMap; required: boolean };
    },
  ): { text: string; params: unknown[]; nextParam: number };
}

/* ---------------------------------------------------------------------------- manifest */

export interface AccessAlso {
  type: string;
  level: StoredLevel;
  idParam: string;
}
/** What has to hold on top of the level. */
export interface AccessStep {
  needs: "owner-or-product-admin" | "product-admin" | "publish-right" | "lab-group";
  group?: string;
  present?: true;
}
/** Where `param` has the value `equals`, the higher `level` is needed. */
export interface AccessRaise {
  param: string;
  equals: string;
  level: StoredLevel;
}
export type AccessRequirement =
  | {
      kind: "thing";
      type: string;
      level: MinLevel;
      idParam: string;
      also?: readonly AccessAlso[];
      and?: AccessStep;
      raise?: readonly AccessRaise[];
    }
  | { kind: "company-thing"; type: string; level: MinLevel; and?: AccessStep }
  | { kind: "list"; type: string; level: StoredLevel; inside?: AccessAlso; and?: AccessStep }
  | { kind: "create"; type: string; inside?: AccessAlso; and?: AccessStep }
  | { kind: "role"; needs: "org-admin" | "product-admin" | "team-manager" | "lab-group" | "platform-operator"; group?: string }
  | { kind: "credential"; reason: string }
  | { kind: "person" }
  | { kind: "public"; type: string; level: "see" | "use" }
  | { kind: "service"; callers: readonly string[] }
  | { kind: "open"; reason: string };

/**
 * What a function names an id for: its thing, or the thing it creates or lists something IN.
 * `null` for everything else.
 */
export function askedAbout(access: AccessRequirement): { type: string; level: MinLevel; idParam: string } | null {
  if (access.kind === "thing") return access;
  return (access.kind === "create" || access.kind === "list") && access.inside !== undefined ? access.inside : null;
}

/** The step on top of the level, or `null`. */
export function stepOf(access: AccessRequirement): AccessStep | null {
  return "and" in access ? (access.and ?? null) : null;
}

const KINDS = ["thing", "company-thing", "list", "create", "role", "credential", "person", "public", "service", "open"];
const ROLES = ["org-admin", "product-admin", "team-manager", "lab-group", "platform-operator"];
const STEPS = ["owner-or-product-admin", "product-admin", "publish-right", "lab-group"];

/**
 * A word of the manifest this copy of the kit does not know, or `null`. `doors` can be newer than the
 * kit beside it: a word nobody here can judge must not look like a function that was tested.
 */
export function unknownWord(access: AccessRequirement): string | null {
  const said = JSON.stringify;
  if (!KINDS.includes(access.kind)) return `the kind ${said(access.kind)}`;
  if (access.kind === "role" && !ROLES.includes(access.needs)) return `the role ${said(access.needs)}`;
  const step = stepOf(access);
  return step !== null && !STEPS.includes(step.needs) ? `the step ${said(step.needs)}` : null;
}

/** `ScopeFallback` of the module `doors`: what a token without scopes may do in this product. */
export interface ScopeFallback {
  /** A person stands behind it. */
  all: readonly string[];
  /** Nobody does: an agent of a team or of the company, a service. */
  withoutPerson: readonly string[];
}

/** `FunctionEntry` of the module `doors`, as far as the kit reads it. */
export interface ManifestEntry {
  scopes: readonly string[];
  area?: string;
  access?: AccessRequirement;
  effects?: readonly string[];
  humanOnly?: boolean;
  trigger?: string;
  rest?: unknown;
}
export type Manifest = Readonly<Record<string, ManifestEntry>>;
/** What the world of a product is called with: the entry of the manifest and its id. */
export type LeakFunction = ManifestEntry & { id: string };

/* ----------------------------------------------------------------------------- guards */

/** The kit writes and deletes. It never runs against a database that could be anybody's. */
export async function assertTestDatabase(tx: SqlExecutor): Promise<string> {
  const rows = await tx.query<{ name: string }>("SELECT current_database()::text AS name", []);
  const name = rows[0]?.name ?? "";
  if (!name.includes("_h1")) {
    throw new Error(`access-kit: the database "${name}" has no "_h1" in its name. Nothing was written.`);
  }
  return name;
}

export function quoted(name: string): string {
  if (name === "" || name.includes("\u0000")) throw new Error("access-kit: this is no name of a column.");
  return `"${name.replace(/"/g, '""')}"`;
}

/** A thing as it stands in the database, with its parent. `null` when it is not there. */
export async function readThing(
  tx: SqlExecutor,
  rule: AccessRule,
  registry: AccessRegistry,
  ref: ThingRef,
): Promise<{ thing: AccessThing; parent: AccessThing | null } | null> {
  const declared = typeOf(registry, ref.type);
  const row = await rowOf(tx, declared, ref.id);
  if (row === null) return null;
  const thing = rule.thingFromRow(registry, ref.type, row, ref.organisationId);
  if (thing.parentId === null || declared.parent === undefined) return { thing, parent: null };
  const above = await rowOf(tx, typeOf(registry, declared.parent.type), thing.parentId);
  return {
    thing,
    parent: above === null ? null : rule.thingFromRow(registry, declared.parent.type, above, ref.organisationId),
  };
}

/** The columns the rule reads of a type, and no others: no title is ever read with them. */
export function columnsOf({ columns, parent, heldColumn }: RegisteredType): string[] {
  const names = new Set(Object.values(columns).filter((name): name is string => name !== null));
  if (parent !== undefined) names.add(parent.column);
  if (heldColumn !== undefined) names.add(heldColumn);
  return [...names];
}

export function typeOf(registry: AccessRegistry, type: string): RegisteredType {
  const declared = Object.prototype.hasOwnProperty.call(registry.types, type) ? registry.types[type] : undefined;
  if (declared === undefined) throw new Error(`access-kit: the registry knows no type "${type}".`);
  return declared;
}

async function rowOf(tx: SqlExecutor, declared: RegisteredType, id: string): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT * FROM ${quoted(declared.table)} WHERE ${quoted(declared.columns.id)}::text = $1`,
    [id],
  );
  return rows[0] ?? null;
}

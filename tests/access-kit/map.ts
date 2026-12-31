/**
 * The general mapping of today's containers and grants to access lists (SPEC-access-core 19.1),
 * as one pure function. A product declares its types, where they differ from the general rule,
 * and the exceptions of its own paragraph of the appendix in its `migration-map.ts`.
 */
import { normaliseVisibility } from "./legacy-rule/rules";
import type { LegacyJudge } from "./compare";
import type { AccessRegistry, AccessRule, BrainOfList, EntryInput, MigratedState, SqlExecutor, StoredLevel } from "./rule";

/* ---------------------------------------------------------------- export of the platform */

/** `GET /api/access/orgs/:org/export-for-migration` (16.6). */
export interface PlatformExport {
  schemaVersion: 1;
  generatedAt: string;
  organisationId: string;
  product: string;
  settings: {
    membersMayShareOrg: boolean;
    membersMayCreateCollections: boolean;
    governed: boolean;
    accessMode: string;
    personalAllowed: boolean;
  };
  grants: Array<{ type: string; id: string; userId: string; level: "view" | "edit" | "use" }>;
  teams: Array<{ id: string; archived: boolean; members: Array<{ userId: string; role: "manager" | "member" }> }>;
  members: Array<{ userId: string; active: boolean; orgRole: string; productRole: "product_admin" | "user" | null }>;
  shares: Array<{ type: string; id: string; action: string; at: string }>;
}

/* -------------------------------------------------------------------------- what is today */

/** One row of today, as the product reads it. Raw values: nothing trimmed, nothing lower-cased. */
export interface TodayThing {
  id: string;
  ownerUserId: string | null;
  /** Leave both out for a contained thing that has no container of its own today. */
  visibility?: string | null;
  collectionId?: string | null;
  parentId?: string | null;
  /** Another product that made it for a person, by product key. */
  createdByProduct?: string | null;
  /** Capabilities that demonstrably wrote to it, with their circle of today. */
  capabilities?: ReadonlyArray<{ id: string; circle: readonly string[] }>;
  /**
   * The product did not store which capability, product or key made or wrote it. It gets no entry for one and
   * stays with its owner (24x.7); the report counts it as `author_unknown`.
   */
  authorUnknown?: true;
  /** Company keys that made it. */
  companyKeys?: readonly string[];
  /** Public today: a page people can work with is `use`, a page to read is `see`. */
  public?: "see" | "use" | null;
  /**
   * Fixed slots that use THIS thing. `circle` is the circle of the using thing today; leave it out
   * for a thing of the same product, then the kit takes the circle it has just computed.
   */
  slots?: ReadonlyArray<{ usedBy: string; slot: string; scope?: Record<string, unknown>; circle?: readonly string[] }>;
  /** Entries the product maintains itself, as the participants of a meeting. */
  system?: readonly EntryInput[];
  /** Anything unusual the product wants to see in the report, as fixed words. */
  reports?: readonly string[];
}

export interface TypeMap {
  /** Every thing of this type in the organisation, trash included. */
  read(tx: SqlExecutor, organisationId: string): Promise<TodayThing[]>;
  /** What `view` becomes. `use` on an agent, else `see`. */
  viewBecomes?: "see" | "use";
  /** The level of a team. Default `change`. */
  team?: StoredLevel;
  /** The level of the whole company. Default `change`. */
  company?: StoredLevel;
  /** Entries beside `org:`, as the admins of a connection. */
  companyAlso?: (organisationId: string) => EntryInput[];
  /** Entries on everything that is not private, as the admins on a skill. */
  sharedAlso?: (organisationId: string) => EntryInput[];
  /**
   * Who manages a company-wide thing without an owner, and a private one that was shared by name.
   * Default: the place of the product (section 4).
   */
  place?: (organisationId: string) => string;
  /**
   * The exceptions of this product's appendix. It gets the general result and gives another one, or
   * `null` for "leave it, nobody sees it" (the clearing list).
   */
  exception?: (thing: TodayThing, general: Mapped, facts: MapFacts) => MigratedState | null | undefined;
  /** What a person sees today, when that is not the container rule on the thing's own columns. */
  legacy?: LegacyJudge;
  /**
   * Where the old code wrote this thing in The Brain, read from the old columns; `{ kind: "none" }` = it
   * wrote nothing. `parent` as in `mapThing`. Ids exactly as the old code sent them: another spelling is
   * another place. The kit names every thing the rule now sends elsewhere (24y.6).
   */
  brainToday?(thing: TodayThing, parent?: TodayThing | null): BrainOfList;
}
export type MigrationMap = Readonly<Record<string, TypeMap>>;

export interface MapFacts {
  organisationId: string;
  registry: AccessRegistry;
  rule: AccessRule;
  exported: PlatformExport;
  now: Date;
}

/** Fixed words of the report. */
export type MapReport =
  | "clearing"
  | "team_unknown"
  | "grant_without_active_member"
  | "author_unknown"
  | "owner_no_active_member"
  | "owner_no_person"
  | "owner_upper_case"
  | "id_not_taken"
  | "parent_missing";

export interface Mapped {
  /** `null` = the row stays as it is and nobody sees it. */
  state: MigratedState | null;
  /** The rows of the table in 19.1 that applied, for the counts. */
  cases: string[];
  reports: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A person's id in the spelling of the lists, or `null` for `""`, `system`, a key id. */
export function personOf(value: string | null | undefined): string | null {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return UUID.test(lower) ? lower : null;
}

/**
 * Does the platform take this id of a thing? The form of `isEventThing` of the shared package, which refuses
 * every change and the erasure of a thing with another id (24z.17 d). So an organisation with one in its
 * report (`id_not_taken`) does not move before the product has given it a new id.
 */
export const isTakenId = (id: unknown): boolean => typeof id === "string" && /^[a-z0-9_-]{1,128}$/.test(id);

type MigratedEntry = MigratedState["entries"][number];
const RANK: Readonly<Record<string, number>> = { see: 1, use: 2, change: 3 };

/**
 * Everybody stands on a list once, with the higher of the levels he had. A level nobody knows stays, so that
 * the write refuses it. Unless every entry came from the product, a person can take the one that is left off.
 */
function addOnce(entries: Map<string, MigratedEntry>, entry: MigratedEntry): void {
  const has = entries.get(entry.principal);
  if (has === undefined) return void entries.set(entry.principal, entry);
  const [old, more] = [RANK[has.level], RANK[entry.level]];
  const level = old === undefined || (more !== undefined && more <= old) ? has.level : entry.level;
  const origin = has.origin === "system" && entry.origin === "system" ? { origin: has.origin } : {};
  entries.set(entry.principal, { principal: entry.principal, level, ...origin });
}

const isOwner = (principal: string, owner: string | null): boolean =>
  owner !== null && principal.toLowerCase() === `user:${owner.toLowerCase()}`;

interface Container {
  owner: string | null;
  visibility: "PRIVATE" | "COLLECTION" | "ORGANISATION";
  team: string | null;
}
function containerOf(thing: TodayThing): Container {
  const visibility = normaliseVisibility(thing.visibility) ?? "PRIVATE";
  return {
    owner: personOf(thing.ownerUserId),
    visibility,
    team: visibility === "COLLECTION" ? (thing.collectionId ?? "").toLowerCase() || null : null,
  };
}

/** What the export says, prepared once for many things. */
export interface MapIndex {
  active: ReadonlySet<string>;
  teams: ReadonlySet<string>;
  grants: ReadonlyMap<string, ReadonlyArray<{ userId: string; level: "view" | "edit" | "use" }>>;
  shared: ReadonlySet<string>;
}
export function indexOf(exported: PlatformExport): MapIndex {
  const grants = new Map<string, Array<{ userId: string; level: "view" | "edit" | "use" }>>();
  for (const { type, id, userId, level } of exported.grants) {
    const key = `${type}/${id}`;
    grants.set(key, [...(grants.get(key) ?? []), { userId: userId.toLowerCase(), level }]);
  }
  return {
    active: new Set(exported.members.filter((one) => one.active).map((one) => one.userId.toLowerCase())),
    teams: new Set(exported.teams.map((one) => one.id.toLowerCase())),
    grants,
    shared: new Set(exported.shares.map((one) => `${one.type}/${one.id}`)),
  };
}

/**
 * One thing by the general table. `parent` is the thing it lies in, as it is today; `undefined`
 * for a thing that lies nowhere, `null` when the parent row is gone.
 */
export function mapThing(
  type: string,
  thing: TodayThing,
  parent: TodayThing | null | undefined,
  declared: TypeMap,
  facts: MapFacts,
  index: MapIndex,
): Mapped {
  const { organisationId: org, registry, rule } = facts;
  const cases: string[] = [];
  const reports: string[] = [...(thing.reports ?? [])];
  const entries = new Map<string, MigratedEntry>();
  const consents: MigratedState["consents"] = [];
  const own = containerOf(thing);
  const add = (principal: string, level: StoredLevel, origin?: "system"): void => {
    // The owner has everything without a line. As one he would read as somebody it is shared with.
    if (isOwner(principal, own.owner)) return;
    addOnce(entries, origin === undefined ? { principal, level } : { principal, level, origin });
  };

  if (!isTakenId(thing.id)) reports.push("id_not_taken");
  if (thing.authorUnknown === true) reports.push("author_unknown");
  if (own.owner === null && thing.ownerUserId !== null) reports.push("owner_no_person");
  if (own.owner !== null && own.owner !== thing.ownerUserId) reports.push("owner_upper_case");
  if (own.owner !== null && !index.active.has(own.owner)) reports.push("owner_no_active_member");

  /* ---- who was let in by name */
  const levelOfGrant = (level: "view" | "edit" | "use"): StoredLevel =>
    level === "edit" ? "change" : level === "use" ? "use" : (declared.viewBecomes ?? "see");
  const named = index.grants.get(`${type}/${thing.id}`) ?? [];
  for (const grant of named) {
    if (!index.active.has(grant.userId)) {
      reports.push("grant_without_active_member");
      continue;
    }
    if (grant.userId === own.owner) continue;
    cases.push(`grant ${grant.level}`);
    add(`user:${grant.userId}`, levelOfGrant(grant.level));
  }

  /* ---- machines, and what the product keeps itself */
  if (thing.createdByProduct) {
    cases.push("made by another product");
    add(`svc:${thing.createdByProduct}:${org}`, "change");
  }
  for (const capability of thing.capabilities ?? []) {
    cases.push("written by a capability");
    const usedBy = `cap:${capability.id.toLowerCase()}`;
    add(usedBy, "change");
    consents.push({ usedBy, slotOrKind: "entry", scope: {}, circle: capability.circle });
  }
  for (const key of thing.companyKeys ?? []) {
    cases.push("made by a company key");
    add(`key:${key.toLowerCase()}`, "change");
  }
  if (thing.public) {
    cases.push("public");
    add("public", thing.public);
  }
  for (const entry of thing.system ?? []) add(entry.principal, entry.level, "system");
  for (const slot of thing.slots ?? []) {
    cases.push("fixed slot");
    consents.push({ usedBy: slot.usedBy, slotOrKind: slot.slot, scope: slot.scope ?? {}, circle: slot.circle ?? [] });
  }

  const finish = (owner: { ownerUserId: string | null; managedBy: string | null }, inherits: boolean): Mapped => {
    const people = [...entries.keys()].some((principal) => !/^(cap|svc|key|runs|thing):/.test(principal));
    const known = people || index.shared.has(`${type}/${thing.id}`);
    const state: MigratedState = {
      ...owner,
      inherits,
      entries: [...entries.values()],
      blocked: [],
      consents,
      firstSharedAt: known ? facts.now : null,
      privateHistory: known ? "known" : "unknown",
    };
    const general: Mapped = { state, cases, reports };
    return except(general);
  };
  const except = (general: Mapped): Mapped => {
    const other = declared.exception?.(thing, general, facts);
    if (other === undefined) return general;
    const once = new Map<string, MigratedEntry>();
    for (const entry of other?.entries ?? []) {
      if (!isOwner(entry.principal, other?.ownerUserId ?? null)) addOnce(once, entry);
    }
    const state = other === null ? null : { ...other, entries: [...once.values()] };
    return { ...general, state, cases: [...general.cases, "exception of the product"] };
  };

  /* ---- a contained thing with the container of its parent has no list of its own */
  if (parent === null) reports.push("parent_missing");
  if (parent !== undefined && parent !== null) {
    const without = thing.visibility === undefined && thing.collectionId === undefined;
    const above = containerOf(parent);
    const same = own.owner === above.owner && own.visibility === above.visibility && own.team === above.team;
    // Who was let in on the parent only would come in here as well, so then it does not inherit.
    const parentType = registry.types[type]?.parent?.type ?? "";
    const others = (index.grants.get(`${parentType}/${parent.id}`) ?? []).filter(
      (grant) => index.active.has(grant.userId) && grant.userId !== own.owner,
    );
    const covered = others.every((grant) =>
      named.some((mine) => mine.userId === grant.userId && (mine.level === grant.level || mine.level === "edit")),
    );
    if (without || (same && own.owner !== null && covered)) {
      cases.unshift("contained, inherits");
      if (!without) {
        // Named on both: the parent gives it already.
        for (const grant of others) {
          const principal = `user:${grant.userId}`;
          if (entries.get(principal)?.level === levelOfGrant(grant.level)) entries.delete(principal);
        }
      }
      return finish({ ownerUserId: own.owner, managedBy: null }, true);
    }
    cases.unshift("contained, own access");
  }

  /* ---- the container */
  const place = (): string => declared.place?.(org) ?? rule.placeOf(registry, org);
  let managedBy: string | null = null;
  if (own.visibility === "ORGANISATION") {
    cases.unshift("company-wide");
    add(`org:${org}`, declared.company ?? "change");
    for (const entry of declared.companyAlso?.(org) ?? []) add(entry.principal, entry.level);
    managedBy = place();
  } else if (own.visibility === "COLLECTION") {
    cases.unshift("team");
    if (own.team !== null && index.teams.has(own.team)) {
      add(`team:${own.team}`, declared.team ?? "change");
      managedBy = `group:team-managers:${own.team}`;
    } else {
      reports.push("team_unknown");
    }
  } else {
    cases.unshift("private");
  }
  // Nobody owns it and no team or company has it: it lives on only for the people let in by name.
  const byNameOnly = own.owner === null && managedBy === null;
  if (own.visibility !== "PRIVATE" && !byNameOnly) {
    for (const entry of declared.sharedAlso?.(org) ?? []) add(entry.principal, entry.level);
  }

  if (own.owner !== null) return finish({ ownerUserId: own.owner, managedBy: null }, false);
  if (byNameOnly && named.some((grant) => index.active.has(grant.userId))) {
    // Nobody may lose by the migration what he can do today, so a role looks after it.
    cases.push("shared by name, managed by a place");
    return finish({ ownerUserId: null, managedBy: place() }, false);
  }
  if (managedBy === null) {
    reports.push("clearing");
    return except({ state: null, cases: [...cases, "clearing list"], reports });
  }
  cases.push("managed by a place");
  return finish({ ownerUserId: null, managedBy }, false);
}

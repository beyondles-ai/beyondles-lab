/**
 * Access lists: every shared type, constant and error class (Dev #453).
 *
 * The contract is `SPEC-access-core.md`; the numbers in the comments are its sections. Types
 * the contract spells out are taken over literally. Members it needs but does not spell out are
 * marked "addition" and listed in API.md, section 18.
 *
 * Rules for this file: no logic beyond the three error classes, no environment, no database, no
 * framework. It imports types from `core/types.ts` only.
 *
 * Nothing here belongs to the old container rule (`rules.ts`, `share.ts`). The two live side by
 * side until the last step of the card.
 */
import type { AccessContext } from "../types";

/* ------------------------------------------------------------------------------- errors */

/** Why the calling CODE is wrong. Never the answer to a person; a product maps it to 500. */
export type AccessUsageCode =
  /** `principalsOf` without a mode, or with an unknown one (8.1). */
  | "MODE_MISSING"
  /** A machine context offered as a session (8.1). */
  | "MODE_MISMATCH"
  /** A context that stands for no person (8.1). */
  | "SOURCE_NOT_A_PERSON"
  /** A principal that cannot be built or stored (2.1, 10.6). */
  | "PRINCIPAL_INVALID"
  /** The product key is malformed or reserved (2.1). */
  | "PRODUCT_KEY_INVALID"
  /** Claims of a combination no verifier lets through (17.1). */
  | "CLAIMS_INVALID"
  /** A contained thing judged without its parent (5.2). */
  | "PARENT_NOT_LOADED"
  /** A thing made from others judged without them (5.4). */
  | "SOURCES_NOT_LOADED"
  /** The used thing is in several slots with different limits, and nobody said which slot is meant (12.4). */
  | "SLOT_NOT_NAMED"
  /** A minimum level that does not exist (9.1, 9.2). */
  | "LEVEL_INVALID"
  /** The registry is wrong (10.1). */
  | "REGISTRY_INVALID"
  | "TYPE_UNKNOWN"
  /** A `select` left out a registered column (10.1). */
  | "COLUMN_MISSING"
  /** A registered column holds a value of the wrong type. */
  | "COLUMN_INVALID"
  /** Wrong options for a filter or a search helper (9.3, 9.4, 9.6). */
  | "FILTER_INVALID"
  /** No row of the creation table fits the caller (10.4). */
  | "NO_CREATE_RULE"
  /** A run with reach `org` without the platform's answer about its circle (10.4). */
  | "CIRCLE_MISSING"
  /** A `cap:` or `thing:` entry without a consent and without a circle to give one for (12.3). */
  | "CONSENT_MISSING"
  /** An operation of `writeAccess` that this caller kind can never ask for (10.5). */
  | "OPERATION_NOT_ALLOWED"
  /** A call that cannot be passed on in the name of a person (`originOf`). */
  | "NO_ORIGIN"
  /** `writeAccess` with `op: "purge"` for a type with `outsideErase`, or one that contains such a type: `eraseThing`. */
  | "OUTSIDE_STEP_MISSING"
  /** The executor is a pool: each statement ran in a transaction of its own (10.5). */
  | "NOT_IN_TRANSACTION";

/** A mistake of the calling code. It must be loud, because the quiet reading would open or hide things. */
export class AccessUsageError extends Error {
  readonly code: AccessUsageCode;

  constructor(code: AccessUsageCode, message?: string) {
    super(message ?? code);
    this.name = "AccessUsageError";
    this.code = code;
  }
}

/**
 * "We could not ask" (3.4). Never read as "no principals": an outage must not look like an
 * empty list. `reason` is for the log of the product, never for an answer.
 */
export class AccessUnavailableError extends Error {
  readonly code = "ACCESS_UNAVAILABLE" as const;
  readonly status = 503 as const;
  readonly reason: unknown;
  /** Who else can use a thing: the keys of the products that did not answer. Never an id. */
  readonly products?: readonly string[];

  constructor(message = "Access could not be checked right now.", reason?: unknown, products?: readonly string[]) {
    super(message);
    this.name = "AccessUnavailableError";
    this.reason = reason;
    if (products !== undefined) this.products = products;
  }
}

/** The three refusals of a token are today's codes (8.2); the last two are the package's own (3.3, 10.5). */
export type AccessRefusedCode =
  | "PERSON_GONE"
  | "KEY_REVOKED"
  | "KEY_OWNER_NO_ACCESS"
  | "HUMAN_ONLY"
  | "FORBIDDEN";

/** A clear "no" to this caller. */
export class AccessRefusedError extends Error {
  readonly code: AccessRefusedCode;
  readonly status = 403 as const;

  constructor(code: AccessRefusedCode, message?: string) {
    super(message ?? code);
    this.name = "AccessRefusedError";
    this.code = code;
  }
}

/* --------------------------------------------------------------------------------- log */

/**
 * One line for the log of the product. `code` is fixed vocabulary (`UNKNOWN_PRINCIPAL`,
 * `CAP_NOT_COVERED`, `ACCESS_KEYS_DRIFT`). `detail` holds ids, never a title or a name.
 */
export interface LogEntry {
  level: "warn" | "error";
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}
export type Log = (entry: LogEntry) => void;

/* -------------------------------------------------------------------------- principals */

export type PrincipalKind =
  | "user"
  | "org"
  | "team"
  | "platform_group"
  | "lab_group"
  | "cap"
  | "runs"
  | "svc"
  | "key"
  | "thing"
  | "public";

/** A principal taken apart (2.1). Only `parsePrincipal` makes one. */
export interface ParsedPrincipal {
  readonly principal: string;
  readonly kind: PrincipalKind;
  /** The organisation the principal names, or `null` for a form without one. */
  readonly organisationId: string | null;
  /** `product-admins`, lab groups, `svc`, `thing`: the product. */
  readonly productKey: string | null;
  /** Groups: `team-managers`, `org-admins`, `product-admins` or the name of the lab group. */
  readonly group: string | null;
  /** `thing`: the type. */
  readonly type: string | null;
  /** The id of the person, team, capability, key or thing, or the last part of a lab group. */
  readonly id: string | null;
}

export type CallerKind = "human" | "via" | "run" | "service" | "key" | "thing";

/** Who asks, for one request (3.1). Built by the functions of `principals.ts` only. */
export interface Caller {
  /** The organisation of this request. */
  readonly organisationId: string;
  /** Sorted, unique, may be empty. */
  readonly principals: readonly string[];
  readonly callerKind: CallerKind;
  /** The person behind the call: human and via always; run only with reach `person:`. */
  readonly personUserId: string | null;
  /** Run, and via with kind capability. */
  readonly capabilityId: string | null;
  readonly viaRef: { kind: "agent" | "capability"; id: string } | null;
  /** Company key, and personal key (audit only). */
  readonly keyId: string | null;
  /** `null` = not narrowed (session, plain service call). */
  readonly scopes: readonly string[] | null;
  /** True only for a signed-in session (8.1). A personal key is human, but not present. */
  readonly humanPresent: boolean;
  /** Run only: the reach of the token, or `agt:<level>` for an old token. */
  readonly reach: string | null;
  /** Run only: `owner` of the cap token, or `agt.owner` of an old one. */
  readonly capabilityOwnerUserId: string | null;
  /**
   * Human, via, person reach: the context services may read roles from. Already reduced for a chat, a
   * run and a personal key (8.2). Else `null`.
   */
  readonly context: AccessContext | null;
  /**
   * Addition: only on the caller of the emergency route (10.5). The rule and every filter treat
   * such a caller as nobody, although it carries the group of the organisation admins.
   */
  readonly emergency?: true;
  /**
   * Addition: the other product that asked for this person, from `cp` of the verified token and from
   * nowhere else. It is no principal and gives no right. Read only by `ownershipForCreate`, for a
   * type with `noteCallingProduct`.
   */
  readonly callingProduct?: string;
  /**
   * Addition: only on a person who lost the admin roles on the way in: a key, a program, the plain token
   * of Beyondles HorAIzon. It gives no right. Read only by `originOf`.
   */
  readonly actsAsMember?: true;
}

/**
 * `session` = the Suite's session cookie; `key` = a personal key, or a program the person signed in to
 * his account: the person as a member; `token` = a verified token (8.1).
 */
export type PrincipalsMode = "session" | "key" | "token";

/** The groups a product computes itself. Gets the context after reduction (8.2). */
export type LabPrincipals = (
  context: AccessContext,
  callerKind: CallerKind,
) => readonly string[] | Promise<readonly string[]>;

export interface PrincipalsOptions {
  productKey: string;
  /** Mandatory, without a default: a forgotten mode must not make a session out of a machine. */
  mode: PrincipalsMode;
  labPrincipals?: LabPrincipals;
  /** Own groups an admin role stands behind. A chat, a run and a key do not carry them (8.2). */
  adminLikeGroups?: readonly string[];
  scopes?: readonly string[] | null;
  keyId?: string;
  /** Addition: where dropped principals are reported. Default: `console.warn`. */
  log?: Log;
}

/** Throws on doubt: `AccessRefusedError` for a clear no, anything else means "could not ask". */
export type FetchPersonContext = (
  orgId: string,
  userId: string,
  issuedAt: Date,
) => Promise<AccessContext>;

export interface PersonAndProduct {
  /** 60 s cache, floor check, membership check, after the product's ungoverned policy. */
  person: FetchPersonContext;
  /** 60 s cache. */
  organisationHasProduct(orgId: string): Promise<boolean>;
}

export interface RunPrincipalsOptions {
  productKey: string;
  labPrincipals?: LabPrincipals;
  adminLikeGroups?: readonly string[];
  /**
   * Addition: the same names as in `AccessRegistryInput.groupsWithoutPerson`. A company key and a run
   * of a team or of the company carry these groups. Entries of the group count for them; what the group
   * manages gives them nothing. Default: none.
   */
  groupsWithoutPerson?: readonly string[];
  /** Addition: see {@link PrincipalsOptions.log}. */
  log?: Log;
  /**
   * Addition: the second gate for a run a human started (12.4). `runPrincipals` has no database;
   * the product binds `consents.coveredCapability` to its connection here. Without it `cap:<id>`
   * is NOT carried. `starter` = the person's principals before the admin groups are dropped.
   */
  coveredCapability?(
    orgId: string,
    capabilityId: string,
    starter: readonly string[],
  ): Promise<boolean>;
  /**
   * Temporary (24m.8), until the last step of the access lists. `true` = a classic token without a
   * person and without an agent keeps the sight it had before: that of an old agent of the
   * organisation (`org:`, `runs:`, reach `agt:organisation`), and not `svc:<calling product>`.
   * Only for a product whose callers ask that way today. Taking the option out ends it.
   */
  oldSightWithoutPerson?: boolean;
}

export type OnBehalfTokenType =
  | "beyondles-obo+jwt"
  | "beyondles-obo-key+jwt"
  | "beyondles-obo-via+jwt"
  | "beyondles-obo-cap+jwt"
  | "beyondles-obo-thing+jwt"
  | "beyondles-obo-orgkey+jwt";

/**
 * The claims of a VERIFIED on-behalf token, any type (17.1). Structural on purpose: the module
 * `doors` verifies, this module only reads, and neither imports the other. The two old types
 * may come without `typ`: `verifyOnBehalfToken` leaves it out, `verifyOnBehalfTokenAny` sets it.
 */
export interface OnBehalfClaimsAny {
  typ?: string;
  /** The calling product. */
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
  /** Seconds since 1970. */
  iat: number;
  /** The id of the token. Every verified one carries it. Nothing here reads it; a product may, for its protocol. */
  jti?: string;
}

/* ------------------------------------------------------------------------------- reach */

/** What a run without a human may see besides the entries that name the capability (4). */
export type Reach = `person:${string}` | `team:${string}` | "org";

/** What the platform says about the one team that could become the reach. */
export interface ReachTeam {
  exists: boolean;
  archived: boolean;
  /** The capability's owner is an ACTIVE member of the team. Not read when there is no owner. */
  ownerIsMember: boolean;
}

export interface ReachInput {
  ownerUserId: string | null;
  managedBy: string | null;
  /** The capability's own entries. */
  entries: ReadonlyArray<{ readonly principal: string }>;
}

/* ------------------------------------------------------------------------------ levels */

export type StoredLevel = "see" | "use" | "change";
export type Level = StoredLevel | "owner";
export type MinLevel = StoredLevel | "own";

/** One thing as the rule reads it (9). Only `thingFromRow` makes one from a row. */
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
  /**
   * What the thing is made from (5.4, 24h.3), for a type that declares `sources`. The package fills
   * it when it loads the thing. `null` in the list = that source does not exist any more. `null`
   * alone = nobody loaded them, and then the rule throws. Missing = not made from others.
   */
  sources?: ReadonlyArray<JudgedThing | null> | null;
  /**
   * The thing is at rest (24m.6): only its owner and the managers of its place count, on everything
   * it contains as well. Missing = it is not, or its type declares no `heldColumn`.
   */
  held?: true;
}

/** A loaded thing with its parent, as the rule wants the two. */
export interface JudgedThing {
  thing: AccessThing;
  parent?: AccessThing | null;
}

export type EntryOrigin = "person" | "migration" | "system";

export interface AccessEntry {
  principal: string;
  level: StoredLevel;
  grantedBy: string | null;
  grantedAt: Date;
  origin: EntryOrigin;
}
export interface EntryInput {
  principal: string;
  level: StoredLevel;
}
export interface ThingRef {
  type: string;
  id: string;
  organisationId: string;
}
/** Across products and in the browser. */
export interface Ref {
  product: string;
  type: string;
  id: string;
}

/* ---------------------------------------------------------------------------- database */

/** One connection INSIDE an open transaction. Placeholders are $1, $2, … (7.4) */
export interface SqlExecutor {
  query<R = Record<string, unknown>>(text: string, params: readonly unknown[]): Promise<R[]>;
}
export type RunInTransaction = <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

/* ---------------------------------------------------------------------------- registry */

/** Real column or Prisma field name per field of 6.3 (10.7). */
export interface ColumnMap {
  id: string;
  /** `null`: fixed by the schema; the filters omit it, the executor must be bound to that schema. */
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
  /** For lists and the date index. */
  createdAt: string;
}

/**
 * A hook runs in the transaction of the write, and that transaction can still be taken back: by an
 * error, or by a product that only asks. So a hook touches this database and nothing else. A file, an
 * entry in The Brain or a call to another system belongs into `outsideErase.run`, or into a queue row
 * the hook writes in the same transaction.
 */
export interface ThingHooks {
  /**
   * Trash or lock: stop schedules, close the public door. Called for the thing itself, not for what
   * it contains. Called a second time when the owner confirms what somebody else put there, with the
   * owner as `by`: the hook has to stand that.
   *
   * `by` (24z.23 d): who put it there, the same as `by` of `beforeChange`. `null` = no person: an
   * offboarding or the deletion of a person. A run or a company key is a caller, and nobody clicked:
   * only `human` and `via` are a person who decided. The package always says it. A product that calls
   * a hook by itself may leave it out, and that counts as `null`.
   */
  onHidden?(tx: SqlExecutor, ref: ThingRef, by?: ChangeContext["by"]): Promise<void>;
  /**
   * Restore or unlock: nothing is restarted silently. A list it returns names what stays stopped
   * and becomes `stopped` of the answer (14).
   */
  onShown?(tx: SqlExecutor, ref: ThingRef): Promise<readonly string[] | void>;
  /** The list got narrower: queue the rewrite in The Brain. */
  onNarrowed?(tx: SqlExecutor, ref: ThingRef): Promise<void>;
  /**
   * Delete the row and its parts. Without it the package deletes the row alone. `by` as in `onHidden`;
   * what goes with its container gets the person who purged the container. `null` = the nightly purge,
   * also of what a person put into the trash, the reason `expired`, or the deletion of a person.
   */
  onPurge?(tx: SqlExecutor, ref: ThingRef, by?: ChangeContext["by"]): Promise<void>;
  /** 24b.3: wider or narrower list, new owner, public set or removed. Same transaction. */
  onAccessChanged?(tx: SqlExecutor, ref: ThingRef, change: AccessChange): Promise<void>;
  /** 24b.3: a consent on THIS thing was asked for, given, widened or ended. */
  onConsentChanged?(tx: SqlExecutor, consent: AccessConsent): Promise<void>;
  /**
   * Addition: stores the slot choices of a patch (10.2, 13.8). Only agents and capabilities have
   * one; a patch with `slotChoices` on a type without it is refused.
   */
  onSlotChoices?(
    tx: SqlExecutor,
    ref: ThingRef,
    choices: Readonly<Record<string, SlotChoice>>,
  ): Promise<void>;
}

/** What a write did to the list (24b.3). `wider` and `narrower` can both be true. */
export interface AccessChange {
  wider: boolean;
  narrower: boolean;
  ownerChanged: boolean;
  publicChanged: boolean;
}

/** One thing another thing works with (24b.2). */
export interface UsedThing {
  product: string;
  type: string;
  id: string;
  /** The slot it sits in, as in `access_consents.slot_or_kind`. */
  slot: string;
  scope?: Record<string, unknown>;
  /** Its owner and entries, as far as the product knows them. The package reads its own product's itself. */
  ownerUserId?: string | null;
  managedBy?: string | null;
  entries?: readonly EntryInput[];
}

export interface ThingParent {
  type: string;
  column: string;
  relation: string;
  required: boolean;
}

/** What `beforeChange` is asked about (24m.7). */
export interface ProposedChange {
  /**
   * `patch` is also the entry of a capability its owner puts on the thing through `consents/register`,
   * and an entry that waited for a yes, at the moment it comes in. `decide-request`: a yes to a
   * request of 13.6, or to the question whether a capability may stand on the thing (12.3). A no
   * changes no list and is not asked about. `trash`: only for a type with `askBeforeTrash`.
   */
  operation: "patch" | "move" | "decide-request" | "purge" | "trash";
  /**
   * Does the audience get wider: a new principal, a higher level, public on, a new owner, or a new
   * parent that brings people along? Also `true` for an entry that waits for a yes first, and for a
   * thing at rest whose list gets wider for the time after: its release does not ask again.
   */
  wider: boolean;
}

/** Who asks, and what the change takes away: the fourth argument of `beforeChange` (24x.15). */
export interface ChangeContext {
  /** Somebody loses something. For a thing at rest: judged for the list after its release, as `wider` is. */
  narrower: boolean;
  /** The verified caller. `null` = a job, or a waiting entry that comes in. */
  by: Pick<Caller, "callerKind" | "personUserId" | "humanPresent" | "principals"> | null;
}

/**
 * A no of `beforeChange`. `details` is data of the product for the person who tried the change, for
 * example until when a thing has to be kept, so never anything that person may not know. At most 8
 * keys (`/^[a-z][a-zA-Z0-9]{0,39}$/`), each a text of at most 200 characters, a finite number, a
 * boolean or `null`. Anything else is no answer: `503`.
 */
export interface ProductRefusal {
  code: string;
  details?: Record<string, string | number | boolean | null>;
}

/** Who holds a thing of the place from its creation on, and who else is on its list (24y.4). */
export interface PlaceAtCreate {
  /** Default: the Lab place (`placeOf`). Else a group of this product in this organisation. */
  managedBy?: string;
  /** Exactly these. Only the company and groups of this product, each at most at its `allowed` level. */
  entries: readonly EntryInput[];
}

/**
 * The step outside of an erasing (24y.5). `eraseThing` and `purgeDue` go through it: check and `begin`,
 * then `run`, then check again and erase. It can only delay: no answer of it skips a check.
 */
export interface OutsideErase {
  /**
   * In the transaction of the check, under the lock of the row, when nothing stands against the erasing.
   * The product sets its mark here. While the mark stands, `beforeRestore` answers `{ code: "ERASING" }`,
   * on this type and on the type it lies in, and `beforeChange` lets the operation `purge` through. Every
   * try starts with it again, so it has to be repeatable.
   */
  begin(tx: SqlExecutor, ref: ThingRef): Promise<void>;
  /**
   * Outside of every transaction. Repeatable. Only `"done"` lets the row go. `later` is a short code for
   * the log, `[A-Z][A-Z0-9_]*`, never a title or a name. An error, an answer that comes too late and any
   * other answer count as later.
   */
  run(ref: ThingRef): Promise<"done" | { later: string }>;
}

export interface ThingType {
  table: string;
  /** Default `id`. */
  idColumn?: string;
  /** `snake` only for tables that really have `organisation_id` and `owner_user_id`. */
  columns: ColumnMap | "camel" | "snake";
  idType?: "text" | "uuid";
  /** Read for the dialog and notifications only. */
  titleColumn: string | null;
  /**
   * Addition: the titles of things without a title column, by id, in the transaction that reads them.
   * Only with `titleColumn: null`. An id without an answer has no title. A function that throws, or
   * answers no map, is a `503`.
   *
   * It only reads, and it judges nobody. A route asks only for what the person sees, so an outage tells
   * nobody about a hidden thing. The trash asks once for each type on a page. The messages and the jobs
   * of the package, which have no reader yet, ask before and hand the title out only to who sees the thing.
   */
  titlesOf?(tx: SqlExecutor, ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** At least one function of the manifest needs `use` on it. */
  usable: boolean;
  /** Containment. */
  parent?: ThingParent;
  /** Documentation and leak kit: types filtered through this one. */
  parts?: readonly string[];
  /** Highest level a HUMAN may set, per kind. Replaces the defaults completely. */
  allowed?: Partial<Record<PrincipalKind, StoredLevel>>;
  /**
   * Path inside the product. Or, for things that open on a page of the Beyondles Suite, an absolute
   * address on the `suiteOrigin` of the registry (24m.8). `addressOf` makes the full address of both.
   */
  link: (id: string) => string;
  labels: { en: string; de: string };
  /**
   * Missing = nothing is ever purged by offboarding. `{ expires: true }` is `deletable` plus the
   * system purge with the reason `expired` (24b.6). `keep` does not hold for a thing that
   * `offboardingFacts` calls `personal`: it is erased with its person (24z.16).
   *
   * `keep-at-departure`: a departure, the nights after it and the deletion of a person treat the thing
   * like `keep`. When a person asks for it, it goes like `deletable`: "delete for good", and the 30 days
   * its owner started in the trash.
   */
  retention?: "keep" | "keep-at-departure" | "deletable" | { readonly expires: true };
  hooks?: ThingHooks;
  /** 24b.2: what this thing works with. Without it the thing uses nothing. */
  usedThings?(tx: SqlExecutor, ref: ThingRef): Promise<readonly UsedThing[]>;
  /**
   * 5.4, 24h.3: this type is made from several sources, and these are they, for each id asked. With
   * it every function of the package that loads a thing caps the level by the sources. Name EVERY
   * source; `null` = one that does not exist any more and has no id left. Leave out only one that the
   * thing records as purged, where the product's section of the contract allows it. An id without an
   * answer, or with an empty list, is a thing nobody has a level on.
   *
   * Such a type is never public and contains no other type.
   */
  sources?(
    tx: SqlExecutor,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyArray<{ type: string; id: string } | null>>>;
  /** 24b.4: `false` = this type has no trash (`409 NOT_TRASHABLE`). */
  trashable?: boolean;
  /**
   * 24b.5: asked before a restore. A code refuses it with 409 and changes nothing. With `outsideErase`,
   * here or on a type it contains, it is also asked when a person comes back from an offboarding. There
   * only the code `ERASING` counts.
   */
  beforeRestore?(tx: SqlExecutor, ref: ThingRef): Promise<null | { code: string }>;
  /** Addition (24y.5): something outside this database has to be erased before the row may go. */
  outsideErase?: OutsideErase;
  /**
   * 24m.7: the product may refuse a change the rule allows. Asked once per change, inside its
   * transaction, after every check of the rule and before anything is written. `null` lets it
   * through. A code (`A-Z`, `0-9`, `_`) refuses the whole change with `409` and that code, and with
   * the `details` of `ProductRefusal` when there are some. A hook that throws, or answers anything
   * else, is a `503`, and nothing is written either.
   *
   * It only reads. It is not asked for `hold` and `release`, for what `op: "system"` or offboarding
   * writes, for a creation, for a change that changes nothing, and for the emergency unshare, which
   * only takes away (13.3). The trash asks only with `askBeforeTrash`, and once: not again when the
   * owner starts the 30 days of a thing that lies there. A purge asks whoever starts it: a person, the
   * nightly job, or the product itself with the reason `expired`. A consent for a slot changes no list:
   * not asked. `context` (24x.15): who asks, and does somebody lose something? A purge and the trash
   * always take away.
   */
  beforeChange?(
    tx: SqlExecutor,
    ref: ThingRef,
    change: ProposedChange,
    context: ChangeContext,
  ): Promise<null | ProductRefusal>;
  /**
   * `true`: `beforeChange` is asked before the trash too. Default: it is not. Of a contained type it is
   * also asked, once for each such part, when what it lies in goes into the trash.
   */
  askBeforeTrash?: true;
  /**
   * 24m.8: the level of the company entry of a thing that is created for the whole organisation.
   * Default `change`.
   */
  companyLevelAtCreate?: StoredLevel;
  /**
   * Addition (24y.4): things of this type belong to the place, whoever creates them. The answer is the
   * whole ownership: `companyWideToday`, `circle` and `noteCallingProduct` have no effect. Only a job of
   * the product itself, without a person, gets its own entry beside it, so that it can go on writing.
   *
   * It gets nothing but the organisation, on purpose: nobody chooses the circle of a new thing by a
   * request. It has to be pure, because it is asked again when the thing is written. WHO may create such
   * a thing is not decided here: that is a check of the product, in its manifest and its service.
   *
   * Not for a contained type.
   */
  placeAtCreate?(organisationId: string): PlaceAtCreate;
  /**
   * Addition: another product that creates such a thing for a person keeps working on it: it gets
   * `svc:<product>:<org>=change`. The owner can take that entry away like any other.
   */
  noteCallingProduct?: true;
  /** Addition (24x.13): `false` = nobody can give it to another owner by hand (`409 NOT_TRANSFERABLE`). */
  transferable?: boolean;
  /**
   * Addition, only with `parent`: the very thing it lies in may stand on its list as `thing:…`, up to
   * this level. The owner of the contained thing sets it, and that is his consent (12.3).
   */
  containerEntry?: StoredLevel;
  /**
   * Addition: who may change the list. Default `change`: who may edit may share. `owner`: only the owner
   * or the managers of the place.
   */
  listChangedBy?: "change" | "owner";
  /**
   * 24b.7, for the groups of 18.1: what the lists cannot tell about these things. A type without
   * it is reported as not declared, and offboarding sets no date of erasure for its things. The
   * deletion of a person is refused with `FACTS_MISSING` for each of his private things of such a type,
   * also when only a part of the thing is of such a type. So declare it on every type.
   */
  offboardingFacts?(tx: SqlExecutor, ids: readonly string[]): Promise<ReadonlyMap<string, OffboardingFacts>>;
  /** Addition (13.5): people without access are told "not available" and never the owner. */
  locked?: "unavailable";
  /**
   * 24m.6: a text column of the table that says why the thing is at rest, as a draft or a skill an
   * administrator stopped. `NULL` = it is not. While it is set, only the owner and the managers of
   * the place count, and the list stays stored. Written by the INSERT of the product or by `hold`
   * and `release`, never by an UPDATE of its own: `accessKeys` would not follow.
   *
   * Not for a contained type: a part rests together with what contains it.
   */
  heldColumn?: string;
  /**
   * Addition (24z.22 q): what the `scope` of a consent for such a thing means. Without it every scope that
   * is not the same counts as wider, and the owner reads only that the limits are other ones.
   */
  consentScope?: ConsentScope;
}

/** Both functions are pure: they get the stored words and nothing else. */
export interface ConsentScope {
  /** Does `after` allow nothing that `before` does not? Everything but `true`, also a failure, counts as wider: the owner is asked. */
  within(after: Record<string, unknown>, before: Record<string, unknown>): boolean;
  /** What the scope allows, by name, for the owner who is asked. `null` = everything. */
  names(scope: Record<string, unknown>): string[] | null;
}

export interface OffboardingFacts {
  /** Hands nothing over and keeps nothing back (owner's decision of 29 Dec 2026). */
  holdsOutsiderData: boolean;
  /** Counted for `stops`: what ends when the person leaves. It hands nothing over either. */
  hasScheduled: boolean;
  /**
   * Addition (18.1, 12.1 rule 7): the person's own outside account, as a mailbox or a calendar.
   * It is handed over only when it is shared itself, and every consent for it ends. Asked before
   * `retention: "keep"`, which does not keep it (24z.16).
   */
  personal?: boolean;
}

/** Where a Lab keeps its company keys, for offboarding (18.1). */
export interface CompanyKeys {
  table: string;
  /**
   * Addition: the column of the organisation. Without it the keys a person made in ANOTHER
   * organisation are frozen as well; leave it out only when the table holds one organisation.
   */
  organisationColumn?: string;
  creatorColumn: string;
  frozenAtColumn: string;
}

export interface AccessRegistryInput {
  productKey: string;
  /** Default: true for the four core products of section 4, else false. */
  core?: boolean;
  adminLikeGroups?: readonly string[];
  /**
   * Addition: names of own groups that a company key and a run of a team or of the company carry, for
   * example `["reader"]`. Default: none. Such a group can never manage a thing: nobody in particular
   * would hold it. Keys and runs get nothing out of a thing it manages from before, only out of entries.
   */
  groupsWithoutPerson?: readonly string[];
  types: Record<string, ThingType>;
  /** Addition (18.1): `null` = this product has no company keys. */
  companyKeys?: CompanyKeys | null;
  /**
   * Addition (24m.8): the origin of the Beyondles Suite, `https://…` without a path. Only a product
   * whose `link` leads there needs it. An absolute `link` on any other origin is refused.
   */
  suiteOrigin?: string;
}

/** A type after `defineAccessRegistry`: the shorthands are written out. */
export interface RegisteredType extends Omit<ThingType, "columns" | "idType"> {
  readonly name: string;
  readonly columns: Readonly<ColumnMap>;
  readonly idType: "text" | "uuid";
}

export interface AccessRegistry {
  readonly productKey: string;
  readonly core: boolean;
  readonly adminLikeGroups: readonly string[];
  /** Only there when the product gave one. */
  readonly groupsWithoutPerson?: readonly string[];
  readonly types: Readonly<Record<string, RegisteredType>>;
  /** `undefined` = the product has not declared it (18.1 reports that). */
  readonly companyKeys: Readonly<CompanyKeys> | null | undefined;
  /** Only there when the product gave one. */
  readonly suiteOrigin?: string;
}

/* ----------------------------------------------------------------------------- filters */

export type AccessFieldName =
  | "organisationId"
  | "deletedAt"
  | "deletedBy"
  | "lockedAt"
  | "accessKeys"
  | "inherits";

export type AccessFieldNames = Partial<Record<AccessFieldName, string | null>>;

export interface WhereAccessOptions {
  /** `fields` of the parent is an addition for parents whose names differ. Default: `fields`. */
  parent?: { relation: string; required: boolean; fields?: AccessFieldNames };
  trash?: "only";
  /** Only `organisationId` may be `null`: fixed by the schema, the condition is omitted. */
  fields?: AccessFieldNames;
}

export interface SqlAccessOptions {
  alias: string;
  columns: ColumnMap;
  firstParam: number;
  /** The query joins it itself (LEFT JOIN when not required). */
  parent?: { alias: string; columns: ColumnMap; required: boolean };
  trash?: "only";
}
export interface SqlFragment {
  text: string;
  params: unknown[];
  nextParam: number;
}

/** 9.5. Never `filter` for a type that declares `sources`: the filter does not know them. */
export type ListPlan = { kind: "ids"; ids: string[] } | { kind: "filter" };

/* ------------------------------------------------------------------------ change a list */

export type SlotChoice = "fixed" | "starter";

/** The body of `PUT` and `preview` (10.2). */
export interface AccessPatch {
  expectedVersion: number;
  set?: EntryInput[];
  remove?: string[];
  inherits?: boolean;
  /** Only with `inherits: true`. */
  keep?: string[];
  public?: "see" | "use" | null;
  transferTo?: string;
  /** Refs of warnings from the preview that the person confirmed (13.8). */
  confirm?: string[];
  /** Slot id to choice, only on agents and capabilities. */
  slotChoices?: Record<string, SlotChoice>;
}
export type ParsedAccessPatch =
  | { ok: true; patch: AccessPatch }
  | { ok: false; code: "VALIDATION"; message: string };

/** 16.3 */
export type PrincipalCheckCode =
  | "NOT_MEMBER"
  | "TEAM_UNKNOWN"
  | "TEAM_ARCHIVED"
  | "ORG_SHARING_OFF"
  | "CAPABILITY_UNKNOWN"
  | "KIND_NOT_CHECKABLE"
  | "UNAVAILABLE";

export type CheckedPrincipal =
  | {
      ok: true;
      label: string | null;
      hasProduct?: boolean;
      archived?: boolean;
      /** Capabilities only. For the consent decision, never for a browser. */
      circle?: readonly string[];
      ownerUserId?: string | null;
    }
  | { ok: false; code: PrincipalCheckCode; label?: string | null };

/** Every new or raised principal, by principal. A missing one counts as `UNAVAILABLE`. */
export type CheckedPrincipals = ReadonlyMap<string, CheckedPrincipal>;

/** The platform's answer for results of a run with reach `org` (4). */
export interface CapabilityCircle {
  companyShare: boolean;
  entries: readonly EntryInput[];
}

export interface PendingConsent {
  principal: string;
  level: StoredLevel;
  waitingFor: ReadonlyArray<{ ref: Ref; ownerName: string | null }>;
}

/** What the products of the used things answered (13.7), one item per thing and slot. */
export type UsedThingAnswer = ConsentsCheckAnswer["items"][number];
/**
 * Addition: `by` names a thing CONTAINED in the one that is changed and that works with the used
 * thing. It inherits the list, so whoever comes onto the list gets it as well.
 */
export type UsedByAnswer = UsedThingAnswer & { by?: { type: string; id: string } };

export interface AccessPlan {
  upsert: Array<EntryInput & { origin: "person" }>;
  remove: string[];
  block: string[];
  unblock: string[];
  owner?: { ownerUserId: string | null; managedBy: string | null };
  inherits?: boolean;
  publicLevel?: "see" | "use" | null;
  consents: Array<{
    kind: "give" | "ask" | "end";
    usedBy: string;
    slotOrKind: string;
    circle: string[];
    requestedLevel?: StoredLevel;
    /** Additions, `end` only. `openOnly`: the question is taken back, a live consent stays. */
    endReason?: ConsentEndReason;
    openOnly?: true;
  }>;
  pendingEntries: EntryInput[];
  /** Addition: waiting entries this patch takes back. */
  dropPending: string[];
  /** Addition: principals of the circle that are new, for the consents of the used things (12.2). */
  newInCircle: string[];
  /** Addition: the warnings of 13.8 for this patch, confirmed or not. For the preview. */
  warnings: PreviewWarning[];
  pending: PendingConsent[];
  events: Array<{ action: AccessEventAction; before: unknown; after: unknown }>;
  narrowed: boolean;
  /** Addition. */
  widened: boolean;
}

export interface PlanAccessChangeInput {
  registry: AccessRegistry;
  thing: AccessThing;
  entries: AccessEntry[];
  parent: { thing: AccessThing; entries: AccessEntry[] } | null;
  caller: Caller;
  patch: AccessPatch;
  checked: CheckedPrincipals;
  now: Date;
  /** Addition: open and live `entry` consents of the thing (12.3). Without them nothing counts as given. */
  consents?: readonly AccessConsent[];
  /** Addition: the same for the parent. Needed to copy its `cap:` entries (10.3, `inherits: false`). */
  parentConsents?: readonly AccessConsent[];
  /** Addition: `access_pending_entries` of the thing. */
  waiting?: readonly EntryInput[];
  /** Addition: what the things this one uses still miss (12.2). */
  used?: readonly UsedByAnswer[];
  /** Addition: warnings of 13.8 only the product can know. */
  warnings?: readonly PreviewWarning[];
}
export type PlanAccessChangeResult =
  | { ok: true; plan: AccessPlan }
  | { ok: false; status: number; code: string; details?: unknown };

export interface OwnershipInput {
  type: string;
  insideParent: boolean;
  companyWideToday?: boolean;
  forPersonUserId?: string;
  /**
   * Addition (24y.4): the verified person whose click the product's OWN service carries out, for example
   * an admin who puts a thing into the place. Only for the protocol: it gives no owner, no `createdBy`
   * and no entry. Take it from the caller you verified, never from a body.
   */
  askedBy?: string;
  /** Run with reach `org`: the platform's answer, `null` = no answer. */
  circle?: CapabilityCircle | null;
  /** Thing caller: owner or place of the acting thing. */
  acting?: { ownerUserId: string | null; managedBy: string | null };
}
export interface Ownership {
  ownerUserId: string | null;
  managedBy: string | null;
  createdBy: string | null;
  inherits: boolean;
  entries: EntryInput[];
  /** Addition: what the result was computed from, so that `writeAccess` can compute it again (10.5). */
  basis?: Readonly<OwnershipInput>;
}

/** 10.5 */
export interface SystemCaller {
  system: true;
  organisationId: string;
  service:
    | "product-sync"
    | "consent"
    | "purge-job"
    | "offboarding"
    | "person-deletion"
    | "migration";
  /** Addition: the person behind it, for the protocol only: who asked for a consent (12.2), the admin of a case. */
  actorUserId?: string | null;
}

export interface MigratedState {
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  /** `origin: "system"` (addition) for entries the product maintains itself, as meeting participants (19.1). */
  entries: Array<EntryInput & { origin?: "migration" | "system" }>;
  blocked: string[];
  firstSharedAt: Date | null;
  privateHistory: "known" | "unknown";
  consents: Array<Pick<AccessConsent, "usedBy" | "slotOrKind" | "scope" | "circle">>;
}

export type WriteAccessOperation =
  /** The product inserted the row before, same transaction. */
  | {
      op: "create";
      ownership: Ownership;
      /** Addition: the level the action table names for creating inside a parent (10.4). Default `change`. */
      parentLevel?: "use" | "change";
    }
  | {
      op: "patch";
      patch: AccessPatch;
      checked: CheckedPrincipals;
      requestId?: string;
      /** Addition: answers of OTHER products about the things this one uses, asked before the transaction (12.2). */
      used?: readonly UsedByAnswer[];
      /** Addition: see {@link PlanAccessChangeInput.warnings}. */
      warnings?: readonly PreviewWarning[];
    }
  | {
      op: "move";
      toParentId: string | null;
      expectedVersion: number;
      /**
       * Additions. A thing that takes over the list of its new parent is opened by the move, so it
       * needs what a patch needs: the answer about the company, those of other products about the
       * used things, the warnings of 13.8 and the person's yes to them.
       */
      checked?: CheckedPrincipals;
      used?: readonly UsedByAnswer[];
      warnings?: readonly PreviewWarning[];
      confirm?: readonly string[];
    }
  | { op: "trash"; expectedVersion?: number }
  | { op: "restore" }
  | {
      op: "purge";
      confirm?: true;
      /**
       * System callers only. `expired` (24b.6): `product-sync`. `person-erased` (addition, 24y.5):
       * `person-deletion`, for a thing of `userId` that nobody else ever saw. It needs no trash and no
       * date. What the law keeps and what something others can see works with (18.1 c) stays: `MUST_KEEP`.
       * It is handed over, whatever `details.why` says. A schedule and data of outsiders keep nothing
       * (owner's decision of 29 Dec 2026). What was perhaps shared before the move, and what nobody was
       * asked about, is not handed over either: it goes into the trash with a date in 30 days and answers
       * `ERASE_LATER`. Commit then, or the date is lost.
       */
      reason?: "expired" | "person-erased";
      /** Only with `person-erased`: whose thing it has to be. */
      userId?: string;
      /**
       * With `person-erased`, and from the nightly job, which asks by itself (`purgeDue`): what
       * `askSoleUses` answered about the using things of other products, unchanged. `cap:…` or `thing:…`
       * as it is: nobody but this person can see or start it. With `others:` before it others can, and
       * only that keeps the thing (`MUST_KEEP`). Marked `unknown:`: asked, and not known there, so the
       * thing waits for its date, and then it goes. Missing in the list, or no list at all: nobody was asked
       * or the product cannot say, and then neither the nightly job nor a repeated deletion erases it, also
       * after its date (`ERASE_LATER`, `details.why` `NOT_ANSWERED`).
       */
      soleUses?: readonly string[];
    }
  | {
      op: "system";
      set?: EntryInput[];
      remove?: string[];
      reason: "product" | "consent" | "deadline";
      /** Addition: the circle of a new `cap:` or `thing:` entry, by principal, for its consent row (12.3). */
      circles?: Readonly<Record<string, readonly string[]>>;
    }
  | {
      op: "offboard";
      caseId: string;
      action: "transfer" | "lock" | "unlock" | "drop-person";
      /** `transfer`: the successor. Missing = the place takes over (group `keep`, 18.1). */
      toUserId?: string;
      /** Addition: the person who leaves. Needed for `drop-person`; the contract names no source for it. */
      userId?: string;
    }
  | { op: "emergency-unshare" }
  | { op: "migrate"; state: MigratedState }
  /** 24m.6, `product-sync` only and behind no route. `reason`: what stands in the `heldColumn`. */
  | { op: "hold"; reason: string }
  /** `first`: the first release of a new thing. Its people are told as with a new share. */
  | { op: "release"; first?: boolean };

export type WriteAccessInput = {
  ref: ThingRef;
  caller: Caller | SystemCaller;
  now?: Date;
} & WriteAccessOperation;

export type WriteAccessResult =
  | {
      ok: true;
      version: number;
      changed: boolean;
      eventIds: string[];
      pending: PendingConsent[];
      /**
       * Addition: `op: "system"`, principals this write left as they are (10.5): removed or set by a
       * person, or on the list with a higher level. The product never lowers an entry; to do it on
       * purpose it removes the entry and sets it again with a second write.
       */
      skipped?: string[];
      /** Addition: `op: "restore"`, what stays stopped until a person starts it again (14). */
      stopped?: string[];
      /** Addition: `op: "trash"`, the day it is erased. `null` = it waits for its owner. */
      purgeAfter?: Date | null;
    }
  | {
      ok: false;
      status: number;
      code: string;
      /** Filled by the route: it needs names, and no network call happens in a transaction. */
      current?: AccessState;
      /** Addition: `needs`, `warnings`, `principal`, `count`. */
      details?: Record<string, unknown>;
    };

/* ------------------------------------------------------------------ events and outbox */

/** 16.5 */
export type AccessEventAction =
  | "access.granted"
  | "access.level_changed"
  | "access.revoked"
  | "access.inheritance_changed"
  | "access.owner_changed"
  | "access.public_changed"
  | "access.requested"
  | "access.request_decided"
  | "access.consent_given"
  | "access.consent_ended"
  | "access.trashed"
  | "access.restored"
  | "access.purged"
  | "access.paused"
  | "access.resumed"
  /** Somebody read, or an admin erased, what the thing holds about people outside (24z.1). */
  | "access.outsider_data"
  /** The level was gone after a slow or paid call, so its result was not handed out (24y.7). */
  | "access.result_withheld";

/** Who acted, beside the person (6.2, column `via`). */
export type EventVia = { kind: "agent" | "capability"; id: string } | { cap: string } | { svc: string };

/** One event as the platform takes it (16.4). */
export interface AccessPlatformEvent {
  id: string;
  action: AccessEventAction;
  type: string;
  objectId: string;
  actorUserId: string | null;
  via?: EventVia;
  keyId?: string;
  before?: unknown;
  after?: unknown;
  batchId?: string;
  /** ISO 8601. */
  createdAt: string;
}

/**
 * Beyondles HorAIzon only (21). It gets the way to open a transaction and not an open one: the
 * message is read and numbered in a transaction, that commits, and only then it is sent.
 */
export interface ParentMirror {
  send(transaction: RunInTransaction, ref: ThingRef, eventId: string): Promise<"done" | "retry">;
}

/**
 * The active members behind a principal as user ids, from the product. `null` = not mine to know:
 * then the platform is asked. It throws when it cannot tell, which is never read as "nobody".
 */
export type MembersOf = (organisationId: string, principal: string) => Promise<readonly string[] | null>;

/** What only the product knows about the persons behind its messages (18.3). All may ask the network. */
export interface AccessNoticeSources {
  /** As people read it: "LeadLab", "Beyondles HorAIzon". */
  productName: string;
  /**
   * The product's own groups (`group:<product>:…`), and whatever else it knows better. For the rest
   * the platform is asked. When it throws, the message waits.
   */
  membersOf?: MembersOf;
  /**
   * A person as the rule sees him now, `null` for somebody who is gone or has no access to the
   * product. Asked for every recipient: an entry on the list says who was meant, not who gets in.
   * It throws when it cannot tell; then the message waits.
   */
  callerOf(organisationId: string, userId: string): Promise<Caller | null>;
  /** The absolute address of the thing with its proof (13.5). `null` = no link. */
  link(ref: ThingRef): string | null;
}

/** The other products, for the questions of 12.2 and 18.1. */
export interface AccessProductClient {
  /** 13.7, first gate. */
  checkConsents(
    product: string,
    organisationId: string,
    body: ConsentsCheckBody,
  ): Promise<{ ok: true; answer: ConsentsCheckAnswer } | PlatformRefusal>;
  /** The person of `userId` is in the token: his click gives or asks. */
  registerConsents(
    product: string,
    organisationId: string,
    userId: string,
    body: ConsentsRegisterBody,
  ): Promise<{ ok: true; answer: ConsentsRegisterAnswer } | PlatformRefusal>;
  endConsents(product: string, organisationId: string, body: ConsentsEndBody): Promise<ConsentsEndAnswer>;
  thingsSummary(product: string, organisationId: string, body: ThingsSummaryBody): Promise<ThingsSummaryAnswer>;
  /**
   * Addition (24m.8), for the Beyondles Suite alone: the titles of what `userId` may see himself. What he
   * may not see is missing without a word. More than 100 things are asked in parts.
   */
  thingsTitles?(product: string, organisationId: string, userId: string, body: ThingsTitlesBody): Promise<ThingsTitlesAnswer>;
  /**
   * Addition (13.5): does a thing of `product` that the person sees refer to `target` of this one?
   * Without it, or when it throws, `?via=…@<product>` proves nothing.
   */
  checkReference?(
    product: string,
    organisationId: string,
    body: ReferencesCheckBody,
  ): Promise<ReferencesCheckAnswer>;
}

export interface DeliverAccessEventsInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  platform: AccessPlatformClient;
  mirror?: ParentMirror;
  /** Addition. `null` is a decision: this product sends no messages. It cannot be forgotten. */
  notices: AccessNoticeSources | null;
  /**
   * Addition (13.7): when a thing is erased, these products are told that it uses nothing any more.
   * Name every product whose things this one can work with.
   */
  using?: { client: AccessProductClient; products: readonly string[] };
  /** Default 100. */
  batch?: number;
  now?: () => Date;
  log: Log;
}
export interface DeliverAccessEventsResult {
  delivered: number;
  failed: number;
  remaining: boolean;
}
export interface AccessOutboxLoopInput extends DeliverAccessEventsInput {
  /** Default 10 000. */
  everyMs?: number;
  /** At most once a minute. */
  heartbeat?(state: { ok: boolean; at: Date; remaining: boolean }): Promise<void>;
  /** Addition (12.2): with it the loop looks at the waiting entries once a minute. */
  pending?: PendingSources;
}

/** 24b.1: the question about things of the product itself. */
export interface LocalConsentQuestion {
  organisationId: string;
  /** The person who asked, as the rule sees him now. */
  actor: Caller;
  body: ConsentsCheckBody;
  /** 24u.1: `refs` is what the using thing works with already. Whether the actor may use it himself does not matter. */
  builtIn?: true;
}

/** How a waiting entry is judged again (12.2). */
export interface PendingSources {
  /** The person who asked, as the rule sees him now. `null` = gone. */
  callerOf(organisationId: string, userId: string): Promise<Caller | null>;
  /**
   * 24b.1: replaces the package's own check for things of this product. `null` = no answer.
   * Runs in a transaction, so it asks nobody else.
   */
  checkConsentLocally?(tx: SqlExecutor, question: LocalConsentQuestion): Promise<ConsentsCheckAnswer | null>;
  /** For used things of other products. Without it such an entry keeps waiting. */
  products?: AccessProductClient;
}
export interface AccessOutboxLoop {
  stop(): void;
  /** Called after a `PUT`. */
  kick(): void;
  /** Addition: for the health answer (13.7). */
  lastRunAt(): Date | null;
}
/** 11.2 */
export interface ReconcileAccessInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  /** Default 500. */
  batch?: number;
  /** Addition: the contract logs `ACCESS_KEYS_DRIFT` but names no sink. */
  log?: Log;
}
/** Addition: what one night found. Ids only, for the log and the health answer. */
export interface ReconcileAccessResult {
  checked: number;
  /** Things whose `accessKeys` were wrong and are right now. */
  repaired: Array<{ type: string; id: string }>;
  /** Rows of the access tables whose thing is gone. */
  orphansDeleted: number;
  /** Things that somebody can see and that break the one-owner rule. */
  ownerProblems: Array<{ type: string; id: string }>;
  /**
   * Things managed by a group that keys and runs carry (`groupsWithoutPerson`). No write makes one, so
   * they stood there before the group was declared. Keys and runs get nothing out of that, people in the
   * group still hold them. Missing when there is none. Nothing is changed: a person has to say who holds
   * them.
   */
  machineManaged?: Array<{ type: string; id: string }>;
}

/** `GET access/health` (13.7). No ids. */
export interface AccessHealth {
  outboxDue: number;
  oldestDueSeconds: number;
  lastOutboxRunAt: string | null;
  keysDrift: number;
  lastReconcileAt: string | null;
}

/* ---------------------------------------------------------------------------- consents */

export interface AccessConsent {
  id: string;
  /** The USED thing. */
  ref: ThingRef;
  /** `thing:<key>/<type>/<id>` or `cap:<id>`. */
  usedBy: string;
  /** Slot id, or `entry` for a cap or thing entry. */
  slotOrKind: string;
  /**
   * The limits of the slot, in the words of the product. Also on a row of `nobody_asked`: a run stays within them.
   * On an open question: the limits that are wanted. Beside a consent that lives a yes for more people does not
   * give them (24z.22 q).
   */
  scope: Record<string, unknown>;
  circle: readonly string[];
  requestedLevel: StoredLevel | null;
  requestedBy: string | null;
  givenBy: string | null;
  /** `null` = still open, or nobody had to be asked (`origin`). */
  givenAt: Date | null;
  /** Addition: when it was asked for, or asked for again with another content. Every loaded row has it. */
  requestedAt?: Date;
  /**
   * `nobody_asked` (24k.5) is neither a consent nor a question: the slot was filled, and everybody
   * in `circle` may use the thing anyway. Only `loadConsentsOf` hands out such a row, for
   * `levelThroughSlot`: a run without a starter may use the thing while that is still so.
   */
  origin: EntryOrigin | "nobody_asked";
  endedAt: Date | null;
  /** An open question about something a used thing is made from: it ends together with that reason (24k.7). */
  asSource?: true;
}
export type ConsentEndReason = "owner" | "declined" | "unused" | "offboarded" | "replaced";
/**
 * Why everything on one thing ends (24m.8). `unused`: the thing is gone from every slot, as after a
 * disconnected account. `owner`, `offboarded`: it still sits there and may not be used any more.
 */
export type EndConsentsOnReason = Extract<ConsentEndReason, "owner" | "unused" | "offboarded">;

export interface ConsentNeededInput {
  used: AccessThing;
  usedParent?: AccessThing | null;
  usedBy: string;
  actor: Caller;
  circle: readonly string[];
  live: AccessConsent | null;
  /** Addition: what counts as "may anyway". `see` for a `cap:` entry a colleague adds (12.3), else `use`. */
  min?: "see" | "use";
  /**
   * For a used thing made from sources: every live consent of the using thing in this product
   * (`loadConsentsOf`). A source nobody named here counts as one without a consent (24j.4).
   */
  consents?: readonly AccessConsent[];
}
/** The same question without a person: whose yes is missing does not depend on who asks. */
export interface ConsentGapsInput extends Omit<ConsentNeededInput, "actor"> {
  /** The question is about a `cap:` or `thing:` entry: the sources cap it in `levelOf`, not here. */
  entry?: boolean;
  /** The owner of the used thing agrees by the same act, and his row is not among `consents` yet. */
  given?: boolean;
}
export type ConsentNeeded =
  | { needed: false; reason: "owner" | "covered" | "everyone_may_use" }
  | { needed: true; missing: string[] };

export interface ConsentCoversInput {
  consent: AccessConsent | null;
  used: AccessThing;
  usedParent?: AccessThing | null;
  /** The person's principals BEFORE the admin groups are dropped. */
  starter: readonly string[];
}
export interface LevelThroughSlotInput {
  used: AccessThing;
  usedParent?: AccessThing | null;
  caller: Caller;
  starter: readonly string[];
  /**
   * The consents of the using thing. For a used thing made from sources they include the ones on
   * the sources, so load them with `loadConsentsOf`: one that is left out counts as not given.
   * Without a starter that is so for every used thing: only there is the row of 24k.5.
   */
  consents: readonly AccessConsent[];
  /**
   * The using thing, where the product that asks has it in hand (24m.6). While it is at rest its slots
   * give nothing, unless the starter owns or manages it. The names in a token do not say that a thing
   * rests, so without this member nobody looks: then the product must not start its runs.
   */
  using?: JudgedThing;
}
export interface GrantThroughSlotInput extends LevelThroughSlotInput {
  /** The slot the call works through. Needed as soon as one thing can be in two slots of the using thing. */
  slot?: string;
}
/** What a caller gets through a slot: `use`, never more, and only within `scope` (12.4, 24l.2). */
export interface SlotGrant {
  level: "use";
  /** The limits of the slot, in the words of the product. `{}` = none. */
  scope: Record<string, unknown>;
}

/** Bodies of the service routes (13.7). */
export interface ConsentsCheckBody {
  usedBy: string;
  circle: string[];
  actorUserId: string;
  refs?: Array<{ type: string; id: string; slot: string }>;
}
export interface ConsentsCheckAnswer {
  /**
   * One item per used thing and slot. A used thing that is made from others brings an item for each
   * source that keeps somebody out, with the same slot (24j.4): that owner is the one who can help.
   * A source that keeps nobody out but has no consent of its own is an item as well when the using
   * thing can work without a starter: not `covered`, with no `principals`. It holds nobody back.
   */
  items: Array<{
    ref: Ref;
    slot: string;
    ownerName: string | null;
    actorIsOwner: boolean;
    status: "covered" | "missing" | "asked" | "declined";
    /** Who is missing. Empty when covered, and when only a run without a starter waits for this yes. */
    principals: string[];
    /**
     * Addition, with `declined` only: when the owner said no (ISO time). A waiting entry that is
     * younger than this no was asked for again and is still open.
     */
    declinedAt?: string;
  }>;
}
export interface ConsentsRegisterBody {
  usedBy: string;
  usedByLabel: string;
  circle: string[];
  items: Array<{
    type: string;
    id: string;
    slot: string;
    scope?: Record<string, unknown>;
    requestedLevel?: StoredLevel;
  }>;
}
export interface ConsentsRegisterAnswer {
  /**
   * What this call did, thing by thing: first the items that were sent, then every source whose
   * owner was asked, or gave his own consent by the same click. `covered` = nothing was left to
   * give or to ask here. Whether the slot works now is what `consents/check` says.
   */
  items: Array<{ ref: Ref; slot: string; result: "given" | "asked" | "covered" }>;
}
export interface ConsentsEndBody {
  usedBy: string;
  slot?: string;
  ref?: { type: string; id: string };
}
export interface ConsentsEndAnswer {
  ended: number;
}
export interface ConsentsUsedBody {
  usedBy: string;
}
export interface ConsentsUsedAnswer {
  items: Array<{
    ref: Ref;
    label: string | null;
    ownerName: string | null;
    slot: string;
    level: StoredLevel;
  }>;
}
export interface ThingsSummaryBody {
  userId: string;
  usedBy: string[];
  soleUserId?: string;
}
export interface ThingsSummaryAnswer {
  items: Array<{
    usedBy: string;
    label: string | null;
    ownerName: string | null;
    people: number;
    /** Addition: a list was cut. `people` is surely reached. */
    morePeople?: true;
    /**
     * Only with `soleUserId`, and then always there. `true` = proven, `false` = nobody else and nothing open,
     * `null` = the thing is known here and nobody can say. A thing that is not known here has no row at all:
     * that is another answer, and who asks treats it differently.
     */
    othersCanUse?: boolean | null;
  }>;
}
export interface ThingsTitlesBody {
  refs: Array<{ type: string; id: string }>;
}
export interface ThingsTitlesAnswer {
  items: Array<{ type: string; id: string; title: string }>;
}
export interface ReferencesCheckBody {
  userId: string;
  ref: { type: string; id: string };
  target: { type: string; id: string };
}
export interface ReferencesCheckAnswer {
  refers: boolean;
}

/* -------------------------------------------------------------------- answers (13, 14) */

export interface KindLabel {
  type: string;
  en: string;
  de: string;
}
export interface OwnerView {
  userId: string;
  name: string | null;
  active: boolean;
}
export interface LevelVia {
  kind: "owner" | "manager" | "entry" | "parent";
  label?: string;
}
/** A neighbour that does not answer. Never read as "none". */
export interface Unavailable {
  unavailable: true;
}

export interface AccessEntryView {
  principal: string;
  kind: PrincipalKind;
  /** `null` only after a write whose names could not be loaded (13.2). */
  label: string | null;
  level: StoredLevel;
  effectiveNote: { level: Level; through: string } | null;
  inheritedFrom: { type: string; title: string | null } | null;
  noProductAccess: boolean;
  archived: boolean;
  origin: EntryOrigin;
  canEdit: boolean;
}

export interface PendingView {
  principal: string;
  label: string | null;
  level: StoredLevel;
  waitingFor: ReadonlyArray<{ ref: Ref; ownerName: string | null }>;
}
export interface UsedThingView {
  ref: Ref;
  label: string | null;
  ownerName: string | null;
  mine: boolean;
  slot: SlotChoice;
}
export interface ConsentView {
  id: string;
  usedBy: { label: string | null; ownerName: string | null };
  /** `null` = a team or a capability the reader does not see, or the guests of `guests`. */
  circle: Array<string | null>;
  givenAt: string | null;
  origin: EntryOrigin;
  open: boolean;
  /** Addition: who asked, by name. */
  askedBy?: string | null;
  /** Addition: the teams among `circle`, by name. */
  teams?: string[];
  /** Addition: one `null` in `circle` is everybody who opens the using thing without signing in. */
  guests?: true;
  /**
   * Addition (24z.22 p, q), like the next three only on an open question. `people`: a yes lets `circle` in.
   * `limits`: `circle` works with the thing already, and a yes gives all of them these other limits.
   */
  about?: "people" | "limits";
  /** Addition: what a yes gives. For a slot always `use`. */
  requestedLevel?: StoredLevel;
  /** Addition: what a yes allows, by name; `names: null` = everything. Missing = the product does not name limits. */
  limits?: { names: string[] | null };
  /** Addition: goes back with a yes. When the question has moved on since, the yes is `409 QUESTION_CHANGED`. */
  fingerprint?: string;
}
export interface RequestView {
  id: string;
  userId: string;
  /** `null` = the person has left. */
  name: string | null;
  level: StoredLevel;
  reason: string | null;
  createdAt: string;
}
export interface MyRequest {
  id: string;
  level: StoredLevel;
  /** `expired` (addition): nobody answered in time. */
  status: "open" | "declined" | "expired";
  createdAt: string;
  expiresAt: string;
  againFrom: string | null;
  /** Addition: the last reminder. One per 24 hours. */
  remindedAt?: string | null;
  /** Addition (24d.3): whose thing it is. The Suite reads the requests of every product. */
  productKey?: string;
}

/** `GET <base>/<type>/<id>` with `change` or `owner` (13.1). */
export interface GetAccessBodyFull {
  version: number;
  kind: KindLabel;
  /** Of a type without a title: the name of the type. */
  title: string;
  owner: OwnerView | null;
  /** The full form names the place in words, as the reduced one does. */
  managedBy: { label: string } | null;
  myLevel: "change" | "owner";
  myLevelVia: LevelVia;
  humanPresent: boolean;
  entries: AccessEntryView[];
  /** Entries whose name the caller may not know. */
  hiddenEntries: number;
  public: { level: "see" | "use" | null; offered: boolean };
  /**
   * 24m.6: the thing, or what contains it, is at rest. The list is stored and takes effect with the
   * release; until then only the owner and the managers of the place get in. Missing = it is not.
   */
  held?: true;
  inherits: { on: boolean; parent: { type: string; id: string; title: string | null } } | null;
  /** What `inherits: true` would drop (10.3). */
  beyondParent: AccessEntryView[];
  childrenWithOwnAccess: number;
  levelsOffered: StoredLevel[];
  /**
   * Addition (24z.15 d): the kinds the type allows, for the words of the search field. Missing = persons,
   * teams and the company are all allowed, or an older server. Says what may be named, never by whom.
   */
  kindsOffered?: PrincipalKind[];
  orgSharingAllowed: boolean;
  /**
   * `people` is surely reached. `morePeople`: there may be more, because a group is larger than
   * the platform tells or because numbers of several other products meet. Say "at least".
   */
  usedIn: { count: number; people: number; morePeople?: true } | Unavailable | null;
  usedThings: UsedThingView[] | Unavailable | null;
  /** Filled only for the owner or a manager. */
  consents: ConsentView[];
  pending: PendingView[];
  requests: RequestView[];
  derived: { sourceCount: number; visibleToCaller: number } | null;
  actions: {
    share: boolean;
    public: boolean;
    inherits: boolean;
    transfer: boolean;
    trash: boolean;
    purge: boolean;
    /** Addition: may he put what the thing lies in on its list? Missing = the type does not offer it (`containerEntry`). */
    container?: boolean;
  };
  /** Addition, only with `actions.container`: the entry to send in `set` when he turns it on. */
  container?: EntryInput;
  /** Only in the answer to a write that took something away (13.2). */
  namesUnavailable?: true;
}
/** The same with `see` or `use` only: no other names, no counts (13.1). */
export interface GetAccessBodyReduced {
  version: number;
  kind: KindLabel;
  /** Of a type without a title: the name of the type. */
  title: string;
  owner: OwnerView | null;
  managedBy: { label: string } | null;
  myLevel: "see" | "use";
  myLevelVia: LevelVia;
  humanPresent: boolean;
  myRequest: MyRequest | null;
}
export type GetAccessBody = GetAccessBodyFull | GetAccessBodyReduced;
/** The JSON of 13.1, full or reduced form. */
export type AccessState = GetAccessBody;

/** `details` of `403 ACCESS_REQUIRED` (13.5). Never a title. */
export interface LockedDetails {
  kind: KindLabel;
  ownerName: string | null;
  /** At most three. */
  deciders: string[];
  myRequest: MyRequest | null;
  /** Addition: what can be asked for. */
  levelsOffered?: StoredLevel[];
}

/** 13.4 */
export interface PersonResult {
  principal: string;
  kind: PrincipalKind;
  label: string;
  noProductAccess: boolean;
  disabledReason?: string;
}
/** `POST <base>/labels` (15.1). Key: `<type>/<id>`. */
export interface OwnerLabelsAnswer {
  owners: Record<string, { name: string; mine: boolean; place?: string }>;
}

/** 14 */
export interface TrashItem {
  ref: Ref;
  /** Addition: what it is, for a list of several types. */
  kind?: KindLabel;
  title: string | null;
  ownerName: string | null;
  deletedByName: string | null;
  deletedAt: string;
  purgeAfter: string | null;
  canRestore: boolean;
  canPurge: boolean;
  waitsForOwner: boolean;
  /**
   * Addition: never erased, because of its type (`retention: "keep"`) or because a part of such a type
   * lies in it. A person's own outside account is not kept by its type. Then `purgeAfter` is `null` and
   * nobody is waited for, whatever date the row holds. Missing for everything else.
   */
  kept?: true;
}
export interface TrashPage {
  items: TrashItem[];
  nextCursor: string | null;
}
/** `POST <base>/<type>/<id>/trash` */
export interface TrashAnswer {
  version: number;
  /** The day it is erased. `null`: it waits for its owner, or it is never erased (`kept` in the trash). */
  purgeAfter: string | null;
}

/** 13.8 */
export type PreviewWarningKind =
  | "fixed_connection"
  | "foreign_thing"
  | "sources"
  | "private_in_public"
  | "reach_shrinks"
  | "loses_access"
  | "agent_used_elsewhere";

export interface PreviewWarning {
  kind: PreviewWarningKind;
  /** Missing for a warning without a thing; `confirm` then names the `kind`. */
  ref?: Ref;
  /** `null` if the caller may not see the thing. */
  label?: string | null;
  ownerName?: string | null;
  needsConfirm: boolean;
  choices?: SlotChoice[];
  slot?: string;
}
export interface PreviewAnswer {
  warnings: PreviewWarning[];
  pending: PendingView[];
}

/* ---------------------------------------------------------------- platform (16.3 to 16.6) */

export interface PrincipalsCheckInput {
  organisationId: string;
  /** The person who shares, or who opens the dialog. */
  actorUserId: string;
  /** 1 to 100. */
  principals: readonly string[];
  /** Labels for the dialog: nothing is judged. */
  labelsOnly?: true;
}
export type ReachedVia =
  | { kind: "block"; product: string; type: string; id: string }
  | { kind: "link" }
  | { kind: "level" };

export interface CreateRequestInput {
  organisationId: string;
  type: string;
  id: string;
  level: StoredLevel;
  reason?: string;
  reachedVia: ReachedVia;
  /** 1 to 50 persons. */
  deciders: readonly string[];
}
/** A refusal the platform decided, handed on with its own code (16.6). */
export interface PlatformRefusal {
  ok: false;
  status: number;
  code: string;
  details?: unknown;
}

/**
 * One message for several persons (18.3). The words are the sender's. The client sends it to each
 * person on his own, with the key `access:<eventId>:<first 8 of userId>` (18.4).
 */
export interface AccessNotice {
  type: string;
  organisationId: string;
  userIds: readonly string[];
  eventId: string;
  title: { en: string; de: string };
  body: { en: string; de: string };
  link: string | null;
}

/** One hit of the platform's search for people. */
export interface FoundPerson {
  userId: string;
  name: string;
  /** May he open the calling product? */
  hasProduct: boolean;
}
export interface PrincipalMembers {
  userIds: readonly string[];
  /** There are more than are listed. The platform lists 500. */
  truncated: boolean;
}

/**
 * Everything the access lists ask the platform. A method THROWS `AccessUnavailableError` when
 * the platform gives no usable answer. A refusal that means something to the person is a value.
 */
export interface AccessPlatformClient {
  /** 16.3. Every asked principal is in the answer; one the platform left out is `UNAVAILABLE`. */
  checkPrincipals(input: PrincipalsCheckInput): Promise<CheckedPrincipals>;
  /** 16.3. `null` = the capability is unknown. Cached 60 s per capability. */
  capabilityCircle(organisationId: string, capabilityId: string): Promise<CapabilityCircle | null>;
  /**
   * 13.4: active members whose name holds `q`, at most 20, for the person whose token this is. Never
   * an e-mail address. A refusal is about that person.
   */
  searchPeople(
    organisationId: string,
    q: string,
    userToken: string,
  ): Promise<{ ok: true; people: FoundPerson[] } | PlatformRefusal>;
  /** 13.4: the teams this person may know. All live ones for an organisation admin, else his own. */
  teams(organisationId: string, userToken: string): Promise<Array<{ id: string; name: string }>>;
  /**
   * Who carries this principal: active members who may use the calling product, and nobody else.
   * `null` = the platform has no such principal here. Asked with the service key alone.
   */
  principalMembers(organisationId: string, principal: string): Promise<PrincipalMembers | null>;
  /** 16.4. At most 100 events, all of one organisation. */
  sendEvents(
    organisationId: string,
    events: readonly AccessPlatformEvent[],
  ): Promise<{ accepted: string[]; rejected: Array<{ id: string; code: string }> }>;
  /**
   * Addition (16.3, `labelsOnly`): names by user id. `null` for somebody who is gone. The platform
   * answers for active members of the organisation only.
   */
  memberNames(
    organisationId: string,
    actorUserId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, string | null>>;
  /**
   * 18.3. Everybody is tried. A refusal is the first one the door gave; when somebody could not be
   * asked at all it throws, and the same call may be repeated: the door knows the keys.
   */
  notify(notice: AccessNotice): Promise<{ ok: true } | PlatformRefusal>;
  /** 16.6. The token is the one of the person who acts. */
  createRequest(
    input: CreateRequestInput,
    userToken: string,
  ): Promise<{ ok: true; requestId: string; expiresAt: string } | PlatformRefusal>;
  openRequests(
    organisationId: string,
    thing: { type: string; id: string },
  ): Promise<
    Array<{
      id: string;
      userId: string;
      level: StoredLevel;
      reason: string | null;
      createdAt: string;
    }>
  >;
  myRequests(
    organisationId: string,
    userToken: string,
  ): Promise<Array<MyRequest & { type: string; objectId: string }>>;
  /**
   * `type` and `id` name the thing the answer is given for: the one of the own path, whose list the caller may
   * change, never one a request or a body named. The platform then finds no request of another thing (404). Send both or
   * none. A platform older than 24z.22 (i) answers 400 to a claim that names a thing; later on one without is refused.
   */
  claimRequest(
    input: { organisationId: string; requestId: string; type?: string; id?: string; approve: boolean; level?: StoredLevel },
    userToken: string,
  ): Promise<
    | {
        ok: true;
        claimId: string;
        /** Addition: what the claim is about. Write the entry from THIS, never from the own path. */
        request: { type: string; objectId: string; userId: string; level: StoredLevel };
      }
    | PlatformRefusal
  >;
  decideRequest(
    input: {
      organisationId: string;
      requestId: string;
      claimId: string;
      approve: boolean;
      level?: StoredLevel;
    },
    userToken: string,
  ): Promise<{ ok: true } | PlatformRefusal>;
  withdrawRequest(
    organisationId: string,
    requestId: string,
    userToken: string,
  ): Promise<{ ok: true } | PlatformRefusal>;
  remindRequest(
    organisationId: string,
    requestId: string,
    userToken: string,
  ): Promise<{ ok: true } | PlatformRefusal>;
}

/* ------------------------------------------------------------------------- offboarding */

export type OffboardingGroup = "shared" | "private" | "unknown" | "keep";
export type OffboardingItemState =
  | "listed"
  | "transferred"
  | "locked"
  | "kept"
  | "changed"
  | "reinstated"
  | "purged";

/** 18.1 */
export interface OffboardingInventoryBody {
  caseId: string;
  organisationId: string;
  userId: string;
  adminUserId: string;
  /** The role at the freeze: only an ordinary member's company keys are frozen. */
  ordinaryMember: boolean;
}
export interface OffboardingInventoryAnswer {
  personHadAccess: boolean;
  counts: Record<OffboardingGroup, number> & { companyKeysFrozen: number };
  /** At most 500 rows. A title only if the admin may see the thing. */
  shared: Array<{ ref: Ref; title: string | null; people: number; morePeople?: true }>;
  stops: Array<{ kind: string; count: number }>;
  /** Addition: types without a declared `retention`; nothing of them is purged. */
  notDeclared?: string[];
}
export interface OffboardingExecuteBody {
  caseId: string;
  organisationId: string;
  userId: string;
  /** `null` only when the inventory holds nothing that needs a successor. */
  successorUserId: string | null;
  /** Addition of the platform: the admin who runs the case took the things himself. */
  selfSelected?: boolean;
}
export interface OffboardingExecuteAnswer {
  transferred: number;
  kept: number;
  /** Items whose version moved since the inventory: left alone. */
  changed: Ref[];
  entriesRemoved: number;
  /** Only with `selfSelected`: who is on the lists of what was handed over, so the platform can tell them. At most 500 ids. */
  concerned?: string[];
}
export interface OffboardingReinstateBody {
  caseId: string;
  organisationId: string;
  userId: string;
}
export interface OffboardingReinstateAnswer {
  reinstated: number;
  companyKeysReleased: number;
}
/** `purgeDue`: `skipped` = kept by law, or containers with things of somebody else (14). */
export interface PurgeDueResult {
  purged: number;
  skipped: Array<{
    ref: ThingRef;
    code: "MUST_KEEP" | "CONTAINS_OTHER_OWNERS";
  }>;
  /**
   * Of a person who left, and it must stay: unlocked, without a date, and with a new owner. That is whoever
   * has by now what it takes its list from, else the successor the case named, else the admins of the
   * product. Nothing is left to do. Missing = none.
   */
  handedOn?: Array<{ ref: ThingRef; why: "used_by_others" | "shared" | "contains_others" | "kept_by_law" }>;
  /**
   * Addition: due, but what lies outside is not erased yet, or another product did not say who else uses
   * the thing. Asked again the next night. Missing = none.
   */
  later?: number;
  /** The keys of the products that did not answer. Only with `later`, and only when it waits for one. */
  waitsFor?: string[];
  /**
   * Due for three days or more and still there, whatever the reason: another product is silent, the step
   * outside is not done, an error, a refusal. Of `skipped` only what a departure dated. **The job has to
   * report a failure when this is there**, or nobody ever hears of it. Missing = none.
   */
  overdue?: number;
}
export interface OwnedSharedAnswer {
  items: Array<{ ref: Ref; title: string | null; people: number; morePeople?: true; version: number }>;
}
export interface HandoverBody {
  successorUserId: string;
  /** At most 200. */
  items: Array<{ ref: Ref; version: number }>;
}
export interface HandoverAnswer {
  items: Array<{ ref: Ref; result: "done" | "changed" | "refused" }>;
}

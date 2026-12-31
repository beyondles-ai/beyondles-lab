/**
 * The things of the leak suite: which states they stand in, and how a state gets into the
 * database (SPEC-access-core 20.3, "States").
 *
 * The product inserts its own row; the kit writes the access columns, the entries, the consents
 * and the blocked principals itself, past the package on purpose. So a product cannot give the
 * suite a state that already carries its own mistake.
 */
import { CAPABILITIES, ORG1, ORG2, PEOPLE, T1, T2, type Actor, type Cast } from "./actors";
import {
  quoted,
  typeOf,
  type AccessEntry,
  type AccessRegistry,
  type AccessRule,
  type AccessThing,
  type Caller,
  type EntryInput,
  type LeakFunction,
  type Level,
  type RunInTransaction,
  type SqlExecutor,
  type ThingRef,
} from "./rule";

export interface StateConsent {
  usedBy: string;
  slotOrKind: string;
  circle: readonly string[];
  state: "open" | "live" | "ended";
}

/** Everything the rule reads about one thing, and what its row has to hold for it. */
export interface ThingState {
  organisationId: string;
  ownerUserId: string | null;
  managedBy: string | null;
  createdBy: string | null;
  inherits: boolean;
  /** The product puts its id into the column of the parent. */
  parent: ThingRef | null;
  entries: readonly EntryInput[];
  consents: readonly StateConsent[];
  blocked: readonly string[];
  deletedBy: string | null;
  deleted: boolean;
  locked: boolean;
  /** 24m.6: at rest. Only in a type with a `heldColumn`; the kit writes the column. */
  held?: boolean;
}

/** What a product writes for the suite. It runs against a database with `_h1` in its name. */
export interface LeakWorld {
  /** One transaction in the database (or the schema) of this organisation. */
  database(organisationId: string): RunInTransaction;
  /**
   * Once, before everything: empty the two organisations and teach the product's stand-in for
   * the platform who the people, teams, capabilities and keys are.
   */
  prepare(cast: Cast): Promise<void>;
  /**
   * Insert one row of the product, with its parent if `state.parent` names one. `marker` is a
   * text that stands in the row and nowhere else, best the title. The kit writes the access state.
   * A type a function of the kind `company-thing` names is asked for once per organisation: then the
   * kit changes the state of that one row, and asks for a new one only after a function removed it.
   */
  create(type: string, owner: Actor, state: ThingState): Promise<{ id: string; marker: string }>;
  /** Call a function through the door the actor uses in real life. The body parsed, not cut. */
  call(fn: LeakFunction, actor: Actor, params: Record<string, string>): Promise<{ status: number; body: unknown }>;
  /**
   * Valid parameters for this call. For a function on a thing `ref` names it. For `create` and
   * `list` with `inside` it names the parent; without one, and for all other kinds, its id is empty.
   * So it is for `company-thing`: the organisation of the actor says which thing is meant. Leave out
   * what a function names in `raise`: the kit calls it without that parameter and with it.
   */
  params(fn: LeakFunction, ref: ThingRef): Record<string, string>;
  /** An id nobody has, in the form of this type. Default: a random UUID. */
  unknownId?(type: string): string;
  /**
   * Only with the option `derived`: one thing of this name, made from exactly these things in this
   * order. The list can be empty, and it can name a thing of the other organisation: write what is
   * asked for, past the service that would refuse it. Of a type that declares `sources` the kit writes
   * the access state afterwards. `marker` as in `create`; answer the id alone only for a thing that has
   * no title and no content of its own, because then the suite looks for nothing but the id.
   */
  createDerived?(name: string, sources: readonly ThingRef[], organisationId: string): Promise<string | { id: string; marker: string }>;
  /**
   * Erase a source for good, the way the product does it, with everything it does then (the frozen
   * list). The thing lies in the trash, and the things made from it are there already.
   */
  purgeSource?(ref: ThingRef): Promise<void>;
  /**
   * The organisation the product takes for the one that runs the platform: one of the two in
   * `Cast.organisations`, read after `prepare`. Then its Lab admins at the screen pass a function
   * with the role `platform-operator`. Without it that function has to refuse everybody.
   */
  operatorOrganisation?: string;
}

export interface Placed {
  ref: ThingRef;
  /** Empty for a thing the world made without one. */
  marker: string;
  /** The name of the state, for the messages. */
  state: string;
  given: ThingState;
  parent: Placed | null;
  /** 5.4: what it is made from, in this order. */
  sources?: readonly Placed[];
  /** It is made from others and is no type of the registry: no owner, no list, only its sources. */
  listless?: true;
  /** A source that was erased. `frozen`: the list it had then still says who reads what is made from it. */
  erased?: "frozen" | "hides";
}

/** Things made from several things (5.4), by the name the manifest gives them. */
export interface LeakDerived {
  /** Registry type of the sources. */
  from: string;
  /** The product keeps the list of a source that was erased (24x.17). Without it such a thing is hidden. */
  frozen?: true;
}

/** What only the option `derived` asks of the rule, beside `AccessRule`. The module itself fits. */
export interface DerivedRule {
  levelOnAll(sources: ReadonlyArray<{ thing: AccessThing; parent?: AccessThing | null } | null>, orgId: string, caller: Caller): Level | null;
}

/* ------------------------------------------------------------------------------ states */

const user = (id: string) => `user:${id}`;
const { anna, ben, cem, dora } = PEOPLE;

function base(patch: Partial<ThingState>): ThingState {
  return {
    organisationId: ORG1,
    ownerUserId: anna,
    managedBy: null,
    createdBy: patch.ownerUserId === undefined ? anna : patch.ownerUserId,
    inherits: false,
    parent: null,
    entries: [],
    consents: [],
    blocked: [],
    deletedBy: null,
    deleted: false,
    locked: false,
    ...patch,
  };
}

/** What a run of a capability leaves behind (10.4): its own entry, with a consent for its circle. */
function madeBy(
  capability: (typeof CAPABILITIES)[keyof typeof CAPABILITIES],
  shared: EntryInput[],
  circle: readonly string[] = capability.circle,
): ThingState {
  const usedBy = `cap:${capability.id}`;
  return base({
    ownerUserId: capability.owner,
    entries: [{ principal: usedBy, level: "change" }, ...shared],
    consents: [{ usedBy, slotOrKind: "entry", circle, state: "live" }],
  });
}

export const C4_STATE = "made by C4, whose consent does not cover Ben";
export const T2_ONLY = "team T2 only";

/** What a thing at rest (24m.6) contains is at rest with it. */
export const HELD_COMPANY = "at rest, company may change";
export const HELD_PUBLIC = "at rest, with a public entry";

/** A thing that stands alone, in every state of 20.3. `rests`: its type has a `heldColumn`. */
export function topStates(productKey: string, usable: boolean, rests = false): Record<string, ThingState> {
  const change = (principal: string): EntryInput => ({ principal, level: "change" });
  const see = (principal: string): EntryInput => ({ principal, level: "see" });
  const c4 = `cap:${CAPABILITIES.c4.id}`;
  const c2 = `cap:${CAPABILITIES.c2.id}`;
  const company = [change(`org:${ORG1}`)];
  return {
    "private to Anna": base({}),
    "private to Ben": base({ ownerUserId: ben }),
    "team T1": base({ entries: [change(`team:${T1}`)] }),
    [T2_ONLY]: base({ ownerUserId: ben, entries: [change(`team:${T2}`)] }),
    "company, may change": base({ entries: company }),
    "company, may see": base({ ownerUserId: ben, entries: [see(`org:${ORG1}`)] }),
    "Ben by name, may see": base({ entries: [see(user(ben))] }),
    ...(usable ? { "Ben by name, may use": base({ entries: [{ principal: user(ben), level: "use" }] }) } : {}),
    "Ben by name, may change": base({ entries: [change(user(ben))] }),
    "a place of the product admins": base({
      ownerUserId: null,
      managedBy: `group:product-admins:${productKey}:${ORG1}`,
      entries: [see(`org:${ORG1}`)],
    }),
    "in the trash": base({ entries: company, deleted: true, deletedBy: anna }),
    "trashed by Ben, who lost access since": base({ deleted: true, deletedBy: ben }),
    locked: base({ entries: company, locked: true }),
    public: base({ entries: [{ principal: "public", level: usable ? "use" : "see" }] }),
    "made by a run with reach person": madeBy(CAPABILITIES.c1, []),
    "made by a run with reach team": madeBy(CAPABILITIES.c3, [change(`team:${T2}`)]),
    "made by a run with reach organisation": madeBy(CAPABILITIES.c5, company),
    "made by C2": madeBy(CAPABILITIES.c2, []),
    [C4_STATE]: {
      ...madeBy(CAPABILITIES.c4, [], [user(anna)]),
      consents: [
        { usedBy: c4, slotOrKind: "entry", circle: [user(anna)], state: "live" },
        { usedBy: c4, slotOrKind: "entry", circle: [user(ben)], state: "open" },
      ],
    },
    "with a consent that has ended": base({
      consents: [{ usedBy: c2, slotOrKind: "entry", circle: [user(anna)], state: "ended" }],
    }),
    "with Ben blocked": base({ entries: [change(`team:${T1}`)], blocked: [user(ben)] }),
    "company of organisation 2": base({
      organisationId: ORG2,
      ownerUserId: dora,
      entries: [change(`org:${ORG2}`)],
    }),
    "private to Cem in organisation 2": base({ organisationId: ORG2, ownerUserId: cem }),
    ...(rests
      ? {
          [HELD_COMPANY]: base({ entries: company, held: true }),
          [HELD_PUBLIC]: base({ entries: [{ principal: "public", level: usable ? "use" : "see" }], held: true }),
          "at rest, Ben and team T1 may change": base({ entries: [change(user(ben)), change(`team:${T1}`)], held: true }),
          "at rest, made by C2": { ...madeBy(CAPABILITIES.c2, []), held: true },
          "at rest, a place of the product admins": base({
            ownerUserId: null,
            managedBy: `group:product-admins:${productKey}:${ORG1}`,
            entries: company,
            held: true,
          }),
          "at rest, in the trash": base({ entries: company, held: true, deleted: true, deletedBy: ben }),
        }
      : {}),
  };
}

/** The one thing of a company (`company-thing`): nobody owns it, its place holds it. */
export function companyThing(place: string, organisationId: string, level: EntryInput["level"] | null): ThingState {
  return base({
    organisationId,
    ownerUserId: null,
    managedBy: place,
    entries: level === null ? [] : [{ principal: `org:${organisationId}`, level }],
  });
}

/** The states it is asked in, one after the other. The first is the one it rests in. */
export const COMPANY_STATES: ReadonlyArray<[string, EntryInput["level"] | null]> = [
  ["company, may change (the only one)", "change"],
  ["company, may see (the only one)", "see"],
  ["its place only (the only one)", null],
];
export const COMPANY_OF_ORG2 = "company of organisation 2 (the only one)";

/** Is the row still there? A permitted call may have removed the one thing of a company. */
export async function isThere(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef): Promise<boolean> {
  const { table, columns } = typeOf(registry, ref.type);
  return (await tx.query(`SELECT 1 FROM ${quoted(table)} WHERE ${quoted(columns.id)}::text = $1`, [ref.id])).length > 0;
}

/** A contained thing: the state of its parent, and its own access or none. `parentRests`: the type of the parent has a `heldColumn`. */
export function containedStates(
  productKey: string,
  usable: boolean,
  parentRests = false,
): Record<string, { parent: string; own: ThingState | null }> {
  const own = topStates(productKey, usable);
  const inheriting = [
    "private to Anna",
    T2_ONLY,
    "company, may change",
    "company, may see",
    "Ben by name, may see",
    "in the trash",
    "locked",
    "public",
    "made by a run with reach team",
    C4_STATE,
    "company of organisation 2",
    ...(parentRests ? [HELD_COMPANY, HELD_PUBLIC] : []),
  ];
  const separate: Array<[string, string]> = [
    ["private to Anna", "company, may change"],
    ["private to Ben", "company, may change"],
    ["Ben by name, may see", "private to Anna"],
    [T2_ONLY, "company, may see"],
    ["in the trash", "company, may change"],
    ["trashed by Ben, who lost access since", "company, may change"],
    ["locked", "company, may change"],
    ["company, may change", "in the trash"],
    ["company, may change", "locked"],
    ["public", "private to Anna"],
    ["with a consent that has ended", "company, may change"],
    ["private to Cem in organisation 2", "company of organisation 2"],
    ...(parentRests
      ? ([
          ["company, may change", HELD_COMPANY],
          ["Ben by name, may change", HELD_COMPANY],
          ["public", HELD_COMPANY],
        ] satisfies Array<[string, string]>)
      : []),
  ];
  return {
    ...Object.fromEntries(inheriting.map((parent) => [`inherits; parent: ${parent}`, { parent, own: null }])),
    ...Object.fromEntries(
      separate.map(([name, parent]) => [`own access: ${name}; parent: ${parent}`, { parent, own: own[name] as ThingState }]),
    ),
  };
}

/** Two things everybody in the company may change. */
export const ALL_OPEN = "every source open to the company";
export const OPEN_OF_ORG2 = "of organisation 2, its source open to its company";

/** One source: the state it stands in (`topStates`), and whether it is erased afterwards. */
export interface SourceState {
  state: string;
  /** Another thing in the same state as the one before it. */
  second?: true;
  erased?: true;
}

/**
 * Which sources a thing made from several stands on (24h.3, 24x.17). The hidden one stands last and
 * once first, so that a product that asks only one of them is found either way.
 */
export function derivedStates(options: { usable: boolean; rests: boolean; erases: boolean; frozen: boolean }): Record<string, { organisationId: string; sources: SourceState[] }> {
  const { usable, rests, erases, frozen } = options;
  const open: SourceState = { state: "company, may change" };
  const erased = (state: string): SourceState => ({ state, erased: true });
  const of1 = (...sources: SourceState[]) => ({ organisationId: ORG1, sources });
  const of2 = (...sources: SourceState[]) => ({ organisationId: ORG2, sources });
  return {
    [ALL_OPEN]: of1(open, { ...open, second: true }),
    "one source private to Anna": of1(open, { state: "private to Anna" }),
    "one source hidden": of1(open, { state: "private to Ben" }),
    "the first source hidden": of1({ state: "private to Ben" }, open),
    "one source only to see": of1(open, { state: "company, may see" }),
    ...(usable ? { "one source only to use for Ben": of1(open, { state: "Ben by name, may use" }) } : {}),
    "one source of team T1, one for Ben by name": of1({ state: "team T1" }, { state: "Ben by name, may change" }),
    "one source of team T2 only": of1(open, { state: T2_ONLY }),
    "one source in the trash": of1(open, { state: "in the trash" }),
    "one source locked": of1(open, { state: "locked" }),
    ...(rests ? { "one source at rest": of1(open, { state: HELD_COMPANY }) } : {}),
    "no source at all": of1(),
    "one source of another organisation": of1(open, { state: "company of organisation 2" }),
    [OPEN_OF_ORG2]: of2({ state: "company of organisation 2" }),
    ...(erases && !frozen ? { "one source erased": of1(open, erased("company, may change")) } : {}),
    ...(erases && frozen
      ? {
          "one source erased, whose list let the company in": of1(open, erased("company, may change")),
          "one source erased, whose list let the company see": of1(open, erased("company, may see")),
          "one source erased, whose list let only Ben in": of1(open, erased("private to Ben")),
          "its only source erased, whose list let the company in": of1(erased("company, may change")),
          "of organisation 2, its source erased, whose list let only Cem in": of2(erased("private to Cem in organisation 2")),
        }
      : {}),
  };
}

/** The state of a thing that has none of its own. */
export function listless(organisationId: string): ThingState {
  return base({ organisationId, ownerUserId: null });
}

/* ------------------------------------------------------------------- what the rule reads */

export function entriesOf(state: ThingState): AccessEntry[] {
  return state.entries.map((entry) => ({
    ...entry,
    grantedBy: null,
    grantedAt: new Date(0),
    origin: "person" as const,
  }));
}

/** The thing as the rule reads it, from what was written and not from what the product reads back. */
export function thingOf(rule: AccessRule, placed: Placed): AccessThing {
  const { given, ref } = placed;
  const held = given.held === true || placed.parent?.given.held === true;
  return {
    organisationId: given.organisationId,
    type: ref.type,
    id: ref.id,
    ownerUserId: given.ownerUserId,
    managedBy: given.managedBy,
    inherits: given.inherits,
    parentId: given.parent?.id ?? null,
    accessVersion: 2,
    accessKeys: rule.accessKeysOf({ ...given, entries: entriesOf(given), held }),
    deletedAt: given.deleted ? new Date(0) : null,
    deletedBy: given.deletedBy,
    lockedAt: given.locked ? new Date(0) : null,
    purgeAfter: null,
    ...(given.held === true ? { held: true as const } : {}),
    ...(placed.sources === undefined ? {} : { sources: sourcesOf(rule, placed.sources) }),
  };
}

/** The sources as the rule wants them: `null` for one that is gone and left no list. */
export function sourcesOf(rule: AccessRule, sources: readonly Placed[]): Array<{ thing: AccessThing; parent: AccessThing | null } | null> {
  return sources.map((one) =>
    one.erased === "hides" ? null : { thing: thingOf(rule, one), parent: one.parent === null ? null : thingOf(rule, one.parent) },
  );
}

/* --------------------------------------------------------------------------- database */

/** Writes the access state of one row, and replaces what was there. `insideHeld`: its parent is at rest (24m.6). */
export async function storeState(
  tx: SqlExecutor,
  rule: AccessRule,
  registry: AccessRegistry,
  ref: ThingRef,
  state: ThingState,
  insideHeld = false,
): Promise<void> {
  const declared = typeOf(registry, ref.type);
  const { columns, heldColumn } = declared;
  if (state.held === true && heldColumn === undefined) throw new Error(`access-kit: ${ref.type} has no heldColumn, so it cannot be at rest.`);
  const held = state.held === true || insideHeld;
  const now = new Date();
  const values: Array<[string, unknown]> = [
    [columns.ownerUserId, state.ownerUserId],
    [columns.managedBy, state.managedBy],
    [columns.createdBy, state.createdBy],
    [columns.inherits, state.inherits],
    [columns.accessVersion, 2],
    [columns.firstSharedAt, state.entries.length > 0 && !held ? now : null],
    [columns.deletedAt, state.deleted ? now : null],
    [columns.deletedBy, state.deletedBy],
    [columns.lockedAt, state.locked ? now : null],
    [columns.accessKeys, rule.accessKeysOf({ ...state, entries: entriesOf(state), held })],
  ];
  if (heldColumn !== undefined) values.push([heldColumn, state.held === true ? "leak-suite" : null]);
  const updated = await tx.query(
    `UPDATE ${quoted(declared.table)} SET ${values.map(([name], index) => `${quoted(name)} = $${index + 2}`).join(", ")}
      WHERE ${quoted(columns.id)}::text = $1 RETURNING 1`,
    [ref.id, ...values.map(([, value]) => value)],
  );
  if (updated.length !== 1) throw new Error(`access-kit: world.create gave an id of ${ref.type} that has no row.`);

  const at = [ref.organisationId, ref.type, ref.id];
  for (const table of ["access_entries", "access_consents", "access_blocked"]) {
    await tx.query(`DELETE FROM ${table} WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3`, at);
  }
  for (const entry of state.entries) {
    await tx.query(
      `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level) VALUES ($1, $2, $3, $4, $5)`,
      [...at, entry.principal, entry.level],
    );
  }
  for (const consent of state.consents) {
    await tx.query(
      `INSERT INTO access_consents
         (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, origin, given_at, ended_at, end_reason)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::text[], 'system', $8::timestamptz, $9::timestamptz, $10)`,
      [
        crypto.randomUUID(),
        ...at,
        consent.usedBy,
        consent.slotOrKind,
        [...consent.circle].sort(),
        consent.state === "open" ? null : now,
        consent.state === "ended" ? now : null,
        consent.state === "ended" ? "owner" : null,
      ],
    );
  }
  for (const principal of state.blocked) {
    await tx.query(
      `INSERT INTO access_blocked (organisation_id, object_type, object_id, principal) VALUES ($1, $2, $3, $4)`,
      [...at, principal],
    );
  }
}

/** Rows of registry types that stand in one of the two organisations before the suite begins. */
export async function leftovers(tx: SqlExecutor, registry: AccessRegistry, organisationId: string): Promise<string[]> {
  const found: string[] = [];
  for (const [type, declared] of Object.entries(registry.types)) {
    const { organisationId: column } = declared.columns;
    const rows = await tx.query(
      `SELECT 1 FROM ${quoted(declared.table)}${column === null ? "" : ` WHERE ${quoted(column)}::text = $1`} LIMIT 1`,
      column === null ? [] : [organisationId],
    );
    if (rows.length > 0) found.push(type);
  }
  return found;
}

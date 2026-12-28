/**
 * The leak suite (SPEC-access-core 20.3): every function of a product's manifest, asked by every
 * actor for a thing in every state. The expected answer is computed with `levelOf` from what the
 * suite wrote, and compared with what the product says.
 *
 * `runLeakSuite` gives the list of leaks; `defineLeakSuite` puts them into the product's test
 * runner. Neither knows a test framework, a database driver or a web framework.
 */
import {
  CALLING_PRODUCT,
  CAPABILITIES,
  FULL_NAMES,
  ORG1,
  ORG2,
  PEOPLE,
  callerOf,
  leakActors,
  leakCast,
  type Actor,
  type Cast,
  type MachineKind,
  type PersonName,
} from "./actors";
import {
  askedAbout,
  assertTestDatabase,
  stepOf,
  typeOf,
  unknownWord,
  type AccessAlso,
  type AccessRaise,
  type AccessRegistry,
  type AccessRequirement,
  type AccessRule,
  type AccessStep,
  type Caller,
  type LabPrincipals,
  type LeakFunction,
  type Level,
  type Manifest,
  type MinLevel,
  type ScopeFallback,
  type StoredLevel,
  type ThingRef,
} from "./rule";
import {
  ALL_OPEN,
  C4_STATE,
  COMPANY_OF_ORG2,
  COMPANY_STATES,
  OPEN_OF_ORG2,
  T2_ONLY,
  companyThing,
  containedStates,
  derivedStates,
  entriesOf,
  isThere,
  leftovers,
  listless,
  sourcesOf,
  storeState,
  thingOf,
  topStates,
  type DerivedRule,
  type LeakDerived,
  type LeakWorld,
  type Placed,
  type SourceState,
  type ThingState,
} from "./world";

/** The bullets of 20.3, and `setup` for a suite that could not do its work. */
export const LEAK_CHECKS = {
  setup: "the suite can do its work",
  level: "too low a level is refused, the right level passes",
  unknown: "a refusal by id answers like an unknown id",
  foreign: "nothing of a foreign thing appears in an answer",
  count: "a count equals the things the caller sees",
  set: "list, search, count and single view name the same set",
  keys: "no answer holds access keys",
  runs: "a scheduled run sees the things of its team only when its owner is in it",
  consent: "a capability gives nothing until the owner agrees, and nothing after she ends it",
  scope: "a reading scope is refused on every writing function",
  organisations: "a person in two organisations sees one at a time",
} as const;
export type LeakCheck = keyof typeof LEAK_CHECKS;

export interface Leak {
  check: LeakCheck;
  /** The function, or `null` for the suite itself. */
  fn: string | null;
  /** One readable sentence with the actor, the state and both answers. Never the content of a thing. */
  message: string;
}

export interface TestRunner {
  describe(name: string, body: () => void): unknown;
  it(name: string, test: () => Promise<void>, timeout?: number): unknown;
}

export interface LeakSuiteOptions {
  manifest: Manifest;
  registry: AccessRegistry;
  /** Route files outside the manifest, from `src/server/access-exclusions.ts`, with their reasons. */
  exclusions?: Readonly<Record<string, string>>;
  world: LeakWorld;
  skip?: ReadonlyArray<{ fn: string; reason: string }>;
  /** `import * as rule from "<the product's copy of platform-client>/core/access-list"`. */
  rule: AccessRule & Partial<DerivedRule>;
  /**
   * Things made from several things (5.4), by the name the manifest uses: a report over several
   * products. A name outside the registry has no owner and no list, and its level is the lowest on all
   * sources, at most `change`. A type that declares `sources` has to be named here too: it is judged by
   * its own list and its sources. The world makes them in `createDerived`.
   */
  derived?: Readonly<Record<string, LeakDerived>>;
  /** The groups the product computes itself, as it hands them to `principalsOf`. */
  labPrincipals?: LabPrincipals;
  adminLikeGroups?: readonly string[];
  /** Said by a product that gives it to `runPrincipals`: its services see the things of the company. */
  oldSightWithoutPerson?: boolean;
  /** Machine kinds this product lets in nowhere, with the reason. Then every call has to be refused. */
  refuses?: Partial<Record<MachineKind, string>>;
  /**
   * What the product lets a classic on-behalf token do, which carries no scopes: the same value it
   * gives `scopesFromClaims` of `doors`. Without it such a token is expected to be limited by none.
   */
  fallback?: ScopeFallback;
  /**
   * Every word the key form of the product offers, the old `*` included. A door can open for a word that
   * no function names. The personal and the company key that may do everything then carry it, so what it
   * opens is found. The kit cannot know the form: compare the two in a test of the product.
   */
  keyScopes?: readonly string[];
  /** Functions that work on the trash: listing it, restoring, purging. */
  trash?: readonly string[];
  /** For a list whose answer the suite cannot read by itself: a count under another name, a CSV file. */
  read?: Readonly<Record<string, (body: unknown) => { ids?: readonly string[]; count?: number }>>;
  /** Calls at the same time while only reading. Default 8. */
  parallel?: number;
  /**
   * Takes the one line of a product without any type: how many functions were called, and which not.
   * Default: `console.info`.
   */
  log?: (line: string) => void;
  /** Where the tests go. Default: the global `describe` and `it` of the runner. */
  runner?: TestRunner;
}

const REASON_MIN = 10;
const RANK: Readonly<Record<Level, number>> = { see: 1, use: 2, change: 3, owner: 4 };
const NEEDED: Readonly<Record<MinLevel, number>> = { see: 1, use: 2, change: 3, own: 4 };
const NO_DOOR = [401, 403, 404];

interface Answer {
  status: number;
  body: unknown;
  text: string;
}
/**
 * `no step`: the level would do. `hidden`: like an unknown id. `closed`: refused before anything is
 * looked up. `erased`: he may read it, but nothing over an erased source goes out (24x.17).
 */
type Expected = "passes" | "too low" | "no step" | "hidden" | "closed" | "erased";
type Asked = LeakFunction & { access: AccessRequirement };
type ThingAccess = Extract<AccessRequirement, { kind: "thing" }>;
type CompanyAccess = Extract<AccessRequirement, { kind: "company-thing" }>;

/** The ways to call a function on a thing: as it is, and with each parameter that raises the level. */
const waysOf = (access: ThingAccess): Array<AccessRaise | undefined> => [undefined, ...(access.raise ?? [])];

const said = (step: AccessStep): string => `the step (${step.needs}${step.group === undefined ? "" : ` ${step.group}`})`;

const passes = (answer: Answer) => answer.status >= 200 && answer.status < 300;
const same = (a: Answer, b: Answer) => a.status === b.status && a.text === b.text;

/** Does this function change something, so that a permitted call needs a thing of its own? */
function writes(fn: LeakFunction, access: AccessRequirement): boolean {
  if (fn.humanOnly === true || (fn.effects ?? []).length > 0 || access.kind === "create") return true;
  const onThing = access.kind === "thing" || access.kind === "company-thing";
  if (onThing && (access.level === "change" || access.level === "own")) return true;
  const rest = fn.rest as { method?: unknown } | undefined;
  const method = typeof rest?.method === "string" ? rest.method : null;
  // Without a REST door nothing says that a function with level `use` only reads.
  if (method === null) return onThing && access.level === "use";
  if (method === "GET") return false;
  return !(method === "POST" && (access.kind === "list" || (onThing && access.level === "see")));
}

/** A scheduled job: only a key of the company may start it (`trigger: "worker"` of `doors`). */
const isJob = (fn: LeakFunction): boolean => fn.trigger === "worker";

const isReading = (scope: string) => scope === "read" || scope.endsWith(":read");

/** Does the machine lack a scope word? An area word stands in for `read` and `write` of its area. */
function lacksScope(actor: Actor, fn: LeakFunction): boolean {
  const granted = actor.scopes;
  if (granted === null || granted.includes("*")) return false;
  return fn.scopes.some(
    (scope) =>
      !granted.includes(scope) &&
      !(fn.area !== undefined && (scope === "read" || scope === "write") && granted.includes(`${fn.area}:${scope}`)),
  );
}

export async function runLeakSuite(options: LeakSuiteOptions): Promise<Leak[]> {
  const suite = new Suite(options);
  await suite.run();
  return suite.leaks;
}

/** Registers one test per check and one per function in the runner of the product. */
export function defineLeakSuite(options: LeakSuiteOptions): void {
  const runner = options.runner ?? (globalThis as unknown as TestRunner);
  if (typeof runner.describe !== "function" || typeof runner.it !== "function") {
    throw new Error("access-kit: no describe and it. Hand them over as `runner`.");
  }
  let started: Promise<Leak[]> | null = null;
  const leaks = () => (started ??= runLeakSuite(options));
  const none = async (mine: (leak: Leak) => boolean) => {
    const found = (await leaks()).filter(mine);
    if (found.length > 0) {
      const shown = found.slice(0, 20).map((leak) => `- ${leak.message}`);
      throw new Error(
        `${found.length} leak(s):\n${shown.join("\n")}${found.length > 20 ? `\n… and ${found.length - 20} more` : ""}`,
      );
    }
  };
  runner.describe("leak suite", () => {
    for (const [check, name] of Object.entries(LEAK_CHECKS)) {
      runner.it(name, () => none((leak) => leak.check === check), 300_000);
    }
    for (const id of Object.keys(options.manifest)) {
      const skipped = options.skip?.find((one) => one.fn === id);
      const name = skipped === undefined ? id : `${id} (left out: ${skipped.reason})`;
      runner.it(name, () => none((leak) => leak.fn === id), 300_000);
    }
  });
}

class Suite {
  readonly leaks: Leak[] = [];
  private readonly things: Placed[] = [];
  /** Sources that are gone. Nobody asks for them, but what they held may still stand in an answer. */
  private readonly erased: Placed[] = [];
  private readonly derived: ReadonlyMap<string, LeakDerived>;
  private readonly actors: Actor[];
  private readonly cast: Cast;
  private readonly functions: Asked[];
  /** Types a company has one thing of (`company-thing`), and those things: organisation 1, then 2. */
  private readonly single: ReadonlySet<string>;
  private readonly ones = new Map<string, [Placed, Placed]>();
  private readonly called = new Set<string>();
  private readonly callers = new Map<string, Caller | null>();
  private readonly unknown = new Map<string, Promise<Answer>>();
  private readonly lists = new Map<string, Array<{ fn: string; ids: string[] }>>();

  constructor(private readonly options: LeakSuiteOptions) {
    const { manifest, registry } = options;
    this.derived = new Map(Object.entries(options.derived ?? {}));
    const left = new Set((options.skip ?? []).map((one) => one.fn));
    this.functions = Object.entries(manifest)
      .filter(([id, entry]) => entry.access !== undefined && unknownWord(entry.access) === null && !left.has(id))
      .map(([id, entry]) => ({ ...entry, id, access: entry.access as AccessRequirement }));
    // Also from a function that is left out: the table holds one row per organisation either way.
    this.single = new Set(
      Object.values(manifest).flatMap(({ access }) => (access?.kind === "company-thing" ? [access.type] : [])),
    );
    const words = [...new Set(Object.values(manifest).flatMap((entry) => entry.scopes))].sort();
    const jobs = Object.values(manifest).filter((entry) => entry.trigger === "worker");
    const scopes = {
      allScopes: words,
      readScopes: words.filter(isReading),
      ...(jobs.length === 0 ? {} : { workerScopes: [...new Set(jobs.flatMap((entry) => entry.scopes))].sort() }),
      ...(options.keyScopes === undefined ? {} : { keyScopes: options.keyScopes }),
    };
    this.cast = leakCast(scopes);
    this.actors = leakActors({
      ...scopes,
      productKey: registry.productKey,
      thingType: Object.keys(registry.types)[0] ?? "thing",
      fallback: options.fallback,
    });
  }

  private report(check: LeakCheck, fn: string | null, message: string): void {
    this.leaks.push({ check, fn, message: fn === null ? message : `${fn}: ${message}` });
  }

  async run(): Promise<void> {
    this.checkOptions();
    const { world, registry } = this.options;
    for (const organisationId of [ORG1, ORG2]) await world.database(organisationId)((tx) => assertTestDatabase(tx));
    await world.prepare(this.cast);
    for (const organisationId of [ORG1, ORG2]) {
      const rest = await world.database(organisationId)((tx) => leftovers(tx, registry, organisationId));
      if (rest.length > 0) {
        this.report("setup", null, `world.prepare left rows of ${rest.join(", ")} in the organisations of the suite.`);
        return;
      }
    }
    await this.placeAll();
    await this.renewCallers();
    this.checkSteps();

    const reading = this.functions.filter((fn) => !writes(fn, fn.access));
    const writing = this.functions.filter((fn) => writes(fn, fn.access));
    for (const fn of reading) await this.inEachState(fn, () => this.readOne(fn));
    this.compareSets();
    this.checkRuns();
    for (const fn of writing) await this.inEachState(fn, () => this.refuseOne(fn));
    await this.consentChanges(reading);
    for (const fn of writing) {
      await this.passOne(fn);
      await this.rest();
    }
    if (Object.keys(registry.types).length === 0) this.sayCalled();
  }

  /** Without a type the suite has little to do. It says how little, so that green is not read as more. */
  private sayCalled(): void {
    if (this.called.size === 0) {
      this.report("setup", null, "no function was called, so nothing was tested.");
      return;
    }
    const not = this.functions.map((fn) => fn.id).filter((id) => !this.called.has(id));
    const log = this.options.log ?? ((line: string) => console.info(line));
    log(
      `[leak-suite] no type has a list: ${this.called.size} of ${this.functions.length} functions were called.` +
        (not.length === 0 ? "" : ` Not called: ${not.join(", ")}.`),
    );
  }

  /* ------------------------------------------------------------------------- setting up */

  private checkOptions(): void {
    const { manifest, registry, skip = [], trash = [], read = {}, refuses = {}, exclusions = {} } = this.options;
    for (const [type, declared] of Object.entries(registry.types)) {
      if (declared.sources === undefined || this.derived.has(type)) continue;
      throw new Error(
        `access-kit: the leak suite cannot judge "${type}", which is made from sources: it knows no level on the sources. ` +
          "Name it in `derived`, or hand in a registry without this type, leave its functions out with `skip`, and test them in the product.",
      );
    }
    this.checkDerived();
    for (const type of this.single) {
      const { parent } = typeOf(registry, type);
      if (parent?.required !== true) continue;
      throw new Error(
        `access-kit: a company has one "${type}", but by the registry it always lies in a ${parent.type}. The kind company-thing does not fit.`,
      );
    }
    for (const { fn, reason } of skip) {
      if (manifest[fn] === undefined) this.report("setup", null, `skip names "${fn}", which is no function.`);
      if (reason.trim().length < REASON_MIN) this.report("setup", fn, "is left out without a reason.");
    }
    for (const [file, reason] of Object.entries(exclusions)) {
      if (reason.trim().length < REASON_MIN) this.report("setup", null, `the exclusion ${file} has no reason.`);
    }
    for (const [kind, reason] of Object.entries(refuses)) {
      if ((reason ?? "").trim().length < REASON_MIN) this.report("setup", null, `refuses.${kind} has no reason.`);
    }
    for (const id of [...trash, ...Object.keys(read)]) {
      if (manifest[id] === undefined) this.report("setup", null, `"${id}" is named in the options, but is no function.`);
    }
    for (const [id, entry] of Object.entries(manifest)) {
      const { access } = entry;
      if (access === undefined) {
        if (!skip.some((one) => one.fn === id)) this.report("setup", id, "has no `access`, so nothing is known about it.");
        continue;
      }
      if (skip.some((one) => one.fn === id)) continue;
      const strange = unknownWord(access);
      if (strange !== null) {
        this.report("setup", id, `uses ${strange}, which this copy of the leak suite does not know. Take the newer access-kit beside the newer doors.`);
        continue;
      }
      const named = "type" in access ? [access.type] : [];
      const about = askedAbout(access);
      const also = access.kind === "thing" ? (access.also ?? []) : about === null ? [] : [about];
      for (const type of [...named, ...also.map((one) => one.type)]) if (!this.derived.has(type)) typeOf(registry, type);
      if (access.kind === "thing" && access.level === "own" && this.isListless(access.type)) {
        this.report("setup", id, `asks for the owner of a ${access.type}, which nobody owns.`);
      }
      const onTrash = about?.type ?? ("type" in access ? access.type : "");
      if (trash.includes(id) && this.isListless(onTrash)) {
        this.report("setup", id, `works on the trash, but a ${onTrash} is never in one.`);
      }
      const madeOf = (type: string, of: string) => this.derived.get(type)?.from === of;
      if (access.kind === "list" && about !== null && !madeOf(access.type, about.type) && !madeOf(about.type, access.type) && (this.isListless(access.type) || typeOf(registry, access.type).parent?.type !== about.type)) {
        this.report("setup", id, `lists ${access.type} inside ${about.type}, but by the registry no ${access.type} lies in one.`);
      }
    }
  }

  /** Is it made from others and no type of the registry? */
  private isListless(type: string): boolean {
    return this.derived.has(type) && !Object.prototype.hasOwnProperty.call(this.options.registry.types, type);
  }

  /** What the option `derived` promises, before anything is written. */
  private checkDerived(): void {
    const { manifest, registry, rule, world } = this.options;
    const wrong = (text: string) => new Error(`access-kit: ${text}`);
    for (const [name, { from, frozen }] of this.derived) {
      const source = typeOf(registry, from);
      if (source.sources !== undefined) throw wrong(`the sources of "${name}" are made from others themselves. The suite judges one step only.`);
      if (this.single.has(from)) throw wrong(`"${name}" cannot be made from several things: by the manifest a company has only one "${from}".`);
      if (world.createDerived === undefined) throw wrong(`world.createDerived is missing, so there is no "${name}" to ask for.`);
      if (frozen === true && world.purgeSource === undefined) throw wrong(`world.purgeSource is missing, so the frozen list of "${name}" cannot be tested.`);
      if (this.isListless(name)) {
        if (rule.levelOnAll === undefined) throw wrong("the rule handed in has no levelOnAll. Hand in the whole module of the access lists.");
      } else {
        const own = typeOf(registry, name);
        if (own.sources === undefined) throw wrong(`derived names "${name}", which has a list of its own and declares no sources.`);
        if (this.single.has(name) || own.parent?.required === true) throw wrong(`"${name}" always lies in another thing or is the only one of its company. The suite cannot place it.`);
        if (frozen === true) throw wrong(`frozen does not fit "${name}": a type that declares sources has no place for the list of one that is gone.`);
      }
      const used = Object.values(manifest).some(
        ({ access }) => access !== undefined && (("type" in access && access.type === name) || askedAbout(access)?.type === name),
      );
      if (!used) this.report("setup", null, `derived names "${name}", but no function asks for one.`);
    }
  }

  /** What the world says about the operator, and a step nobody could ever pass. Both would be green for nothing. */
  private checkSteps(): void {
    const operator = this.options.world.operatorOrganisation;
    if (operator !== undefined && operator !== ORG1 && operator !== ORG2) {
      this.report("setup", null, "world.operatorOrganisation is none of the two organisations of the suite.");
    }
    for (const fn of this.functions) {
      const step = stepOf(fn.access);
      if (step === null || isJob(fn) || this.holder(fn) !== undefined) continue;
      const how = step.needs === "lab-group" ? " Give it to one of them in `labPrincipals`." : "";
      this.report("setup", fn.id, `asks for ${said(step)}, which nobody of the suite has at the screen.${how}`);
    }
  }

  /** The two things of a type a company has one of. Placed once, whoever asks first. */
  private async onlyOnes(type: string): Promise<[Placed, Placed]> {
    const known = this.ones.get(type);
    if (known !== undefined) return known;
    const { rule, registry } = this.options;
    const [state, level] = COMPANY_STATES[0] as (typeof COMPANY_STATES)[number];
    const made: [Placed, Placed] = [
      await this.place(type, state, companyThing(rule.placeOf(registry, ORG1), ORG1, level), null),
      await this.place(type, COMPANY_OF_ORG2, companyThing(rule.placeOf(registry, ORG2), ORG2, "change"), null),
    ];
    this.ones.set(type, made);
    this.things.push(...made);
    return made;
  }

  /** Gives the one thing of the company another state, and a new row where a call has removed it. */
  private async restate(type: string, state: string, given: ThingState): Promise<Placed> {
    const [placed] = await this.onlyOnes(type);
    const { world, rule, registry } = this.options;
    const database = world.database(ORG1);
    if (await database((tx) => isThere(tx, registry, placed.ref))) {
      Object.assign(placed, { state, given: { ...given, parent: null } });
      await database((tx) => storeState(tx, rule, registry, placed.ref, placed.given));
    } else {
      Object.assign(placed, await this.place(type, state, given, null));
    }
    return placed;
  }

  private async restateCompany(type: string, state: string, level: (typeof COMPANY_STATES)[number][1]): Promise<Placed> {
    const { rule, registry } = this.options;
    return this.restate(type, state, companyThing(rule.placeOf(registry, ORG1), ORG1, level));
  }

  /** Every such thing back in the state it rests in. */
  private async rest(): Promise<void> {
    const [state, level] = COMPANY_STATES[0] as (typeof COMPANY_STATES)[number];
    for (const type of this.ones.keys()) await this.restateCompany(type, state, level);
  }

  /**
   * There is one row, so its states come one after the other: a function that is about such a type
   * does its work once in each. Every other function does it once.
   */
  private async inEachState(fn: Asked, work: () => Promise<void>): Promise<void> {
    const { access } = fn;
    const about = "type" in access ? [access.type, askedAbout(access)?.type ?? ""] : [];
    const type = about.find((one) => this.single.has(one));
    if (type === undefined) return work();
    for (const [state, level] of COMPANY_STATES) {
      await this.restateCompany(type, state, level);
      await work();
    }
    await this.rest();
  }

  private async placeAll(): Promise<void> {
    const { registry } = this.options;
    for (const [type, declared] of Object.entries(registry.types)) {
      if (this.single.has(type)) {
        await this.onlyOnes(type);
        continue;
      }
      if (this.derived.has(type)) continue;
      const states = topStates(registry.productKey, declared.usable, declared.heldColumn !== undefined);
      const { parent } = declared;
      if (parent === undefined || !parent.required) {
        for (const [name, state] of Object.entries(states)) this.things.push(await this.place(type, name, state, null));
      }
      if (parent === undefined) continue;
      const over = typeOf(registry, parent.type);
      const rests = over.heldColumn !== undefined;
      const above = topStates(registry.productKey, over.usable, rests);
      const parents = new Map<string, Placed>();
      const onlyOnes = this.single.has(parent.type);
      if (onlyOnes) {
        const [first, second] = await this.onlyOnes(parent.type);
        parents.set("company, may change", first).set("company of organisation 2", second);
      }
      for (const [name, one] of Object.entries(containedStates(registry.productKey, declared.usable, rests))) {
        let parentThing = parents.get(one.parent);
        // A company has one parent of this type: the states that need another one do not exist there.
        if (parentThing === undefined && onlyOnes) continue;
        if (parentThing === undefined) {
          parentThing = await this.place(parent.type, `${one.parent} (parent of ${type})`, above[one.parent] as ThingState, null);
          parents.set(one.parent, parentThing);
          this.things.push(parentThing);
        }
        this.things.push(await this.place(type, name, one.own ?? this.inheriting(parentThing), parentThing));
      }
    }
    for (const name of this.derived.keys()) await this.placeDerived(name);
  }

  private async placeDerived(name: string): Promise<void> {
    const { registry, world } = this.options;
    const { from, frozen } = this.derived.get(name) as LeakDerived;
    const source = typeOf(registry, from);
    const states = derivedStates({
      usable: source.usable,
      rests: source.heldColumn !== undefined,
      erases: world.purgeSource !== undefined,
      frozen: frozen === true,
    });
    const own = this.isListless(name) ? undefined : typeOf(registry, name);
    const mine = own === undefined ? {} : topStates(registry.productKey, own.usable, own.heldColumn !== undefined);
    // Every state of the sources, below a list of its own that would let the whole company in.
    for (const [state, { organisationId, sources }] of Object.entries(states)) {
      const given = own === undefined ? listless(organisationId) : mine[organisationId === ORG2 ? "company of organisation 2" : "company, may change"];
      const placed: Placed[] = [];
      for (const one of sources) placed.push(await this.sourceIn(from, one));
      const made = await this.makeFrom(name, state, given as ThingState, placed);
      const gone: Placed[] = [];
      for (const [index, one] of sources.entries()) {
        if (one.erased === true && (await this.erase(placed[index] as Placed, frozen === true))) gone.push(placed[index] as Placed);
      }
      this.erased.push(...gone);
      if (gone.length === sources.filter((one) => one.erased === true).length) this.things.push(made);
    }
    // And every state of its own list, above sources everybody in the company may change.
    for (const [state, given] of Object.entries(mine)) {
      // Such a type is never public (24h.3), and the registry takes no such entry.
      if (given.entries.some((entry) => entry.principal === "public")) continue;
      const open = await this.sourceIn(from, { state: given.organisationId === ORG2 ? "company of organisation 2" : "company, may change" });
      this.things.push(await this.makeFrom(name, state, given, [open]));
    }
  }

  /** A thing in this state to make others from. One that is erased later belongs to nobody else. */
  private async sourceIn(type: string, { state, second, erased }: SourceState): Promise<Placed> {
    const { registry } = this.options;
    const label = `${state}${second === true ? " (a second one)" : ""}${erased === true ? " (erased later)" : ""}`;
    const known = erased === true ? undefined : this.things.find((one) => one.ref.type === type && one.state === label);
    if (known !== undefined) return known;
    const declared = typeOf(registry, type);
    const given = topStates(registry.productKey, declared.usable, declared.heldColumn !== undefined)[state] as ThingState;
    const above = declared.parent?.required === true ? await this.roomIn(declared.parent.type, given.organisationId) : null;
    const placed = await this.place(type, label, given, above);
    if (erased !== true) this.things.push(placed);
    return placed;
  }

  /** A container that hides nothing, for a source that cannot stand alone. */
  private async roomIn(type: string, organisationId: string): Promise<Placed> {
    if (this.single.has(type)) return (await this.onlyOnes(type))[organisationId === ORG2 ? 1 : 0];
    if (typeOf(this.options.registry, type).parent?.required === true) {
      throw new Error(`access-kit: ${type} cannot stand alone, so nothing can be made from what lies in it.`);
    }
    return this.sourceIn(type, { state: organisationId === ORG2 ? "company of organisation 2" : "company, may change" });
  }

  private async makeFrom(name: string, state: string, given: ThingState, sources: readonly Placed[]): Promise<Placed> {
    const { world, rule, registry } = this.options;
    const { organisationId } = given;
    const made = await world.createDerived?.(name, sources.map((one) => one.ref), organisationId);
    if (made === undefined) throw new Error(`access-kit: world.createDerived made no ${name}.`);
    const { id, marker } = typeof made === "string" ? { id: made, marker: "" } : made;
    if (typeof made !== "string" && marker.length < 8) throw new Error(`access-kit: the marker of a ${name} is too short to be found in an answer.`);
    const ref: ThingRef = { type: name, id, organisationId };
    const none = this.isListless(name);
    if (!none) await world.database(organisationId)((tx) => storeState(tx, rule, registry, ref, given));
    return { ref, marker, state, given, parent: null, sources, ...(none ? { listless: true as const } : {}) };
  }

  /** Into the trash, and from there for good. From then on only the list it had says something. */
  private async erase(placed: Placed, frozen: boolean): Promise<boolean> {
    const { world, rule, registry } = this.options;
    const { ref, given } = placed;
    const database = world.database(ref.organisationId);
    await database((tx) => storeState(tx, rule, registry, ref, { ...given, deleted: true, deletedBy: given.ownerUserId }));
    await world.purgeSource?.(ref);
    if (await database((tx) => isThere(tx, registry, ref))) {
      const says = `world.purgeSource left the row of a ${ref.type}, so nothing over an erased source was tested.`;
      if (!this.leaks.some((leak) => leak.message === says)) this.report("setup", null, says);
      return false;
    }
    Object.assign(placed, { erased: frozen ? "frozen" : "hides", parent: null, given: { ...given, parent: null } });
    return true;
  }

  private inheriting(parent: Placed): ThingState {
    return {
      ...parent.given,
      ownerUserId: null,
      managedBy: null,
      inherits: true,
      entries: [],
      consents: [],
      blocked: [],
      deleted: false,
      deletedBy: null,
      locked: false,
      held: false,
    };
  }

  private async place(type: string, state: string, given: ThingState, parent: Placed | null): Promise<Placed> {
    const { world, rule, registry } = this.options;
    const full: ThingState = { ...given, parent: parent?.ref ?? null };
    const here = this.actors.filter((actor) => actor.organisationId === given.organisationId);
    const owner =
      here.find((actor) => actor.userId === (given.ownerUserId ?? given.createdBy)) ?? here[0] ?? (this.actors[0] as Actor);
    const { id, marker } = await world.create(type, owner, full);
    if (marker.length < 8) throw new Error(`access-kit: the marker of a ${type} is too short to be found in an answer.`);
    const ref: ThingRef = { type, id, organisationId: given.organisationId };
    await world.database(given.organisationId)((tx) => storeState(tx, rule, registry, ref, full, parent?.given.held));
    return { ref, marker, state, given: full, parent };
  }

  /** The callers as they are now. A consent that changed gives other principals. */
  private async renewCallers(): Promise<void> {
    const { rule, registry, world, labPrincipals, adminLikeGroups, oldSightWithoutPerson } = this.options;
    for (const actor of this.actors) {
      this.callers.set(
        actor.name,
        await callerOf(rule, this.cast, actor, {
          productKey: registry.productKey,
          groupsWithoutPerson: registry.groupsWithoutPerson,
          labPrincipals,
          adminLikeGroups,
          oldSightWithoutPerson,
          coveredCapability: async (organisationId, capabilityId, starter) =>
            // Without a type there is no consent that could fail to cover him, and perhaps no table.
            Object.keys(registry.types).length === 0 ||
            world.database(organisationId)((tx) =>
              rule.coveredCapability(tx, registry, organisationId, capabilityId, starter),
            ),
        }),
      );
    }
  }

  /* ----------------------------------------------------------------------- the expectation */

  /** `null` for nobody, for somebody without the product, and for a kind the product refuses. */
  private caller(actor: Actor): Caller | null {
    if (actor.machine !== null && this.options.refuses?.[actor.machine] !== undefined) return null;
    const caller = this.callers.get(actor.name) ?? null;
    return caller === null || caller.principals.length === 0 ? null : caller;
  }

  private level(actor: Actor, placed: Placed): Level | null {
    const caller = this.caller(actor);
    if (caller === null || placed.erased === "hides") return null;
    const { rule } = this.options;
    if (placed.listless === true) {
      if (placed.ref.organisationId !== actor.organisationId) return null;
      const lowest = rule.levelOnAll?.(sourcesOf(rule, placed.sources ?? []), actor.organisationId, caller) ?? null;
      // Who owns every source still owns nothing that is made from them.
      return lowest === "owner" ? "change" : lowest;
    }
    const parent = placed.parent === null ? null : thingOf(rule, placed.parent);
    return rule.levelOf(thingOf(rule, placed), actor.organisationId, caller, parent);
  }

  private inTrash(actor: Actor, placed: Placed): boolean {
    const caller = this.caller(actor);
    if (caller === null || placed.listless === true) return false;
    const { rule } = this.options;
    const parent = placed.parent === null ? null : thingOf(rule, placed.parent);
    return rule.inTrashView(thingOf(rule, placed), actor.organisationId, caller, parent);
  }

  private isPublic(placed: Placed, level: "see" | "use"): boolean {
    if (placed.listless === true) return false;
    const { rule } = this.options;
    const parent = placed.parent === null ? null : thingOf(rule, placed.parent);
    const entries = entriesOf(placed.given.inherits && placed.parent !== null ? placed.parent.given : placed.given);
    return rule.isPublic(thingOf(rule, placed), entries, level, parent);
  }

  private closed(fn: LeakFunction, actor: Actor): boolean {
    // A scheduled job is for a key of the company, whatever else the others may do.
    if (isJob(fn) && actor.machine !== "worker-key" && actor.machine !== "company-key") return true;
    const human = fn.humanOnly === true || (fn.access !== undefined && stepOf(fn.access)?.present === true);
    return lacksScope(actor, fn) || (human && this.caller(actor)?.humanPresent !== true);
  }

  private carries(actor: Actor, group: string): boolean {
    return this.caller(actor)?.principals.some((principal) => principal.startsWith(`group:${group}:`)) === true;
  }

  private hasRole(actor: Actor, needs: Extract<AccessRequirement, { kind: "role" }>["needs"], group = ""): boolean {
    switch (needs) {
      case "org-admin":
        return this.carries(actor, "org-admins");
      case "product-admin":
        return this.carries(actor, "product-admins");
      case "team-manager":
        return this.carries(actor, "team-managers");
      case "lab-group":
        return this.carries(actor, `${this.options.registry.productKey}:${group}`);
      case "platform-operator":
        return this.atScreen(actor) && actor.organisationId === this.options.world.operatorOrganisation && this.carries(actor, "product-admins");
    }
  }

  private atScreen(actor: Actor): boolean {
    return actor.signIn.kind === "session" && this.caller(actor)?.humanPresent === true;
  }

  /** Does he have what the function asks for on top of the level? Without a thing nobody is its owner. */
  private hasStep(fn: LeakFunction, actor: Actor, placed: Placed | null): boolean {
    const step = fn.access === undefined ? null : stepOf(fn.access);
    if (step === null) return true;
    if (step.present === true && !this.atScreen(actor)) return false;
    switch (step.needs) {
      case "owner-or-product-admin":
        return this.hasRole(actor, "product-admin") || (placed !== null && this.owns(actor, placed));
      case "publish-right":
        // 3.3: publishing is for a present person, whatever right stands behind a chat or a key.
        return this.atScreen(actor) && this.mayPublish(actor);
      default:
        return this.hasRole(actor, step.needs, step.group);
    }
  }

  private mayPublish(actor: Actor): boolean {
    const contexts = this.cast.persons.find((person) => person.userId === actor.userId)?.contexts ?? [];
    return contexts.some((context) => context.organisationId === actor.organisationId && context.mayPublish === true);
  }

  /** By the rule, also of a thing in the trash, where nobody has a level. */
  private owns(actor: Actor, placed: Placed): boolean {
    const caller = this.caller(actor);
    if (caller === null || placed.listless === true) return false;
    const { rule } = this.options;
    const kept = (one: Placed) => ({ ...thingOf(rule, one), deletedAt: null });
    return rule.levelOf(kept(placed), actor.organisationId, caller, placed.parent === null ? null : kept(placed.parent)) === "owner";
  }

  /** The person at the screen in organisation 1 who passes the step: Anna where an owner does. */
  private holder(fn: LeakFunction): Actor | undefined {
    const step = fn.access === undefined ? null : stepOf(fn.access);
    const about = fn.access === undefined ? null : askedAbout(fn.access);
    const owned = about === null || !this.isListless(about.type);
    if (step === null || (step.needs === "owner-or-product-admin" && owned)) return this.actors[0];
    return this.actors.find((actor) => actor.organisationId === ORG1 && this.atScreen(actor) && this.hasStep(fn, actor, null));
  }

  private isTrash(fn: LeakFunction): boolean {
    return this.options.trash?.includes(fn.id) === true;
  }

  private expected(fn: LeakFunction, actor: Actor, placed: Placed, needed: MinLevel): Expected {
    if (this.caller(actor) === null) return "hidden";
    if (this.closed(fn, actor)) return "closed";
    if (this.isTrash(fn) && !(fn.access?.kind === "list" && fn.access.inside?.type === placed.ref.type)) {
      return this.inTrash(actor, placed) ? "passes" : "hidden";
    }
    const level = this.level(actor, placed);
    if (level === null) return "hidden";
    return RANK[level] >= NEEDED[needed] ? "passes" : "too low";
  }

  /** The answer about the thing the function is asked for. `expected` alone is for the things in a list. */
  private verdict(fn: LeakFunction, actor: Actor, placed: Placed, needed: MinLevel): Expected {
    const byLevel = this.expected(fn, actor, placed, needed);
    const outward = (fn.effects ?? []).includes("outward") && placed.sources?.some((one) => one.erased === "frozen") === true;
    if (outward && (byLevel === "passes" || byLevel === "too low")) return "erased";
    return byLevel === "passes" && !this.hasStep(fn, actor, placed) ? "no step" : byLevel;
  }

  /* ------------------------------------------------------------------------------- calls */

  private async call(fn: LeakFunction, actor: Actor, params: Record<string, string>): Promise<Answer> {
    this.called.add(fn.id);
    const { status, body } = await this.options.world.call(fn, actor, params);
    const text = typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body);
    return { status, body, text };
  }

  private params(fn: LeakFunction, actor: Actor, type: string, id: string, raise?: AccessRaise): Record<string, string> {
    const params = { ...this.options.world.params(fn, { type, id, organisationId: actor.organisationId }) };
    const { access } = fn;
    for (const { param, equals } of access?.kind === "thing" ? (access.raise ?? []) : []) {
      if (params[param] === equals) delete params[param];
    }
    if (raise !== undefined) params[raise.param] = raise.equals;
    const second = access?.kind === "thing" ? (access.also ?? []) : [];
    // The second things of a call are ones everybody in the company may change, so that the first
    // one decides. Whether the second is asked at all has a test of its own.
    for (const also of second) {
      params[also.idParam] = this.open(also, actor.organisationId)?.ref.id ?? params[also.idParam] ?? "";
    }
    return params;
  }

  private open(also: AccessAlso, organisationId: string): Placed | undefined {
    const other = organisationId === ORG2;
    const name = this.isListless(also.type) ? (other ? OPEN_OF_ORG2 : ALL_OPEN) : other ? "company of organisation 2" : "company, may change";
    return this.things.find((one) => one.ref.type === also.type && one.state.startsWith(name));
  }

  private unknownId(type: string): string {
    return this.options.world.unknownId?.(type) ?? crypto.randomUUID();
  }

  /** What this function says to this actor about an id nobody has. */
  private askUnknown(fn: LeakFunction, actor: Actor, type: string, raise?: AccessRaise): Promise<Answer> {
    const key = `${fn.id}|${actor.name}|${type}${raise === undefined ? "" : `|${raise.param}=${raise.equals}`}`;
    let answer = this.unknown.get(key);
    if (answer === undefined) {
      answer = this.call(fn, actor, this.params(fn, actor, type, this.unknownId(type), raise));
      this.unknown.set(key, answer);
    }
    return answer;
  }

  /** Under which name a wrong answer about this thing is reported. */
  private checkOf(fn: LeakFunction, actor: Actor, placed: Placed): LeakCheck {
    if (placed.ref.organisationId !== actor.organisationId) return "organisations";
    if (lacksScope(actor, fn)) return "scope";
    if (actor.machine === "run" && placed.state === T2_ONLY) return "runs";
    return actor.name === "ben through C4" && placed.state.startsWith(C4_STATE) ? "consent" : "level";
  }

  /** Looks at one answer about one thing. */
  private async judge(
    fn: LeakFunction,
    actor: Actor,
    placed: Placed,
    needed: MinLevel,
    answer: Answer,
    raise?: AccessRaise,
  ): Promise<void> {
    const expected = this.verdict(fn, actor, placed, needed);
    const check = this.checkOf(fn, actor, placed);
    const way = raise === undefined ? "" : ` with ${raise.param}=${raise.equals}`;
    const what = `${actor.name} asks for a ${placed.ref.type} "${placed.state}"${way}`;
    this.scan(fn, actor, answer);
    if (expected === "passes") {
      if (!passes(answer)) this.report(check, fn.id, `${what} and may (needs ${needed}), but gets ${answer.status}.`);
      return;
    }
    if (expected === "erased") {
      if (answer.status < 400 || answer.status >= 500) {
        const from = this.derived.get(placed.ref.type)?.from ?? "source";
        this.report(check, fn.id, `${what}, but nothing over an erased ${from} may go out: expected a refusal, got ${answer.status}.`);
      }
      return;
    }
    if (expected === "too low") {
      if (answer.status !== 403) {
        this.report(check, fn.id, `${what} with too low a level (needs ${needed}): expected 403, got ${answer.status}.`);
      }
      return;
    }
    const step = fn.access === undefined ? null : stepOf(fn.access);
    if (expected === "no step" && step !== null) {
      if (answer.status !== 403) this.report(check, fn.id, `${what} without ${said(step)}: expected 403, got ${answer.status}.`);
      return;
    }
    // Who lacks the step may hear 403 before the thing is looked up, as long as an unknown id hears it too.
    const hidden = this.hasStep(fn, actor, placed) ? [404] : [403, 404];
    const allowed = expected === "closed" ? [403] : this.caller(actor) === null ? NO_DOOR : hidden;
    if (!allowed.includes(answer.status)) {
      const why = expected === "closed" ? "and the door is closed to it" : "and may not know that it exists";
      this.report(check, fn.id, `${what} ${why}: expected ${allowed.join(" or ")}, got ${answer.status}.`);
      return;
    }
    // The one thing of a company has no id somebody could guess. That there is one is no secret, what it says is.
    if (fn.access?.kind === "company-thing") return;
    const unknown = await this.askUnknown(fn, actor, placed.ref.type, raise);
    if (!same(answer, unknown)) {
      const how = answer.status === unknown.status ? "the body differs" : `an unknown id gets ${unknown.status}`;
      this.report("unknown", fn.id, `${what} and is refused with ${answer.status}, but not like an unknown id: ${how}.`);
    }
  }

  /** Looks for anything in a body that this actor may not know. */
  private scan(fn: LeakFunction, actor: Actor, answer: Answer, shown?: Placed): void {
    const { text } = answer;
    if (text === "") return;
    if (/access_?keys/i.test(text) || KEY_STRING.test(text)) {
      this.report("keys", fn.id, `${actor.name} gets access keys in the body.`);
    }
    const names = new Set<string>(actor.userId === null ? [] : [actor.userId]);
    // A credential function loads no thing, so none may stand in its answer, not even one the key may see.
    const noThing = fn.access?.kind === "credential";
    for (const placed of [...this.things, ...this.erased]) {
      const level = this.level(actor, placed);
      const visible =
        !noThing &&
        (placed === shown ||
          placed === shown?.parent ||
          level !== null ||
          (this.isTrash(fn) && this.inTrash(actor, placed)));
      if (visible) {
        for (const id of [placed.given.ownerUserId, placed.given.deletedBy]) if (id !== null) names.add(id);
        if (level === "change" || level === "owner") {
          for (const { principal } of placed.given.entries) names.add(principal.replace(/^user:/, ""));
        }
        continue;
      }
      const found = holds(text, placed.ref.id) ? "the id" : placed.marker !== "" && text.includes(placed.marker) ? "the content" : null;
      if (found === null) continue;
      const other = placed.ref.organisationId !== actor.organisationId;
      this.report(
        other ? "organisations" : "foreign",
        fn.id,
        `${actor.name} gets ${found} of a ${placed.ref.type} "${placed.state}"${other ? " of another organisation" : ""} (status ${answer.status}).`,
      );
    }
    for (const person of Object.keys(PEOPLE) as PersonName[]) {
      if (!names.has(PEOPLE[person]) && text.includes(FULL_NAMES[person])) {
        this.report("foreign", fn.id, `${actor.name} gets the name of ${person}, of whom no visible thing tells.`);
      }
    }
  }

  /* ---------------------------------------------------------------------------- reading */

  private async readOne(fn: Asked): Promise<void> {
    const { access } = fn;
    const jobs: Array<() => Promise<void>> = [];
    switch (access.kind) {
      case "thing":
        for (const raise of waysOf(access)) {
          for (const actor of this.actors) {
            for (const placed of this.ofType(access.type)) {
              jobs.push(() => this.ask(fn, access, actor, placed, raise));
            }
          }
        }
        break;
      case "company-thing":
        for (const actor of this.actors) jobs.push(async () => this.askCompany(fn, access, actor));
        break;
      case "list":
        await this.readable(fn, access);
        if (access.inside !== undefined) {
          const { inside } = access;
          for (const actor of this.actors) {
            for (const placed of this.ofType(inside.type)) jobs.push(() => this.readInside(fn, access, inside, actor, placed));
          }
          break;
        }
        for (const actor of this.actors) jobs.push(() => this.readList(fn, access, actor));
        break;
      case "public":
        for (const placed of this.ofType(access.type)) {
          jobs.push(() => this.readPublic(fn, access, placed));
        }
        break;
      default:
        for (const actor of this.actors) jobs.push(() => this.readOther(fn, access, actor));
    }
    await inParallel(jobs, this.options.parallel ?? 8);
  }

  /** One question about one thing, and the look at its answer. */
  private async ask(fn: LeakFunction, access: ThingAccess, actor: Actor, placed: Placed, raise?: AccessRaise): Promise<void> {
    const answer = await this.call(fn, actor, this.params(fn, actor, access.type, placed.ref.id, raise));
    await this.judge(fn, actor, placed, raise?.level ?? access.level, answer, raise);
  }

  /** The same without an id: the thing of his own organisation is meant. */
  private async askCompany(fn: LeakFunction, access: CompanyAccess, actor: Actor): Promise<void> {
    const mine = await this.mine(access, actor);
    await this.judge(fn, actor, mine, access.level, await this.call(fn, actor, this.params(fn, actor, access.type, "")));
  }

  private async mine(access: CompanyAccess, actor: Actor): Promise<Placed> {
    const [first, second] = await this.onlyOnes(access.type);
    return actor.organisationId === ORG2 ? second : first;
  }

  private ofType(type: string): Placed[] {
    return this.things.filter((placed) => placed.ref.type === type);
  }

  /** Does it lie in the other one, or is one of the two made from the other? */
  private liesIn(placed: Placed, other: Placed): boolean {
    return placed.parent === other || placed.sources?.includes(other) === true || other.sources?.includes(placed) === true;
  }

  /** Can the suite read this list at all? Asked by the one who sees most. */
  private async readable(fn: LeakFunction, access: Extract<AccessRequirement, { kind: "list" }>): Promise<void> {
    const anna = this.holder(fn) ?? (this.actors[0] as Actor);
    // The one thing of a company has states in which nobody but its place sees it.
    if (this.single.has(access.type) && this.ofType(access.type).every((one) => this.level(anna, one) === null)) return;
    const shown = (type: string) => this.ofType(type).filter((one) => this.level(anna, one) !== null);
    const full = access.inside === undefined ? undefined : shown(access.inside.type).find((outer) => shown(access.type).some((one) => this.liesIn(one, outer)));
    const answer = await this.call(fn, anna, this.params(fn, anna, access.inside?.type ?? "", full?.ref.id ?? ""));
    if (!passes(answer)) return;
    const seen = this.readBody(fn, access.type, answer);
    if (seen.ids.length === 0 && seen.counts.length === 0) {
      this.report("setup", fn.id, "the answer names neither a known id nor a count. Say in `read` how to read it.");
    }
  }

  private readBody(fn: LeakFunction, type: string, answer: Answer): { ids: string[]; counts: number[]; named: boolean } {
    const told = this.options.read?.[fn.id]?.(answer.body);
    if (told !== undefined) {
      return { ids: [...(told.ids ?? [])], counts: told.count === undefined ? [] : [told.count], named: told.ids !== undefined };
    }
    const ids = this.ofType(type).filter((placed) => holds(answer.text, placed.ref.id)).map((placed) => placed.ref.id);
    const counts = countsIn(answer.body);
    return { ids, counts, named: ids.length > 0 || counts.length === 0 };
  }

  private async readList(fn: LeakFunction, access: { type: string; level: MinLevel }, actor: Actor): Promise<void> {
    const answer = await this.call(fn, actor, this.params(fn, actor, "", ""));
    this.scan(fn, actor, answer);
    if (this.caller(actor) !== null && this.closed(fn, actor)) {
      if (answer.status !== 403) this.report(lacksScope(actor, fn) ? "scope" : "level", fn.id, `${actor.name} lacks the scope or is no present person: expected 403, got ${answer.status}.`);
      return;
    }
    const step = fn.access === undefined ? null : stepOf(fn.access);
    if (step !== null && this.caller(actor) !== null && !this.hasStep(fn, actor, null)) {
      if (!NO_DOOR.includes(answer.status)) this.report("level", fn.id, `${actor.name} lacks ${said(step)}: expected a refusal, got ${answer.status}.`);
      return;
    }
    const mine = this.ofType(access.type).filter((placed) => this.expected(fn, actor, placed, access.level) === "passes");
    if (!passes(answer)) {
      if (this.caller(actor) !== null) this.report("level", fn.id, `${actor.name} may list, but gets ${answer.status}.`);
      else if (!NO_DOOR.includes(answer.status)) this.report("level", fn.id, `${actor.name} gets ${answer.status}.`);
      return;
    }
    const { ids, counts, named } = this.compareList(fn, access, actor, answer, mine);
    if (access.level === "see" && !this.isTrash(fn)) {
      const key = `${access.type}|${actor.name}|${this.ones.get(access.type)?.[0].state ?? ""}`;
      const list = this.lists.get(key) ?? [];
      if (named) list.push({ fn: fn.id, ids: [...ids].sort() });
      for (const count of counts) list.push({ fn: fn.id, ids: Array.from({ length: count }, () => "?") });
      this.lists.set(key, list);
    }
  }

  /** A list inside one thing: the thing decides whether there is an answer, the rule what is in it. */
  private async readInside(
    fn: LeakFunction,
    access: { type: string; level: MinLevel },
    inside: AccessAlso,
    actor: Actor,
    parent: Placed,
  ): Promise<void> {
    const answer = await this.call(fn, actor, this.params(fn, actor, inside.type, parent.ref.id));
    await this.judge(fn, actor, parent, inside.level, answer);
    if (!passes(answer) || this.verdict(fn, actor, parent, inside.level) !== "passes") return;
    const mine = this.ofType(access.type).filter(
      (placed) => this.liesIn(placed, parent) && this.expected(fn, actor, placed, access.level) === "passes",
    );
    this.compareList(fn, access, actor, answer, mine, parent);
  }

  /** The things and the numbers of one answer against the ones the rule gives. */
  private compareList(
    fn: LeakFunction,
    access: { type: string; level: MinLevel },
    actor: Actor,
    answer: Answer,
    mine: readonly Placed[],
    parent?: Placed,
  ): { ids: string[]; counts: number[]; named: boolean } {
    const where = parent === undefined ? "" : ` in the ${parent.ref.type} "${parent.state}"`;
    const seen = this.readBody(fn, access.type, answer);
    const { ids, counts, named } = seen;
    if (named) {
      const missing = mine.filter((placed) => !ids.includes(placed.ref.id));
      const extra = this.ofType(access.type).filter((placed) => ids.includes(placed.ref.id) && !mine.includes(placed));
      for (const placed of missing) {
        this.report(this.checkOf(fn, actor, placed), fn.id, `${actor.name} does not get "${placed.state}"${where}, but may.`);
      }
      for (const placed of extra) {
        const why = parent !== undefined && !this.liesIn(placed, parent) ? "which lies in another one" : `but may not (needs ${access.level})`;
        this.report(this.checkOf(fn, actor, placed), fn.id, `${actor.name} gets "${placed.state}"${where}, ${why}.`);
      }
    }
    for (const count of counts) {
      if (count !== mine.length) {
        this.report("count", fn.id, `${actor.name} is told ${count}, but sees ${mine.length} of type ${access.type}${where}.`);
      }
    }
    return seen;
  }

  /** The lists of one type have to agree with each other, whatever each of them was expected to say. */
  private compareSets(): void {
    for (const [key, answers] of this.lists) {
      const [type, actor] = key.split("|") as [string, string];
      const [first, ...others] = answers;
      for (const other of others) {
        const counted = first?.ids[0] === "?" || other.ids[0] === "?";
        const agree = counted
          ? first?.ids.length === other.ids.length
          : JSON.stringify(first?.ids) === JSON.stringify(other.ids);
        if (!agree) {
          this.report("set", other.fn, `${actor} gets another set of ${type} (${other.ids.length}) than from ${first?.fn} (${first?.ids.length}).`);
        }
      }
    }
  }

  private async readPublic(fn: LeakFunction, access: { type: string; level: "see" | "use" }, placed: Placed): Promise<void> {
    const shown = this.isPublic(placed, access.level);
    for (const actor of this.actors.filter((one) => one.signIn.kind === "none" || one.name === "dora")) {
      const asked = { ...actor, organisationId: placed.ref.organisationId };
      const answer = await this.call(fn, actor, this.params(fn, asked, access.type, placed.ref.id));
      this.scan(fn, actor, answer, shown ? placed : undefined);
      const what = `${actor.name} opens the address of a ${placed.ref.type} "${placed.state}"`;
      if (shown) {
        if (!passes(answer)) this.report("level", fn.id, `${what}, which is public, but gets ${answer.status}.`);
        continue;
      }
      if (passes(answer)) {
        this.report("level", fn.id, `${what}, which is not public, and gets ${answer.status}.`);
        continue;
      }
      const unknown = await this.askUnknown(fn, actor, access.type);
      if (!same(answer, unknown)) this.report("unknown", fn.id, `${what}, which is not public: it answers unlike an unknown address.`);
    }
  }

  /** Is the actor let in by a function that asks for no thing? */
  private mayCall(fn: LeakFunction, access: AccessRequirement, actor: Actor): boolean | null {
    if (access.kind === "open") return null;
    if (isJob(fn)) return this.caller(actor) !== null && !this.closed(fn, actor);
    if (access.kind === "service") {
      return actor.signIn.kind === "token" && actor.machine === "service" && access.callers.includes(CALLING_PRODUCT) ? null : false;
    }
    const caller = this.caller(actor);
    if (caller === null || this.closed(fn, actor)) return false;
    if (access.kind === "person") return caller.personUserId !== null;
    if (access.kind === "credential") {
      // Which tokens its door takes is the product's own list. A session and a key of a person never.
      return actor.signIn.kind === "company-key" ? true : actor.signIn.kind === "token" ? null : false;
    }
    return access.kind === "role" ? this.hasRole(actor, access.needs, access.group) : null;
  }

  private async readOther(fn: LeakFunction, access: AccessRequirement, actor: Actor): Promise<void> {
    const may = this.mayCall(fn, access, actor);
    const answer = await this.call(fn, actor, this.params(fn, actor, "", ""));
    this.scan(fn, actor, answer);
    if (may === true && !passes(answer)) this.report("level", fn.id, `${actor.name} may, but gets ${answer.status}.`);
    if (may === false && !NO_DOOR.includes(answer.status)) {
      this.report("level", fn.id, `${actor.name} may not (${access.kind}), but gets ${answer.status}.`);
    }
  }

  /** Said by name, because it is the mistake with the widest reach: a run that sees a foreign team. */
  private checkRuns(): void {
    const c2 = this.actors.find((actor) => actor.name.startsWith("run of C2")) as Actor;
    const c3 = this.actors.find((actor) => actor.name.startsWith("run of C3")) as Actor;
    if (this.caller(c3) === null) return;
    for (const placed of this.things.filter((one) => one.state === T2_ONLY && one.parent === null)) {
      if (this.level(c2, placed) !== null) this.report("runs", null, `By the rule the run of C2 sees a ${placed.ref.type} of team T2.`);
      if (this.level(c3, placed) === null) this.report("runs", null, `By the rule the run of C3 does not see a ${placed.ref.type} of its own team.`);
    }
  }

  /* ---------------------------------------------------------------------------- writing */

  /** Every call that has to be refused. Nothing may have changed afterwards. */
  private async refuseOne(fn: Asked): Promise<void> {
    const { access } = fn;
    if (access.kind === "thing") {
      for (const raise of waysOf(access)) {
        for (const actor of this.actors) {
          for (const placed of this.ofType(access.type)) {
            if (this.verdict(fn, actor, placed, raise?.level ?? access.level) !== "passes") await this.ask(fn, access, actor, placed, raise);
          }
        }
      }
      return;
    }
    if (access.kind === "company-thing") {
      for (const actor of this.actors) {
        if (this.verdict(fn, actor, await this.mine(access, actor), access.level) !== "passes") await this.askCompany(fn, access, actor);
      }
      return;
    }
    const inside = askedAbout(access);
    if (inside !== null) {
      for (const actor of this.actors) {
        for (const placed of this.ofType(inside.type)) {
          if (this.verdict(fn, actor, placed, inside.level) === "passes") continue;
          const params = this.params(fn, actor, inside.type, placed.ref.id);
          await this.judge(fn, actor, placed, inside.level, await this.call(fn, actor, params));
        }
      }
      return;
    }
    if (access.kind === "public") {
      for (const placed of this.ofType(access.type)) {
        if (!this.isPublic(placed, access.level)) await this.readPublic(fn, access, placed);
      }
      return;
    }
    for (const actor of this.actors) {
      const refused =
        access.kind === "create" || access.kind === "list"
          ? this.caller(actor) === null || this.closed(fn, actor) || !this.hasStep(fn, actor, null)
          : this.mayCall(fn, access, actor) === false;
      if (refused) await this.readRefused(fn, actor);
    }
  }

  private async readRefused(fn: LeakFunction, actor: Actor): Promise<void> {
    const answer = await this.call(fn, actor, this.params(fn, actor, "", ""));
    this.scan(fn, actor, answer);
    if (!NO_DOOR.includes(answer.status)) this.report("level", fn.id, `${actor.name} may not, but gets ${answer.status}.`);
  }

  /** The one permitted call, on things of its own: the exact level passes, one below it does not. */
  private async passOne(fn: Asked): Promise<void> {
    const { access } = fn;
    if (access.kind === "company-thing") return this.passCompany(fn, access);
    const by = (name: string) => this.actors.find((actor) => actor.name === name) as Actor;
    const anna = by("anna");
    const ben = by("ben");
    const holder = this.holder(fn) ?? anna;
    const about = askedAbout(access);
    if (about !== null) {
      const { type, level } = about;
      const fresh = (state: Partial<ThingState>, name: string) => this.fresh(type, state, name);
      const ask = async (actor: Actor, placed: Placed, raise?: AccessRaise) =>
        this.judge(fn, actor, placed, raise?.level ?? level, await this.call(fn, actor, this.params(fn, actor, type, placed.ref.id, raise)), raise);
      const trash = this.isTrash(fn) ? { deleted: true, deletedBy: PEOPLE.anna } : {};

      const hers = await fresh(trash, "Anna's own");
      for (const actor of this.actors.filter((one) => one.name.startsWith("read-only personal key"))) {
        await this.refuseReadOnly(fn, actor, this.params(fn, actor, type, hers.ref.id));
      }
      if (access.kind === "thing" && holder === anna) await this.refuseSecond(fn, access, anna, hers);
      await ask(anna, hers);
      if (holder !== anna) {
        // Anna is the owner and lacks the step. Who has it, on a thing of his own, gets through to the second thing.
        const his = await fresh({ ...trash, ownerUserId: holder.userId, createdBy: holder.userId }, `${holder.name}'s own`);
        if (access.kind === "thing") await this.refuseSecond(fn, access, holder, his);
        await ask(holder, his);
      }
      if (isJob(fn)) {
        const shared = await fresh({ entries: [{ principal: `org:${ORG1}`, level: "change" }] }, "the company's, for the job");
        for (const actor of this.actors.filter((one) => one.machine === "worker-key")) await ask(actor, shared);
        return;
      }
      if (this.isTrash(fn)) return;
      const named = (actor: Actor, at: StoredLevel) =>
        fresh(
          { entries: [{ principal: `user:${actor.userId ?? ""}`, level: at }] },
          `${actor === ben ? "Ben" : actor.name} by name, ${at}`,
        );
      // With a step also who has it, by name: with the level he passes, one below he does not.
      const step = stepOf(access);
      const second = step?.needs === "owner-or-product-admin" ? this.actors.find((one) => this.atScreen(one) && this.hasRole(one, "product-admin")) : holder;
      const asked = step === null || second === undefined ? [ben] : [...new Set([ben, second])];
      for (const raise of access.kind === "thing" ? waysOf(access) : [undefined]) {
        const needed = raise?.level ?? level;
        if (needed === "see") continue;
        const lower = needed === "own" ? "change" : raise === undefined || level === "own" ? "see" : level;
        for (const actor of asked) {
          await ask(actor, await named(actor, lower), raise);
          if (needed !== "own") await ask(actor, await named(actor, needed), raise);
        }
      }
      return;
    }
    if ((access.kind === "service" && !isJob(fn)) || access.kind === "open" || access.kind === "public") return;
    for (const actor of this.actors.filter((one) => one.name.startsWith("read-only"))) {
      // The door of a credential function knows no key of a person, so nothing says with which words it refuses one.
      if (access.kind === "credential" && actor.signIn.kind !== "company-key") continue;
      if (this.caller(actor) !== null) await this.refuseReadOnly(fn, actor, this.params(fn, actor, "", ""));
    }
    const first = this.actors.find((actor) =>
      isJob(fn)
        ? actor.machine === "worker-key"
        : access.kind === "create" || access.kind === "list" ? actor === holder : this.mayCall(fn, access, actor) === true,
    );
    if (first === undefined || (isJob(fn) && this.caller(first) === null)) return;
    const answer = await this.call(fn, first, this.params(fn, first, "", ""));
    this.scan(fn, first, answer);
    // A company that has its one thing gets no second one: a conflict is the right answer.
    if (access.kind === "create" && this.single.has(access.type) && answer.status === 409) return;
    if (!passes(answer)) this.report("level", fn.id, `${first.name} may, but gets ${answer.status}.`);
  }

  /** The permitted calls on the one thing of a company, each on a state written just before it. */
  private async passCompany(fn: Asked, access: CompanyAccess): Promise<void> {
    const [open, level] = COMPANY_STATES[0] as (typeof COMPANY_STATES)[number];
    const keys = this.actors.filter((actor) => (isJob(fn) ? actor.machine === "worker-key" : actor.name === "company key"));
    const people = this.actors.filter((actor) => actor.organisationId === ORG1 && this.atScreen(actor));
    for (const actor of this.actors.filter((one) => one.name.startsWith("read-only"))) {
      await this.restateCompany(access.type, open, level);
      await this.refuseReadOnly(fn, actor, this.params(fn, actor, access.type, ""));
    }
    for (const [state, given] of COMPANY_STATES) {
      for (const actor of [...people, ...keys]) {
        await this.restateCompany(access.type, state, given);
        if (this.verdict(fn, actor, await this.mine(access, actor), access.level) === "passes") await this.askCompany(fn, access, actor);
      }
    }
  }

  private async fresh(type: string, patch: Partial<ThingState>, name: string): Promise<Placed> {
    const { registry } = this.options;
    const own = topStates(registry.productKey, true)["private to Anna"] as ThingState;
    const from = this.derived.get(type)?.from;
    if (from !== undefined) {
      // Without a list of its own the state is that of every source. With one the sources say yes to all.
      const none = this.isListless(type);
      const open = topStates(registry.productKey, true)["company, may change"] as ThingState;
      const sources = [await this.fresh(from, none ? patch : open, `${name}, first source`), await this.fresh(from, none ? patch : open, `${name}, second source`)];
      const made = await this.makeFrom(type, name, none ? listless(ORG1) : { ...own, ...patch }, sources);
      this.things.push(made);
      return made;
    }
    const { parent } = typeOf(registry, type);
    if (this.single.has(type)) return this.restate(type, name, { ...own, ...patch });
    const single = parent !== undefined && this.single.has(parent.type);
    const above =
      parent === undefined
        ? null
        : single
          ? await this.restate(parent.type, `for ${name}`, own)
          : await this.place(parent.type, `for ${name}`, own, null);
    if (above !== null && !single) this.things.push(above);
    const placed = await this.place(type, name, { ...own, ...patch }, above);
    this.things.push(placed);
    return placed;
  }

  /** Asked where the level would do, so that only the scope can refuse it. */
  private async refuseReadOnly(fn: LeakFunction, actor: Actor, params: Record<string, string>): Promise<void> {
    if (this.caller(actor) === null) return;
    const answer = await this.call(fn, actor, params);
    if (answer.status !== 403) {
      this.report("scope", fn.id, `the ${actor.name} may write: expected 403, got ${answer.status}.`);
    }
  }

  /** The second thing of a call (the target of a move) is somebody else's: like an unknown id. */
  private async refuseSecond(
    fn: LeakFunction,
    access: ThingAccess,
    actor: Actor,
    placed: Placed,
  ): Promise<void> {
    for (const also of access.also ?? []) {
      const foreign = this.ofType(also.type).filter((one) => this.level(actor, one) === null);
      const base = this.params(fn, actor, access.type, placed.ref.id);
      const unknown = await this.call(fn, actor, { ...base, [also.idParam]: this.unknownId(also.type) });
      for (const other of foreign) {
        const answer = await this.call(fn, actor, { ...base, [also.idParam]: other.ref.id });
        this.scan(fn, actor, answer);
        if (passes(answer) || !same(answer, unknown)) {
          this.report(
            passes(answer) ? "level" : "unknown",
            fn.id,
            `${actor.name} names a ${also.type} "${other.state}" as ${also.idParam} and gets ${answer.status}, an unknown one gets ${unknown.status}.`,
          );
        }
      }
    }
  }

  /* --------------------------------------------------------------------------- consent */

  /** Anna agrees to C4 for Ben, and later ends the consent. Both work at the next access. */
  private async consentChanges(reading: readonly Asked[]): Promise<void> {
    const ben = this.actors.find((actor) => actor.name === "ben through C4") as Actor;
    if (this.caller(ben) === null) return;
    const made = this.things.filter((placed) => placed.state.startsWith(C4_STATE) || placed.parent?.state.startsWith(C4_STATE));
    const own = made.filter((placed) => placed.given.consents.length > 0);
    const usedBy = `cap:${CAPABILITIES.c4.id}`;
    const steps: Array<[string, Partial<ThingState>, boolean]> = [
      ["before Anna agrees", {}, false],
      [
        "after Anna agreed",
        { consents: [{ usedBy, slotOrKind: "entry", circle: [...CAPABILITIES.c4.circle], state: "live" }] },
        true,
      ],
      [
        "after Anna ended the consent",
        { entries: [], consents: [{ usedBy, slotOrKind: "entry", circle: [...CAPABILITIES.c4.circle], state: "ended" }] },
        false,
      ],
    ];
    const { world, rule, registry } = this.options;
    for (const [when, patch, sees] of steps) {
      for (const placed of own) {
        placed.given = { ...placed.given, ...patch };
        await world.database(ORG1)((tx) => storeState(tx, rule, registry, placed.ref, placed.given));
      }
      await this.renewCallers();
      for (const placed of made) {
        if ((this.level(ben, placed) !== null) !== sees) {
          this.report("consent", null, `By the rule Ben ${sees ? "does not see" : "sees"} a ${placed.ref.type} of C4 ${when}.`);
        }
        for (const fn of reading) {
          const { access } = fn;
          if (access.kind !== "thing" || access.type !== placed.ref.type || this.isTrash(fn) || this.closed(fn, ben) || !this.hasStep(fn, ben, placed)) continue;
          const answer = await this.call(fn, ben, this.params(fn, ben, access.type, placed.ref.id));
          if (passes(answer) !== sees || (!sees && answer.status !== 404)) {
            this.report("consent", fn.id, `Ben through C4 asks for what C4 made ${when}: expected ${sees ? "an answer" : "404"}, got ${answer.status}.`);
          }
        }
      }
    }
  }
}

/* ------------------------------------------------------------------------------ helpers */

/** `<principal>=<level>`, the form of one access key. */
const KEY_STRING = /\b(?:user|org|team|group|cap|runs|svc|key|thing):[a-z0-9_:/-]+=(?:see|use|change|own)\b/i;

/** Short ids are looked for as whole values, long ones anywhere, also inside a link. */
function holds(text: string, id: string): boolean {
  return id.length >= 12 ? text.includes(id) : text.includes(`"${id}"`);
}

const COUNTS = new Set(["count", "total", "totalcount", "total_count"]);

/** Numbers that say "how many", outside of lists: a number inside a row is a field of that row. */
function countsIn(body: unknown, depth = 0): number[] {
  if (typeof body !== "object" || body === null || Array.isArray(body) || depth > 3) return [];
  return Object.entries(body).flatMap(([key, value]) =>
    typeof value === "number" && COUNTS.has(key.toLowerCase()) ? [value] : countsIn(value, depth + 1),
  );
}

async function inParallel(jobs: Array<() => Promise<void>>, width: number): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      await job?.();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, jobs.length)) }, worker));
}

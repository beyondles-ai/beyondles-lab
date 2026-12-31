/**
 * Who may still see a thing, and who hears about it (SPEC-access-core 24x.21): for a mail, an
 * assignment, a job somebody set up long ago. Judged by the rule and the list as they are now.
 *
 * ONLY FOR THE SERVER. These answers say who has access, so they never go to a browser and stand
 * behind no route.
 *
 * Every answer knows a third word. "Unknown", and `complete: false`, mean that somebody could not be
 * asked. It never sends and never deletes, it waits. A database that fails is thrown: that is no
 * answer about a person.
 *
 * All of this asks the network. The rows are read in a short transaction that is closed before; never
 * call it inside one of your own, or a lock is held for as long as somebody else takes to answer.
 */
import { grantThroughSlot, loadConsentsOf, usingPrincipal } from "./consents";
import { isPersonId, loadThing, loadThings, type LoadedThing } from "./executor";
import { atRest, countingKeys, decodeParsed, levelJudge, reaches } from "./levels";
import { each, logCutList, membersReader } from "./members";
import { P, keyPrincipals, parsePrincipal, servicePrincipals, withLabGroups } from "./principals";
import { typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessPlatformClient,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type Log,
  type MembersOf,
  type MinLevel,
  type RunInTransaction,
  type StoredLevel,
  type ThingRef,
} from "./types";

export type MayAnswer = "yes" | "no" | "unknown";

export interface AudienceSources {
  registry: AccessRegistry;
  transaction: RunInTransaction;
  /** As in `AccessNoticeSources`: `null` = gone or no access to the product. It throws when it cannot tell. */
  callerOf(organisationId: string, userId: string): Promise<Caller | null>;
  /** The product's own groups. Without it nobody knows who is in them. */
  membersOf?: MembersOf;
  platform?: Pick<AccessPlatformClient, "principalMembers"> | null;
  /** Only for `principalMay` with `key:`. Without it a key that is on the list is "unknown". */
  keyIsLive?(organisationId: string, keyId: string): Promise<boolean>;
  /** Only for `principalMay` with `org:` or `key:`. Without it one that is on the list is "unknown". */
  organisationHasProduct?(organisationId: string): Promise<boolean>;
  log: Log;
}

/** Of `personsMay`. Asking for a pair that was not in the question throws. */
export interface PersonsMay {
  get(userId: string, thing: { type: string; id: string }): MayAnswer;
}
export interface Audience {
  userIds: string[];
  /** `false` = somebody could not be asked. Tell those who are named, wait for the rest, delete nothing. */
  complete: boolean;
}

const PERSONS_MAX = 500;
const THINGS_MAX = 100;
/** Persons whose access is looked up side by side. */
const ASKED_AT_ONCE = 10;

function wrongQuestion(message: string): AccessUsageError {
  return new AccessUsageError("OPERATION_NOT_ALLOWED", message);
}

/** The words of a question. A wrong one throws before anybody is asked, also when the list is empty. */
function checkWords(registry: AccessRegistry, types: Iterable<string>, min: MinLevel): void {
  reaches(null, min);
  for (const type of types) typeOf(registry, type);
}

/** In the trash or locked, by itself or with its container, a thing has no audience at all. */
function isLive({ thing, parent }: LoadedThing): boolean {
  return [thing, parent].every((one) => one === null || (one.deletedAt === null && one.lockedAt === null));
}

async function loadLive({ transaction, registry }: AudienceSources, ref: ThingRef): Promise<LoadedThing | null> {
  const loaded = await transaction((tx) => loadThing(tx, registry, ref));
  return loaded !== null && isLive(loaded) ? loaded : null;
}

/** Each person once. Missing in the answer = could not be asked. */
async function callersOf(
  { callerOf, log }: AudienceSources,
  organisationId: string,
  userIds: readonly string[],
): Promise<Map<string, Caller | null>> {
  const callers = new Map<string, Caller | null>();
  for (let from = 0; from < userIds.length; from += ASKED_AT_ONCE) {
    await Promise.all(
      userIds.slice(from, from + ASKED_AT_ONCE).map(async (userId) => {
        try {
          callers.set(userId, await callerOf(organisationId, userId));
        } catch {
          // Counted below. An outage is no answer about this person, and none about the others.
        }
      }),
    );
  }
  if (callers.size < userIds.length) {
    log({
      level: "warn",
      code: "ACCESS_PERSONS_UNKNOWN",
      message: "Some persons could not be asked for their access. What is meant for them waits.",
      detail: { persons: userIds.length - callers.size },
    });
  }
  return callers;
}

interface PersonsQuestion {
  organisationId: string;
  userIds: readonly string[];
  things: ReadonlyArray<{ type: string; id: string }>;
  min: MinLevel;
}

/**
 * May these persons still do `min` with these things? For a mail to many, or a table of who can open
 * a course. At most 500 persons and 100 things in one call.
 */
export async function personsMay(sources: AudienceSources, question: PersonsQuestion): Promise<PersonsMay> {
  const { get } = await askPersons(sources, question);
  return { get };
}

/** The answers, and beside them the persons as the platform just named them. */
async function askPersons(
  sources: AudienceSources,
  question: PersonsQuestion,
): Promise<PersonsMay & { callers: ReadonlyMap<string, Caller | null> }> {
  const { registry, transaction } = sources;
  const { organisationId, things, min } = question;
  if (question.userIds.length > PERSONS_MAX || things.length > THINGS_MAX) {
    throw wrongQuestion(`At most ${PERSONS_MAX} persons and ${THINGS_MAX} things in one call. Ask in parts.`);
  }
  const wanted = new Map<string, Set<string>>();
  for (const { type, id } of things) wanted.set(type, (wanted.get(type) ?? new Set()).add(id));
  checkWords(registry, wanted.keys(), min);

  const live = new Map<string, LoadedThing>();
  await transaction(async (tx) => {
    for (const [type, ids] of wanted) {
      for (const [id, loaded] of await loadThings(tx, registry, type, organisationId, [...ids])) {
        if (isLive(loaded)) live.set(`${type}/${id}`, loaded);
      }
    }
  });

  // An old row may spell an id in capitals, or hold a word where a person belongs (6.3).
  const persons = new Set(question.userIds.map((userId) => userId.toLowerCase()));
  const callers = await callersOf(sources, organisationId, live.size === 0 ? [] : [...persons].filter(isPersonId));
  const answers = new Map<string, MayAnswer>();
  for (const userId of persons) {
    const caller = callers.get(userId);
    const judge = caller ? levelJudge(organisationId, caller) : null;
    for (const { type, id } of things) {
      const loaded = live.get(`${type}/${id}`);
      let answer: MayAnswer = "no";
      if (loaded !== undefined && isPersonId(userId)) {
        if (caller === undefined) answer = "unknown";
        else if (judge !== null && reaches(judge(loaded.thing, loaded.parent), min)) answer = "yes";
      }
      answers.set(`${userId} ${type}/${id}`, answer);
    }
  }
  return {
    callers,
    get: (userId, { type, id }) => {
      const answer = answers.get(`${userId.toLowerCase()} ${type}/${id}`);
      if (answer === undefined) throw wrongQuestion("Nobody asked about this person and this thing.");
      return answer;
    },
  };
}

/** "Yes" only when both say so, "no" as soon as one does. Without the function nobody knows. */
async function bothSay(
  log: Log,
  kind: string,
  questions: ReadonlyArray<(() => Promise<boolean>) | null>,
): Promise<MayAnswer> {
  const answers = await Promise.all(
    questions.map(async (question) => {
      try {
        return question === null ? null : (await question()) === true;
      } catch {
        return null;
      }
    }),
  );
  if (answers.includes(false)) return "no";
  if (!answers.includes(null)) return "yes";
  log({
    level: "warn",
    code: "ACCESS_PRINCIPAL_UNKNOWN",
    message: "Nobody could tell whether a key or an organisation still has the product. What is meant for it waits.",
    detail: { kind },
  });
  return "unknown";
}

/** The slot of another thing a stored job works through. */
interface ThroughSlot {
  /** The thing the job belongs to, of THIS product and the same organisation. Take the id from your own rows. */
  usedBy: ThingRef;
  slot: string;
  /**
   * Does this work stay inside the limits of the consent? Only `true` is a yes. Without it only a
   * consent without limits counts.
   */
  within?: (scope: Readonly<Record<string, unknown>>) => boolean;
}

/** Who speaks for the using thing. Both kinds need a starter: a `run` has none and would skip the circle. */
function usingCaller(registry: AccessRegistry, organisationId: string, usedBy: string): Caller {
  const capability = parsePrincipal(usedBy);
  const base = { ...servicePrincipals(registry.productKey, organisationId), principals: [usedBy] };
  return capability?.kind === "cap" && capability.id !== null
    ? { ...base, callerKind: "via", viaRef: { kind: "capability", id: capability.id } }
    : { ...base, callerKind: "thing" };
}

/**
 * Does a live consent of this slot cover the starter, within its limits? Circle, trash, lock, rest
 * and sources of the used thing are judged by `grantThroughSlot` alone. `starter` holds every
 * principal of the person, because a circle may name a team and not him.
 */
async function slotGives(
  sources: AudienceSources,
  ref: ThingRef,
  starter: readonly string[],
  { usedBy, slot, within }: ThroughSlot,
): Promise<boolean> {
  // Without a starter `grantThroughSlot` asks for no circle at all, and anybody would get in.
  if (starter.length === 0) return false;
  const { registry, transaction } = sources;
  const { organisationId } = ref;
  const found = await transaction(async (tx) => {
    const using = await loadThing(tx, registry, usedBy);
    if (using === null || !isLive(using)) return null;
    const used = await loadThing(tx, registry, ref);
    if (used === null) return null;
    const name = usingPrincipal(registry, using.thing.type, using.thing.id);
    return { using, used, name, consents: await loadConsentsOf(tx, organisationId, name) };
  });
  if (found === null) return false;
  const { using, used, name, consents } = found;
  const caller = usingCaller(registry, organisationId, name);
  const grant = grantThroughSlot({ used: used.thing, usedParent: used.parent, caller, starter, consents, using, slot });
  if (grant === null) return false;
  return within === undefined ? Object.keys(grant.scope).length === 0 : within(grant.scope) === true;
}

/**
 * Does somebody a job was stored for still have `min`: a person, the company, or a company key?
 * The company is judged by its own entry alone, a key by what its door gives it. Any other principal
 * is a mistake and throws, because "no" for a team would read like an answer.
 *
 * With `throughSlot` a "no" of the list is asked once more: may the job use the thing through this
 * slot of its own thing (12.4)? For a person or the company, and never for `change`. Who has left, or
 * lost the product, gets "no" whatever consent still lives. The answer never says which consent it was.
 */
export async function principalMay(
  sources: AudienceSources,
  question: { ref: ThingRef; principal: string; min: StoredLevel; throughSlot?: ThroughSlot },
): Promise<MayAnswer> {
  const { registry, log, keyIsLive, organisationHasProduct } = sources;
  const { ref, principal, min, throughSlot } = question;
  const { organisationId } = ref;
  checkWords(registry, throughSlot === undefined ? [ref.type] : [ref.type, throughSlot.usedBy.type], min);
  const parsed = parsePrincipal(principal);
  if (throughSlot !== undefined) {
    if (parsed?.kind === "key") {
      throw wrongQuestion("A key works through no slot. Ask about a person or the organisation.");
    }
    if (throughSlot.usedBy.organisationId !== organisationId) {
      throw wrongQuestion("The using thing belongs to another organisation than the used one.");
    }
    if (typeof throughSlot.slot !== "string" || throughSlot.slot === "") {
      throw wrongQuestion("Say which slot is meant.");
    }
  }
  // A slot gives `use` and never more.
  const throughIt = async (starter: readonly string[]): Promise<boolean> =>
    throughSlot !== undefined && reaches("use", min) && slotGives(sources, ref, starter, throughSlot);

  if (parsed?.kind === "user" && parsed.id !== null) {
    const { get, callers } = await askPersons(sources, { organisationId, userIds: [parsed.id], things: [ref], min });
    const answer = get(parsed.id, ref);
    const person = callers.get(parsed.id);
    if (answer !== "no" || !person || person.organisationId !== organisationId) return answer;
    return (await throughIt(person.principals)) ? "yes" : "no";
  }
  const keyId = parsed?.kind === "key" ? parsed.id : null;
  if (parsed === null || (parsed.kind !== "org" && keyId === null)) {
    throw new AccessUsageError("PRINCIPAL_INVALID", "Only a person, an organisation or a key can be asked about.");
  }
  if (parsed.kind === "org" && parsed.organisationId !== organisationId) return "no";

  const loaded = await loadLive(sources, ref);
  if (loaded === null) return "no";
  const caller: Caller =
    keyId === null
      ? // The company and nothing else: the job's own principal must not open anything here.
        { ...servicePrincipals(registry.productKey, organisationId), principals: [P.org(organisationId)] }
      : withLabGroups(keyPrincipals({ id: keyId, organisationId, scopes: [] }), registry);
  const listed = reaches(levelJudge(organisationId, caller)(loaded.thing, loaded.parent), min);
  if (!listed && !(await throughIt(caller.principals))) return "no";
  return bothSay(log, parsed.kind, [
    ...(keyId === null ? [] : [keyIsLive ? () => keyIsLive(organisationId, keyId) : null]),
    organisationHasProduct ? () => organisationHasProduct(organisationId) : null,
  ]);
}

/** The persons behind principals. A list that is cut, or that nobody could give, leaves a gap. */
async function membersBehind(
  sources: AudienceSources,
  organisationId: string,
  principals: readonly string[],
): Promise<Audience> {
  const read = membersReader(sources, organisationId);
  const { log } = sources;
  let complete = true;
  const lists = await each(principals, async (principal): Promise<readonly string[]> => {
    const parsed = parsePrincipal(principal);
    if (parsed?.kind === "user") return parsed.id === null ? [] : [parsed.id];
    const members = await read(principal).catch(() => null);
    if (members === null) {
      complete = false;
      log({
        level: "warn",
        code: "ACCESS_MEMBERS_UNKNOWN",
        message: "Nobody could tell who is in a group. What is meant for its members waits.",
        detail: { kind: parsed?.kind ?? "unknown" },
      });
      return [];
    }
    if (members.truncated) complete = false;
    logCutList(log, principal, members, "What is meant for the others waits.");
    return members.userIds;
  });
  return { userIds: [...new Set(lists.flat())], complete };
}

/** Of these persons, those who really reach `min` today. */
async function whoReaches(
  sources: AudienceSources,
  { thing, parent }: LoadedThing,
  named: Audience,
  min: MinLevel,
): Promise<Audience> {
  const { organisationId } = thing;
  const persons = [...new Set(named.userIds.map((userId) => userId.toLowerCase()))].filter(isPersonId);
  const callers = await callersOf(sources, organisationId, persons);
  return {
    userIds: persons.filter((userId) => {
      const caller = callers.get(userId);
      return caller ? reaches(levelJudge(organisationId, caller)(thing, parent), min) : false;
    }),
    complete: named.complete && callers.size === persons.length,
  };
}

const PERSONAL: readonly string[] = ["user", "org", "team", "platform_group", "lab_group"];

/**
 * The principals on the lists that count, own and inherited, which can give a person at least `min`.
 * The highest entry wins, so whoever reaches `min` stands behind one of them.
 */
function principalsWith(thing: AccessThing, parent: AccessThing | null, min: MinLevel): string[] {
  const keys = [...thing.accessKeys, ...(thing.inherits && parent !== null ? parent.accessKeys : [])];
  const found = new Set<string>();
  for (const key of countingKeys(keys, atRest(thing, parent))) {
    const entry = decodeParsed(key);
    if (entry === null || !reaches(entry.level === "own" ? "owner" : entry.level, min)) continue;
    const { kind, organisationId, principal } = entry.parsed;
    // A principal of another organisation counts for nobody here, so it leaves no gap either.
    if (!PERSONAL.includes(kind) || (organisationId !== null && organisationId !== thing.organisationId)) continue;
    found.add(principal);
  }
  return [...found];
}

/** Everybody behind the list who really has `min` now. Runs, keys and `public` are no persons. */
export async function peopleBehind(
  sources: AudienceSources,
  question: { ref: ThingRef; min: MinLevel },
): Promise<Audience> {
  const { ref, min } = question;
  checkWords(sources.registry, [ref.type], min);
  const loaded = await loadLive(sources, ref);
  if (loaded === null) return { userIds: [], complete: true };
  const principals = principalsWith(loaded.thing, loaded.parent, min);
  return whoReaches(sources, loaded, await membersBehind(sources, ref.organisationId, principals), min);
}

/** The thing whose owner or place decides: the parent for a contained thing without its own (5.3). */
function deciding({ thing, parent }: LoadedThing): AccessThing {
  return thing.ownerUserId === null && thing.managedBy === null && parent !== null ? parent : thing;
}

/**
 * The owner, else the members of the place that manages the thing. For the files of this folder, and
 * not in the barrel: it does not say whether they still see the thing.
 */
export async function ownersOf(
  loaded: LoadedThing,
  membersOf: (principal: string) => Promise<readonly string[]>,
): Promise<string[]> {
  const { ownerUserId, managedBy } = deciding(loaded);
  if (ownerUserId !== null) return isPersonId(ownerUserId) ? [ownerUserId] : [];
  return managedBy === null ? [] : [...(await membersOf(managedBy))];
}

/** Who hears about the thing: the owner, else the managers of the place. Only who can see it. */
export async function whoHears(sources: AudienceSources, ref: ThingRef): Promise<Audience> {
  checkWords(sources.registry, [ref.type], "see");
  const loaded = await loadLive(sources, ref);
  if (loaded === null) return { userIds: [], complete: true };
  let complete = true;
  const userIds = await ownersOf(loaded, async (place) => {
    const members = await membersBehind(sources, ref.organisationId, [place]);
    complete = members.complete;
    return members.userIds;
  });
  return whoReaches(sources, loaded, { userIds, complete }, "see");
}

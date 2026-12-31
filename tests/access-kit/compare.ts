/**
 * Before and after (SPEC-access-core 19.3): the frozen rule of 1.18.0 against `levelOf`, and the
 * recorded answers of the routes against each other. Every difference has to match one entry of
 * the accepted list. Nobody extends that list to make a run pass; only the lead does.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { canEdit, canSee, isOwner, normaliseVisibility } from "./legacy-rule/rules";
import type { RuleContext } from "./legacy-rule/types";
import { companyKeyCaller, givesGroups, type GroupRule } from "./actors";
import { personOf, type PlatformExport } from "./map";
import type { AccessContext, AccessRule, AccessThing, Caller, LabPrincipals, Level } from "./rule";
import type { Recorded } from "./record";

/* ----------------------------------------------------------------------- accepted list */

export type DifferenceStatus = "decided" | "follows" | "own_choice";
const STATUSES: readonly string[] = ["decided", "follows", "own_choice"];

/**
 * Why the mapping of 19.1 itself makes a difference for a person. The tool finds it in the data;
 * it accepts nothing.
 * - `owner_spelling`: the person is the owner, but today's column holds the id in upper case.
 * - `ownerless`: today's owner is no person and a team or the company has it; the person is one of
 *   the managers the contract names.
 * - `ownerless_team_of_place`: today's owner is no person and a team has it, in one of the products of
 *   the platform itself, where the organisation admins may be its place (24z.8a); the person is one of them.
 * - `ownerless_shared_by_name`: today's owner is no person, no team or company has it, and active
 *   people were let in by name; the person is one of the admins of the place.
 * - `clearing`: no owner and nobody to manage it, so nobody sees it.
 * - `inherits_parent`: the person owns the parent, the thing inherits from it, and its own list
 *   alone would not make him the owner.
 */
export type DifferenceCause =
  | "owner_spelling"
  | "ownerless"
  | "ownerless_team_of_place"
  | "ownerless_shared_by_name"
  | "clearing"
  | "inherits_parent";
const CAUSES: readonly string[] = [
  "owner_spelling",
  "ownerless",
  "ownerless_team_of_place",
  "ownerless_shared_by_name",
  "clearing",
  "inherits_parent",
];

/** Which computed differences an entry covers. Without it the entry only documents. */
export type DifferenceMatch =
  | {
      layer: "rule";
      who: string[];
      before: string[];
      after: string[];
      /** Only where the company had switched "only me" off. */
      frozen?: true;
      /** Only differences with this cause. Without it "team, edit -> own" would cover every member. */
      cause?: DifferenceCause;
    }
  | {
      layer: "route";
      fn: string[];
      /** The callers of the record. `["all"]` means every caller, but only with `count-smaller`. */
      who: string[];
      /** Exact words. Both empty with `count-smaller`, which compares the numbers instead. */
      before: string[];
      after: string[];
      /**
       * How before and after are compared. `exact` (also without this member): the words of the two
       * lists. `count-smaller`: the count of the answer fell, whatever the numbers are (24z.25 b).
       */
      match?: RouteComparison;
      /** The key of the one product whose functions `fn` means, in an entry for several products. */
      product?: string;
    };
export type RouteComparison = "exact" | "count-smaller";
const COMPARISONS: readonly unknown[] = ["exact", "count-smaller"];
const MATCH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  rule: ["layer", "who", "before", "after", "frozen", "cause"],
  route: ["layer", "who", "before", "after", "fn", "product", "match"],
};

export interface AcceptedDifference {
  id: string;
  /** `all`, `labs`, or product keys with commas between them. */
  product: string;
  type: string;
  who: string;
  before: string;
  after: string;
  reason: string;
  status: DifferenceStatus;
  source: string;
  match?: DifferenceMatch[];
}

const FIELDS = ["id", "product", "type", "who", "before", "after", "reason", "status", "source"] as const;
export const ACCEPTED_FILE = "accepted-differences.json";

/** Reads the list from the kit's own folder, so that the sync check of the product guards it. */
export function loadAccepted(kitFolder: string): AcceptedDifference[] {
  if (!existsSync(join(kitFolder, "legacy-rule", "rules.ts"))) {
    throw new Error("access-kit: kitFolder is not the folder of the access kit.");
  }
  return parseAccepted(JSON.parse(readFileSync(join(kitFolder, ACCEPTED_FILE), "utf8")));
}

/** Refuses the whole list when one entry is not complete. */
export function parseAccepted(value: unknown): AcceptedDifference[] {
  if (!Array.isArray(value)) throw new Error("access-kit: the accepted list is no list.");
  const seen = new Set<string>();
  return value.map((entry: Record<string, unknown>, index) => {
    const name = typeof entry?.id === "string" && entry.id !== "" ? entry.id : `number ${index + 1}`;
    for (const field of FIELDS) {
      const text = entry?.[field];
      if (typeof text !== "string" || text.trim() === "") {
        throw new Error(`access-kit: the accepted difference ${name} has no ${field}. The list is refused.`);
      }
    }
    if (!STATUSES.includes(entry.status as string)) {
      throw new Error(`access-kit: the accepted difference ${name} has the unknown status "${String(entry.status)}". The list is refused.`);
    }
    if (seen.has(name)) throw new Error(`access-kit: the accepted difference ${name} is there twice. The list is refused.`);
    seen.add(name);
    if (entry.match !== undefined) checkMatch(name, entry.match);
    return entry as unknown as AcceptedDifference;
  });
}

/** A misspelt restriction would silently cover more than the entry says. */
function checkMatch(name: string, value: unknown): void {
  const refuse = (what: string) => new Error(`access-kit: the match of the accepted difference ${name} ${what}. The list is refused.`);
  if (!Array.isArray(value)) throw refuse("is no list");
  for (const match of value as Array<Record<string, unknown>>) {
    const fields = Object.entries(MATCH_FIELDS).find(([layer]) => layer === match?.layer)?.[1];
    if (fields === undefined) throw refuse("has an unknown layer");
    const unknown = Object.keys(match).find((field) => !fields.includes(field));
    if (unknown !== undefined) throw refuse(`has the unknown field "${unknown}"`);
    if (match.cause !== undefined && !CAUSES.includes(match.cause as string)) throw refuse(`has the unknown cause "${String(match.cause)}"`);
    if (match.layer === "route" && (!Array.isArray(match.fn) || match.fn.length === 0)) throw refuse("names no function");
    if (match.product !== undefined && !(typeof match.product === "string" && /^[a-z][a-z0-9_]*$/.test(match.product))) {
      throw refuse("has a product that is no product key");
    }
    if ("match" in match && !COMPARISONS.includes(match.match)) throw refuse(`has the unknown comparison "${String(match.match)}"`);
    if (match.match === "count-smaller") {
      const { who } = match;
      if (!Array.isArray(who) || who.length === 0 || who.some((one) => typeof one !== "string" || one === "")) throw refuse("names no caller");
      const empty = (words: unknown) => Array.isArray(words) && words.length === 0;
      // Words nobody compares would read like a limit that is not there.
      if (!empty(match.before) || !empty(match.after)) throw refuse("needs an empty before and after, because count-smaller compares no words");
    }
  }
}

/** The four products that are no Lab (section 4 of the contract). */
const CORE = ["suite", "horaizon", "brain", "connections"];

export function forProduct(accepted: readonly AcceptedDifference[], productKey: string): AcceptedDifference[] {
  const its = accepted.filter(({ product }) => {
    const named = product.split(",").map((one) => one.trim());
    return named.includes("all") || named.includes(productKey) || (named.includes("labs") && !CORE.includes(productKey));
  });
  // Two products may give a function the same name. What one of them may change says nothing about the other.
  const elsewhere = (match: DifferenceMatch) => match.layer === "route" && match.product !== undefined && match.product !== productKey;
  return its.map((entry) => (entry.match?.some(elsewhere) ? { ...entry, match: entry.match.filter((match) => !elsewhere(match)) } : entry));
}

/* ------------------------------------------------------------------------ rule to rule */

/** `own-locked`: the owner of a private thing in a company that switched "only me" off. */
export type Seen = "nothing" | "see" | "edit" | "own" | "own-locked";

/** One thing as the rule of today reads it. */
export interface LegacyThing {
  type: string;
  id: string;
  ownerUserId: string | null;
  visibility: string | null;
  collectionId: string | null;
}

/** One thing before and after. */
export interface ComparedThing {
  today: LegacyThing;
  /** What the rule of today really asks, when that is another thing (the one it lies in). */
  judged?: LegacyThing;
  thing: AccessThing;
  parent: AccessThing | null;
  /** Of the parent today, for the word `parent-owner`. */
  parentOwnerUserId?: string | null;
}

/** What a product asks today, when that is not the container rule on the thing's own columns. */
export type LegacyJudge = (context: RuleContext, thing: LegacyThing) => Seen;

export interface Difference {
  layer: "rule" | "route";
  /** The function, for a route. */
  fn?: string;
  type: string | null;
  id: string | null;
  /** The relation of the person to the thing, or the kind of machine. */
  who: string;
  userId?: string;
  before: string;
  after: string;
  frozen?: true;
  cause?: DifferenceCause;
  /** The id of the accepted entry, or `null`: then the migration stops. */
  accepted: string | null;
}

export interface CompareResult {
  compared: number;
  differences: Difference[];
  /** The part no entry explains. Not empty = stop. */
  unexplained: Difference[];
}

export function legacyJudge(context: RuleContext, thing: LegacyThing): Seen {
  if (context.productRole === null || context.productRole === undefined) return "nothing";
  const container = { ...thing, visibility: thing.visibility as never };
  if (!canSee(context, thing.type, container)) return "nothing";
  const edits = canEdit(context, thing.type, container);
  if (isOwner(context, thing)) return edits ? "own" : "own-locked";
  return edits ? "edit" : "see";
}

export function seenWith(level: Level | null): Seen {
  if (level === null) return "nothing";
  if (level === "owner") return "own";
  return level === "change" ? "edit" : "see";
}

export interface CompareRulesInput {
  rule: GroupRule;
  productKey: string;
  exported: PlatformExport;
  things: readonly ComparedThing[];
  accepted: readonly AcceptedDifference[];
  judge?: LegacyJudge;
  labPrincipals?: LabPrincipals;
  adminLikeGroups?: readonly string[];
  /** The names of the registry: keys and agents of a team or the company carry these groups from the move on. */
  groupsWithoutPerson?: readonly string[];
  /** Company keys: today they see what the whole organisation sees. */
  companyKeyIds?: readonly string[];
  /** Machines only this product knows. */
  machines?: ReadonlyArray<{ who: string; caller: Caller; judge(thing: LegacyThing): Seen }>;
}

/** What the platform answers about one person today, from the export. */
export function contextFromExport(exported: PlatformExport, userId: string): AccessContext | null {
  const member = exported.members.find((one) => one.userId === userId && one.active);
  if (member === undefined) return null;
  const granted: Record<string, { view: string[]; edit: string[] }> = {};
  for (const grant of exported.grants) {
    if (grant.userId !== userId) continue;
    const lists = (granted[grant.type] ??= { view: [], edit: [] });
    lists[grant.level === "edit" ? "edit" : "view"].push(grant.id);
  }
  return {
    userId,
    organisationId: exported.organisationId,
    email: "",
    orgRole: member.orgRole,
    productRole: member.productRole,
    governed: exported.settings.governed,
    accessMode: exported.settings.accessMode,
    mayPublish: member.productRole === "product_admin",
    releaseStep: null,
    collections: exported.teams.flatMap((team) => {
      const mine = team.archived ? undefined : team.members.find((one) => one.userId === userId);
      return mine === undefined ? [] : [{ id: team.id, name: "", isOwner: mine.role === "manager", role: mine.role }];
    }),
    grantedIds: granted,
    personalAllowed: exported.settings.personalAllowed,
    membersMayShareOrg: exported.settings.membersMayShareOrg,
    membersMayCreateCollections: exported.settings.membersMayCreateCollections,
    source: "platform",
    productRoleSource: "platform",
  } as AccessContext;
}

export async function compareRules(input: CompareRulesInput): Promise<CompareResult> {
  const { rule, exported, things, productKey, labPrincipals, adminLikeGroups, groupsWithoutPerson } = input;
  const judge = input.judge ?? legacyJudge;
  const list = forProduct(input.accepted, productKey);
  const org = exported.organisationId;
  const result: CompareResult = { compared: 0, differences: [], unexplained: [] };
  const frozen = !exported.settings.personalAllowed;

  const ask = (
    who: (one: ComparedThing) => string,
    caller: Caller,
    before: (thing: LegacyThing) => Seen,
    userId?: string,
  ): void => {
    for (const one of things) {
      result.compared += 1;
      const was = before(one.judged ?? one.today);
      const is = seenWith(rule.levelOf(one.thing, org, caller, one.parent));
      if (was === is) continue;
      const cause = userId === undefined ? undefined : causeOf(rule, one, userId, is, productKey, exported, caller);
      const isPrivate = !["COLLECTION", "ORGANISATION"].includes(normaliseVisibility(one.today.visibility) ?? "");
      keep(result, list, {
        layer: "rule",
        type: one.today.type,
        id: one.today.id,
        who: who(one),
        ...(userId === undefined ? {} : { userId }),
        before: was,
        after: is,
        ...(frozen && isPrivate ? { frozen: true as const } : {}),
        ...(cause === undefined ? {} : { cause }),
      });
    }
  };

  for (const member of exported.members) {
    const context = contextFromExport(exported, member.userId);
    if (context === null) continue;
    const caller = await rule.principalsOf(context, { productKey, mode: "session", labPrincipals, adminLikeGroups });
    ask((one) => relationOf(context, one), caller, (thing) => judge(context, thing), member.userId);
  }

  // The three old forms of an agent (24.13): the old rule knows them as a person, a team or the
  // company. A machine is never an owner, so `own` and `edit` are the same word for it.
  const machine = (seen: Seen): Seen => (seen === "own" ? "edit" : seen === "own-locked" ? "see" : seen);
  const nobody: RuleContext = {
    userId: "",
    orgRole: "member",
    productRole: "user",
    collections: [],
    grantedIds: {},
    personalAllowed: exported.settings.personalAllowed,
    membersMayShareOrg: false,
  };
  const agent = (agt: { level: "private" | "collection" | "organisation"; owner?: string; col?: string }) =>
    rule.runPrincipals(
      { typ: "beyondles-obo+jwt", cp: "horaizon", org, iat: Math.floor(Date.now() / 1000), agt: { id: org, ...agt } },
      {
        person: async (_org, userId) => contextFromExport(exported, userId) as AccessContext,
        organisationHasProduct: async () => true,
      },
      { productKey, labPrincipals, adminLikeGroups, ...(givesGroups(rule, input) ? { groupsWithoutPerson } : {}) },
    );
  ask(() => "agent:organisation", await agent({ level: "organisation" }), (thing) => machine(judge(nobody, thing)));
  for (const team of exported.teams.filter((one) => !one.archived)) {
    const context = { ...nobody, collections: [{ id: team.id }] };
    ask(() => "agent:team", await agent({ level: "collection", col: team.id }), (thing) => machine(judge(context, thing)));
  }
  for (const id of input.companyKeyIds ?? []) {
    const caller = companyKeyCaller(rule, { id, organisationId: org, scopes: ["*"] }, input);
    ask(() => "key", caller, (thing) => machine(judge(nobody, thing)));
  }
  for (const one of input.machines ?? []) ask(() => one.who, one.caller, one.judge);
  return result;
}

/** Only what the table of 19.1 and the inheritance of 5.3 say, read from the data. Anything else has no cause. */
function causeOf(
  rule: AccessRule,
  one: ComparedThing,
  userId: string,
  is: Seen,
  productKey: string,
  exported: PlatformExport,
  caller: Caller,
): DifferenceCause | undefined {
  const asked = one.judged ?? one.today;
  // Whose list decides: its own, or the one of the thing it lies in.
  const decides = one.thing.inherits ? one.parent : one.thing;
  if (decides === null) return undefined;
  const person = personOf(asked.ownerUserId);
  if (is === "own" && person === userId && asked.ownerUserId !== userId && decides.ownerUserId === userId) return "owner_spelling";
  if (is === "own" && one.thing.inherits && one.parent?.ownerUserId === userId) {
    const alone = rule.levelOf({ ...one.thing, inherits: false }, exported.organisationId, caller, one.parent);
    return alone === "owner" ? undefined : "inherits_parent";
  }
  if (person !== null || personOf(decides.ownerUserId) !== null) return undefined;
  if (is === "nothing") return decides.managedBy === null && decides.accessKeys.length === 0 ? "clearing" : undefined;
  // Owner rights through the group that manages it, and nobody else's.
  if (is !== "own" || decides.managedBy === null || !caller.principals.includes(decides.managedBy)) return undefined;
  const org = exported.organisationId;
  const places = [`group:product-admins:${productKey}:${org}`, `group:org-admins:${org}`];
  const circle = normaliseVisibility(asked.visibility);
  const team = (asked.collectionId ?? "").toLowerCase();
  if (circle === "ORGANISATION") return places.includes(decides.managedBy) ? "ownerless" : undefined;
  if (circle === "COLLECTION" && exported.teams.some((known) => known.id.toLowerCase() === team)) {
    if (decides.managedBy === `group:team-managers:${team}`) return "ownerless";
    // Only in Connections (24z.8a). Everywhere else it belongs to the managers of the team (19.1), and
    // the admins would be a wrong mapping.
    return productKey === "connections" && decides.managedBy === `group:org-admins:${org}` ? "ownerless_team_of_place" : undefined;
  }
  const active = new Set(exported.members.filter((member) => member.active).map((member) => member.userId.toLowerCase()));
  const named = exported.grants.some(
    (grant) => grant.type === asked.type && grant.id === asked.id && active.has(grant.userId.toLowerCase()),
  );
  return named && places.includes(decides.managedBy) ? "ownerless_shared_by_name" : undefined;
}

function relationOf(context: AccessContext, { today: own, judged, parentOwnerUserId }: ComparedThing): string {
  const today = judged ?? own;
  if (isOwner(context, today)) return "owner";
  if (typeof parentOwnerUserId === "string" && parentOwnerUserId === context.userId) return "parent-owner";
  const grants = Object.prototype.hasOwnProperty.call(context.grantedIds, today.type)
    ? (context.grantedIds as Record<string, { view: string[]; edit: string[] }>)[today.type]
    : undefined;
  if (grants?.edit.includes(today.id)) return "grant:edit";
  if (grants?.view.includes(today.id)) return "grant:view";
  const visibility = normaliseVisibility(today.visibility);
  if (visibility === "COLLECTION" && context.collections.some((team) => team.id === today.collectionId)) return "team";
  if (visibility === "ORGANISATION" && context.productRole !== null) return "organisation";
  return "outsider";
}

/* ---------------------------------------------------------------------- route to route */

/** Step 1 of 19.2 against step 1 again after the switch: the same status and the same ids. */
export function compareRoutes(
  before: Recorded,
  after: Recorded,
  accepted: readonly AcceptedDifference[],
): CompareResult {
  const result: CompareResult = { compared: 0, differences: [], unexplained: [] };
  if (before.product !== after.product || before.organisationId !== after.organisationId) {
    throw new Error("access-kit: these two records are not of the same product and organisation.");
  }
  const list = forProduct(accepted, before.product);
  const keyOf = (call: Recorded["calls"][number]) => JSON.stringify([call.fn, call.who, call.type, call.id]);
  const later = new Map(after.calls.map((call) => [keyOf(call), call]));
  const earlier = new Set(before.calls.map(keyOf));
  for (const was of before.calls) {
    result.compared += 1;
    const is = later.get(keyOf(was));
    const about = { layer: "route" as const, fn: was.fn, type: was.type, who: was.who };
    if (is === undefined || is.status !== was.status) {
      keep(result, list, { ...about, id: was.id, before: String(was.status), after: is === undefined ? "not asked" : String(is.status) });
      continue;
    }
    const listed: Difference[] = [];
    for (const id of new Set([...was.ids, ...is.ids])) {
      const [had, has] = [was.ids.includes(id), is.ids.includes(id)];
      if (had === has) continue;
      listed.push(keep(result, list, { ...about, id, before: had ? "listed" : "not listed", after: has ? "listed" : "not listed" }));
    }
    if (was.count !== is.count && !explains(listed, was.count, is.count)) keep(result, list, { ...about, id: null, before: `count ${was.count}`, after: `count ${is.count}` });
  }
  for (const call of after.calls) {
    if (earlier.has(keyOf(call))) continue;
    keep(result, list, { layer: "route", fn: call.fn, type: call.type, who: call.who, id: call.id, before: "not asked", after: String(call.status) });
  }
  return result;
}

/**
 * Do the things that came and went account for the new count, exactly (24u.3)? `listed` are the
 * differences of the same call and caller. One of them that nobody accepted explains nothing, and a
 * count that is not there on one side is no number to add to.
 */
function explains(listed: readonly Difference[], before: number | null, after: number | null): boolean {
  if (before === null || after === null || listed.some((one) => one.accepted === null)) return false;
  const came = listed.filter((one) => one.after === "listed").length;
  return after - before === came - (listed.length - came);
}

function keep(result: CompareResult, accepted: readonly AcceptedDifference[], found: Omit<Difference, "accepted">): Difference {
  const entry = accepted.find((one) => (one.match ?? []).some((match) => covers(match, found)));
  const difference: Difference = { ...found, accepted: entry?.id ?? null };
  result.differences.push(difference);
  if (difference.accepted === null) result.unexplained.push(difference);
  return difference;
}

function covers(match: DifferenceMatch, found: Omit<Difference, "accepted">): boolean {
  if (match.layer !== found.layer) return false;
  if (match.layer === "rule" && match.frozen === true && found.frozen !== true) return false;
  if (match.layer === "rule" && match.cause !== undefined && match.cause !== found.cause) return false;
  if (match.layer === "route" && !match.fn.includes(found.fn ?? "")) return false;
  if (match.layer === "route" && match.match === "count-smaller") {
    return (match.who.includes("all") || match.who.includes(found.who)) && countsFell(found.before, found.after);
  }
  return match.who.includes(found.who) && match.before.includes(found.before) && match.after.includes(found.after);
}

/** A whole number, never a piece of one: with a sign or a fraction a single run of digits says nothing. */
const NUMBER = /(?<![\w.])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w.])/g;

/**
 * Do two answers differ only in numbers, none larger than before and at least one smaller
 * (24z.25 b)? Only for a count: a status is a number as well, and 404 to 200 lets somebody in.
 */
export function countsFell(before: string, after: string): boolean {
  if (!before.startsWith("count ") || before.replace(NUMBER, "#") !== after.replace(NUMBER, "#")) return false;
  const numbers = (text: string) => (text.match(NUMBER) ?? []).map(Number);
  const is = numbers(after);
  const steps = numbers(before).map((was, index) => is[index]! - was);
  return steps.every((step) => step <= 0) && steps.some((step) => step < 0);
}

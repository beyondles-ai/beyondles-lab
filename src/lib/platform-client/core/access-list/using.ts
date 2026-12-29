/**
 * Who uses a thing, and can anybody but one person see or start what uses it (SPEC-access-core 18.1 c)?
 * Asked when a person leaves and when he is erased. Only a proven yes is a yes: doubt never hands a
 * private thing over (owner's decision of 29 Dec 2026). A product that fails to answer is no doubt but
 * an outage, and it throws, so that the same call decides later.
 */
import { needsEntryConsent } from "./consents";
import { idParam, loadThing } from "./executor";
import { quoteIdentifier } from "./filters";
import { P, parsePrincipal } from "./principals";
import {
  AccessUnavailableError,
  type AccessProductClient,
  type AccessRegistry,
  type Log,
  type RunInTransaction,
  type SqlExecutor,
} from "./types";

/** Whose things it is about. */
interface LeavingPerson {
  organisationId: string;
  userId: string;
}
export type OthersCanUse = (usingPrincipal: string) => boolean;

/** Kinds that mean people. A job, a key, a run or a thing says nothing about them (18.1). */
const PEOPLE = ["user", "team", "org", "platform_group", "lab_group", "public"];

/** The proof that a thing is shared: a readable name of somebody else. */
export function provesOthers(principal: string, userId: string): boolean {
  const kind = parsePrincipal(principal)?.kind;
  return kind !== undefined && PEOPLE.includes(kind) && principal !== P.user(userId);
}

/** For the checks that only hold an erasing back and hand nothing over: unreadable counts, too. */
export function meansOthers(principal: string, userId: string): boolean {
  return parsePrincipal(principal) === null || provesOthers(principal, userId);
}

export async function namesOf(
  tx: SqlExecutor,
  organisationId: string,
  type: string,
  ids: readonly string[],
): Promise<{ entries: Map<string, string[]>; using: Map<string, string[]> }> {
  const entries = new Map<string, string[]>();
  const using = new Map<string, string[]>();
  if (ids.length === 0) return { entries, using };
  const add = (map: Map<string, string[]>, id: string, name: string): void => {
    map.set(id, [...(map.get(id) ?? []), name]);
  };
  const params = [organisationId, type, [...ids]];
  const where = "organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[])";
  for (const row of await tx.query<{ id: string; name: string }>(
    `SELECT object_id AS id, principal AS name FROM access_entries WHERE ${where}`,
    params,
  )) {
    add(entries, row.id, row.name);
    if (needsEntryConsent(row.name)) add(using, row.id, row.name);
  }
  for (const row of await tx.query<{ id: string; name: string }>(
    `SELECT DISTINCT object_id AS id, used_by AS name FROM access_consents
      WHERE ${where} AND given_at IS NOT NULL AND ended_at IS NULL`,
    params,
  )) {
    add(using, row.id, row.name);
  }
  return { entries, using };
}

/** What the tables of this product say about who stands behind some using things. */
export interface Reach {
  /** Proven: somebody else can see or start one of them. */
  others: boolean;
  /** One of them could not be judged: it is not there, its type is not known, or a name cannot be read. */
  unclear: boolean;
  /** Using things only somebody else can judge. Complete only while `others` is `false`. */
  elsewhere: string[];
}

/**
 * (c) for using things of this product. One that is used by something itself is followed to its end: his
 * private thing may work for a capability everybody starts.
 */
export async function reachHere(
  tx: SqlExecutor,
  registry: AccessRegistry,
  person: LeavingPerson,
  principals: Iterable<string>,
): Promise<Reach> {
  // Grows while it is walked. A name that is in there already is not walked twice, so a circle ends.
  const names = new Set(principals);
  const elsewhere: string[] = [];
  let unclear = false;
  const isOther = (one: { ownerUserId: string | null; managedBy: string | null }): boolean =>
    one.managedBy !== null || (one.ownerUserId !== null && one.ownerUserId.toLowerCase() !== person.userId.toLowerCase());
  for (const name of names) {
    const own = ownUser(registry, name);
    if (own === null) {
      elsewhere.push(name);
      continue;
    }
    const { type, id } = own;
    const known = Object.prototype.hasOwnProperty.call(registry.types, type);
    const found = known ? await loadThing(tx, registry, { type, id, organisationId: person.organisationId }) : null;
    if (found === null) {
      unclear = true;
      continue;
    }
    const { thing, parent } = found;
    const inherited = thing.inherits ? parent : null;
    const owned = thing.ownerUserId === null && thing.managedBy === null && parent !== null ? parent : thing;
    const its = await namesOf(tx, person.organisationId, type, [id]);
    const above =
      inherited === null ? null : await namesOf(tx, person.organisationId, inherited.type, [inherited.id]);
    const listed = [...its.entries.values(), ...(above?.entries.values() ?? [])].flat();
    if (isOther(owned) || (inherited !== null && isOther(inherited)) || listed.some((one) => provesOthers(one, person.userId))) {
      return { others: true, unclear, elsewhere };
    }
    if (listed.some((one) => parsePrincipal(one) === null)) unclear = true;
    for (const user of [...its.using.values(), ...(above?.using.values() ?? [])].flat()) names.add(user);
  }
  return { others: false, unclear, elsewhere };
}

/**
 * Answers of (c), kept for one run. `true` only when it is proven. What nobody will ever answer reads as
 * `false`: there is no client, the other product has no such thing, the name cannot be read.
 */
export class Users {
  private readonly answers = new Map<string, boolean>();
  /** What another product really spoke about. A `false` for anything else is only a guess. */
  readonly judged = new Set<string>();

  constructor(
    private readonly registry: AccessRegistry,
    private readonly person: LeavingPerson,
    private readonly askedFor: string,
    private readonly products: AccessProductClient | null,
    private readonly log: Log,
  ) {}

  readonly othersCanUse: OthersCanUse = (principal) => this.answers.get(principal) ?? false;

  /** What was said so far about the using things of other products, in the marks of `soleUses`. */
  soleUses(): string[] {
    return [...this.answers.keys()].filter((principal) => ownUser(this.registry, principal) === null).map((principal) => this.marked(principal));
  }

  marked(principal: string): string {
    if (this.othersCanUse(principal)) return provenOthers(principal);
    return this.judged.has(principal) ? principal : notKnownThere(principal);
  }

  /** Throws `AccessUnavailableError` when a product fails to answer: then nothing may be decided yet. */
  async ask(transaction: RunInTransaction, principals: Iterable<string>): Promise<void> {
    const asked = [...new Set(principals)].filter((principal) => !this.answers.has(principal));
    const here = asked.filter((principal) => ownUser(this.registry, principal) !== null);
    const reached = new Map<string, Reach>();
    if (here.length > 0) {
      await transaction(async (tx) => {
        for (const principal of here) {
          reached.set(principal, await reachHere(tx, this.registry, this.person, [principal]));
        }
      });
    }
    // Also those that stand behind his own things.
    const outside = [...asked.filter((principal) => !reached.has(principal)), ...[...reached.values()].flatMap(({ elsewhere }) => elsewhere)];
    const elsewhere = new Map<string, string[]>();
    for (const principal of new Set(outside)) {
      if (this.answers.has(principal)) continue;
      const product = otherProduct(this.registry, principal);
      if (product !== null) elsewhere.set(product, [...(elsewhere.get(product) ?? []), principal]);
    }
    // Every one is asked, so that the failure names all that are silent and not only the first.
    const silent = new Map<string, unknown>();
    for (const [product, usedBy] of elsewhere) {
      try {
        await this.askProduct(product, usedBy);
      } catch (error) {
        silent.set(product, error);
      }
    }
    if (silent.size > 0) {
      const [first] = silent.values();
      const message = first instanceof Error ? first.message : undefined;
      throw new AccessUnavailableError(message, first instanceof AccessUnavailableError ? (first.reason ?? first) : first, [...silent.keys()]);
    }
    for (const [principal, reach] of reached) {
      this.answers.set(principal, reach.others || reach.elsewhere.some(this.othersCanUse));
    }
  }

  private async askProduct(product: string, usedBy: string[]): Promise<void> {
    const unknown = (level: "warn" | "error", message: string, detail: object): void =>
      this.log({ level, code: "ACCESS_OFFBOARDING_USERS_UNKNOWN", message, detail: { product, ...detail } });
    const said = new Map<string, boolean>();
    if (this.products) {
      let silent = 0;
      try {
        const answer = await this.products.thingsSummary(product, this.person.organisationId, {
          userId: this.askedFor,
          usedBy,
          soleUserId: this.person.userId,
        });
        for (const { usedBy: name, othersCanUse } of answer.items) {
          if (!usedBy.includes(name)) continue;
          if (othersCanUse === undefined) silent += 1;
          else {
            said.set(name, othersCanUse);
            this.judged.add(name);
          }
        }
      } catch (error) {
        const why = error instanceof Error ? error.name : "unknown";
        unknown("warn", "A product did not say who else can use its things. Nothing is decided, the same call asks again.", { count: usedBy.length, error: why });
        if (error instanceof AccessUnavailableError) throw error;
        throw new AccessUnavailableError("Another product could not be asked who else can use its things.", error);
      }
      if (silent > 0) {
        unknown("error", "A product knows its things and did not say who else can use them. Nothing is decided, the same call asks again.", { count: silent });
        throw new AccessUnavailableError("Another product did not say who else can use its things.");
      }
    }
    const left = usedBy.filter((name) => !said.has(name)).length;
    if (left > 0) {
      const why = this.products ? "NOT_KNOWN_THERE" : "NOT_CONNECTED";
      unknown("warn", "Nobody can say who else can use some things. What they use does not count as shared.", { count: left, why });
    }
    // Remembered, so that it is asked and told once in a run.
    for (const name of usedBy) this.answers.set(name, said.get(name) ?? false);
  }
}

/** The key of the other product this using thing belongs to. `null`: this product, or no whole name. */
function otherProduct(registry: AccessRegistry, principal: string): string | null {
  const parsed = parsePrincipal(principal);
  const product = parsed?.kind === "cap" ? "horaizon" : parsed?.kind === "thing" ? parsed.productKey : null;
  if (product === null || product === registry.productKey || !parsed?.id) return null;
  return parsed.kind === "thing" && !parsed.type ? null : product;
}

/** What is erased or handed over as one with a thing, and what its list comes from, for `usersOf`. */
export async function aroundThing(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: { type: string; id: string; organisationId: string },
): Promise<{ itself: ThingName; parts: ThingName[]; container: ThingName | null } | null> {
  const found = await loadThing(tx, registry, ref);
  const declared = registry.types[ref.type];
  if (found === null || declared === undefined) return null;
  const parts: ThingName[] = [];
  for (const child of Object.values(registry.types)) {
    if (child.parent?.type !== ref.type) continue;
    const rows = await tx.query<{ id: string }>(
      `SELECT ${quoteIdentifier(child.columns.id)}::text AS id FROM ${quoteIdentifier(child.table)}
        WHERE ${quoteIdentifier(child.parent.column)} = ${idParam(declared, "$1")}`,
      [ref.id],
    );
    parts.push(...rows.map(({ id }) => ({ type: child.name, id })));
  }
  const { thing, parent } = found;
  return {
    itself: { type: ref.type, id: ref.id },
    parts,
    container: thing.inherits && parent !== null ? { type: parent.type, id: parent.id } : null,
  };
}
interface ThingName {
  type: string;
  id: string;
}

/** Every principal that uses one of these things: a `cap:` or `thing:` entry, a slot, a live consent. */
export async function usersOf(tx: SqlExecutor, organisationId: string, things: readonly ThingName[]): Promise<string[]> {
  const ids = new Map<string, string[]>();
  for (const { type, id } of things) ids.set(type, [...(ids.get(type) ?? []), id]);
  const found = new Set<string>();
  for (const [type, its] of ids) {
    for (const names of (await namesOf(tx, organisationId, type, its)).using.values()) {
      for (const name of names) found.add(name);
    }
  }
  return [...found];
}

/** Does this using thing belong to the product of the registry? Then its own tables answer. */
export function ownUser(registry: AccessRegistry, principal: string): { type: string; id: string } | null {
  const parsed = parsePrincipal(principal);
  if (!parsed?.id) return null;
  if (parsed.kind === "cap") return registry.productKey === "horaizon" ? { type: "capability", id: parsed.id } : null;
  return parsed.kind === "thing" && parsed.productKey === registry.productKey && parsed.type
    ? { type: parsed.type, id: parsed.id }
    : null;
}

/** In `soleUses`: the product was asked and does not know this one. A stale reference is doubt, not "only his". */
export const notKnownThere = (principal: string): string => `unknown:${principal}`;

/** In `soleUses`: the product was asked, and others can see or start this one. The only proof there is. */
export const provenOthers = (principal: string): string => `others:${principal}`;

export interface AskSoleUsesInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  organisationId: string;
  userId: string;
  things: ReadonlyArray<{ type: string; id: string }>;
  /** `null`: nobody can be asked. As soon as another product uses one of the things, that throws. */
  products: AccessProductClient | null;
  log: Log;
}

/**
 * For `soleUses` of a purge with the reason `person-erased`: which users of these things, in other
 * products, can nobody but this person see or start? Asks the network, so never call it inside a
 * transaction. `eraseThing` with `products` does it by itself.
 *
 * Throws `AccessUnavailableError` when a product fails to answer or cannot be asked: what follows erases
 * at once, so an open question is no answer. The deletion is "not done", and it is asked again. `products`
 * of the error names the keys of all that did not answer.
 *
 * The answer names every one of them: as it is when only this person can use it, marked `others:cap:…`
 * when others can, marked `unknown:cap:…` when the other product does not know it. Pass the list on as it
 * is. What it does not name was not asked about, and that is doubt like an unknown one: the thing is
 * neither handed over nor erased at once, it waits 30 days (`ERASE_LATER`). Ask for a thing together
 * with everything that is judged with it.
 */
export async function askSoleUses(input: AskSoleUsesInput): Promise<string[]> {
  const { transaction, registry, organisationId, userId, things } = input;
  const using = await transaction(async (tx) => {
    const all: ThingName[] = [];
    for (const { type, id } of things) {
      const around = await aroundThing(tx, registry, { type, id, organisationId });
      if (around !== null) all.push(around.itself, ...around.parts, ...(around.container === null ? [] : [around.container]));
    }
    // Also what works with them through his own things. Each by itself: a yes for one of the things says
    // nothing about the others. Proven here, it is left out: the purge sees it in the same tables.
    const elsewhere = new Set<string>();
    for (const user of await usersOf(tx, organisationId, all)) {
      const reach = await reachHere(tx, registry, { organisationId, userId }, [user]);
      if (!reach.others) for (const principal of reach.elsewhere) elsewhere.add(principal);
    }
    return [...elsewhere];
  });
  if (using.length === 0) return [];
  if (!input.products) {
    const silent = new Set(using.map((principal) => otherProduct(registry, principal)).filter((product) => product !== null));
    throw new AccessUnavailableError("Other products use these things, and there is no client to ask them who else can.", undefined, [...silent]);
  }
  const users = new Users(registry, { organisationId, userId }, userId, input.products, input.log);
  await users.ask(transaction, using);
  return using.map((principal) => users.marked(principal));
}

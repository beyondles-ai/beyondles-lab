/**
 * Who uses a thing, and can anybody but one person see or start what uses it (SPEC-access-core 18.1 c)?
 * Asked when a person leaves and when he is erased. One answer for both: nobody asked and no answer
 * both mean yes, because nothing is erased on a guess.
 */
import { needsEntryConsent } from "./consents";
import { idParam, loadThing } from "./executor";
import { quoteIdentifier } from "./filters";
import { P, parsePrincipal } from "./principals";
import type { AccessProductClient, AccessRegistry, Log, RunInTransaction, SqlExecutor } from "./types";

/** Whose things it is about. */
interface LeavingPerson {
  organisationId: string;
  userId: string;
}
export type OthersCanUse = (usingPrincipal: string) => boolean;

/** Kinds that mean people. A job, a key, a run or a thing says nothing about them (18.1). */
const PEOPLE = ["user", "team", "org", "platform_group", "lab_group", "public"];

export function meansOthers(principal: string, userId: string): boolean {
  const kind = parsePrincipal(principal)?.kind;
  // Unreadable is a doubt, too.
  return kind === undefined || (PEOPLE.includes(kind) && principal !== P.user(userId));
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

/** (c) for using things of this product: can anybody but the person see or start it? */
export async function othersCanUseHere(
  tx: SqlExecutor,
  registry: AccessRegistry,
  person: LeavingPerson,
  type: string,
  id: string,
): Promise<boolean> {
  if (!Object.prototype.hasOwnProperty.call(registry.types, type)) return true;
  const found = await loadThing(tx, registry, { type, id, organisationId: person.organisationId });
  if (found === null) return true;
  const { thing, parent } = found;
  const inherited = thing.inherits ? parent : null;
  const owned = thing.ownerUserId === null && thing.managedBy === null && parent !== null ? parent : thing;
  if (owned.ownerUserId !== person.userId || (inherited !== null && inherited.ownerUserId !== person.userId)) return true;
  const its = await namesOf(tx, person.organisationId, type, [id]);
  const above =
    inherited === null ? null : await namesOf(tx, person.organisationId, inherited.type, [inherited.id]);
  // Used by something itself: who stands behind that is one question too far, so it counts.
  if (its.using.size > 0 || (above?.using.size ?? 0) > 0) return true;
  return [...(its.entries.get(id) ?? []), ...(above?.entries.values() ?? [])]
    .flat()
    .some((principal) => meansOthers(principal, person.userId));
}

/** Answers of (c), kept for one run. Nobody asked and no answer both read as `true`. */
export class Users {
  private readonly answers = new Map<string, boolean>();

  constructor(
    private readonly registry: AccessRegistry,
    private readonly person: LeavingPerson,
    private readonly askedFor: string,
    private readonly products: AccessProductClient | null,
    private readonly log: Log,
  ) {}

  readonly othersCanUse: OthersCanUse = (principal) => this.answers.get(principal) ?? true;

  async ask(transaction: RunInTransaction, principals: Iterable<string>): Promise<void> {
    const here: Array<{ principal: string; type: string; id: string }> = [];
    const elsewhere = new Map<string, string[]>();
    for (const principal of new Set(principals)) {
      if (this.answers.has(principal)) continue;
      const own = ownUser(this.registry, principal);
      if (own !== null) {
        here.push({ principal, ...own });
        continue;
      }
      const parsed = parsePrincipal(principal);
      const product = parsed?.kind === "cap" ? "horaizon" : parsed?.kind === "thing" ? parsed.productKey : null;
      if (product === null || product === this.registry.productKey || !parsed?.id) continue;
      if (parsed.kind === "thing" && !parsed.type) continue;
      elsewhere.set(product, [...(elsewhere.get(product) ?? []), principal]);
    }
    if (here.length > 0) {
      await transaction(async (tx) => {
        for (const { principal, type, id } of here) {
          this.answers.set(principal, await othersCanUseHere(tx, this.registry, this.person, type, id));
        }
      });
    }
    for (const [product, usedBy] of elsewhere) {
      try {
        const answer = await this.products?.thingsSummary(product, this.person.organisationId, {
          userId: this.askedFor,
          usedBy,
          soleUserId: this.person.userId,
        });
        for (const item of answer?.items ?? []) {
          if (usedBy.includes(item.usedBy)) this.answers.set(item.usedBy, item.othersCanUse !== false);
        }
      } catch (error) {
        this.log({
          level: "warn",
          code: "ACCESS_OFFBOARDING_USERS_UNKNOWN",
          message: "A product did not say who else can use its things. The things they use count as shared.",
          detail: { product, count: usedBy.length, error: error instanceof Error ? error.name : "unknown" },
        });
      }
    }
  }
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

export interface AskSoleUsesInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  organisationId: string;
  userId: string;
  things: ReadonlyArray<{ type: string; id: string }>;
  /** `null`: nobody can be asked, so everything another product uses counts as used by others. */
  products: AccessProductClient | null;
  log: Log;
}

/**
 * For `soleUses` of a purge with the reason `person-erased`: which users of these things, in other
 * products, can nobody but this person see or start? Asks the network, so never call it inside a
 * transaction. `eraseThing` with `products` does it by itself.
 */
export async function askSoleUses(input: AskSoleUsesInput): Promise<string[]> {
  const { transaction, registry, organisationId, userId, things } = input;
  const using = await transaction(async (tx) => {
    const all: ThingName[] = [];
    for (const { type, id } of things) {
      const around = await aroundThing(tx, registry, { type, id, organisationId });
      if (around !== null) all.push(around.itself, ...around.parts, ...(around.container === null ? [] : [around.container]));
    }
    return (await usersOf(tx, organisationId, all)).filter((principal) => ownUser(registry, principal) === null);
  });
  const users = new Users(registry, { organisationId, userId }, userId, input.products, input.log);
  if (using.length > 0) await users.ask(transaction, using);
  return using.filter((principal) => !users.othersCanUse(principal));
}

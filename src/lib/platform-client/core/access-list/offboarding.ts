/**
 * A person leaves (SPEC-access-core 18.1), the nightly purge (14) and the deletion of a person in
 * the tables of the lists (18.5).
 *
 * The groups are decided here and nowhere else. The one thing that must never happen is that
 * something others work with is erased, so every doubt ends in `shared`: that goes on a list for
 * a human and erases nothing.
 *
 * Every step is a transaction of at most 200 things. A run that was cut off is simply started
 * again. Other products are asked between the transactions, never inside one.
 */
import { ENTRY_CONSENT, endConsents, endNobodyAsked, listedPrincipals, loadConsents, needsEntryConsent } from "./consents";
import { idParam, isThingId, isUuid, loadThing, loadThings, lockThing, type LoadedThing } from "./executor";
import { quoteIdentifier } from "./filters";
import { atRest, levelOf } from "./levels";
import { countPeople, membersReader, type MembersSource } from "./members";
import { P, parsePrincipal } from "./principals";
import {
  AccessUsageError,
  type AccessConsent,
  type AccessProductClient,
  type AccessRegistry,
  type Caller,
  type Log,
  type OffboardingExecuteAnswer,
  type OffboardingExecuteBody,
  type OffboardingFacts,
  type OffboardingGroup,
  type OffboardingInventoryAnswer,
  type OffboardingInventoryBody,
  type OffboardingReinstateAnswer,
  type OffboardingReinstateBody,
  type OwnedSharedAnswer,
  type PurgeDueResult,
  type Ref,
  type RegisteredType,
  type RunInTransaction,
  type SqlExecutor,
  type SystemCaller,
  type ThingRef,
  type WriteAccessResult,
} from "./types";
import { consentSave, recordConsentChanges, writeAccess } from "./write";

/** 18.1: things per transaction. */
const PAGE = 200;
/** 18.1: rows of the shared list. The rest is a number. */
const LIST_MAX = 500;
/** For NOT NULL columns of a person who is deleted. Nobody has this id. */
const NOBODY = "00000000-0000-0000-0000-000000000000";

/**
 * Rows of `access_offboarding_items` that stand for no thing. With a hyphen, so that no type of
 * a registry can have the name.
 */
const MARK = {
  /** One freeze of company keys: `object_id` is its time, `access_version` the number of keys. */
  keys: "company-keys",
  /** An inventory went through to its end. A person may own nothing, so the rows alone do not say it. */
  listed: "case-listed",
  /** The person came back: nothing is locked or handed over for this case any more. */
  closed: "case-closed",
  /** `access_version` counts the entries taken away, over all runs of execute. */
  removed: "entries-removed",
} as const;
const THINGS_ONLY = "position('-' in object_type) = 0";

export interface OffboardingRefusal {
  ok: false;
  status: number;
  /** `CASE_CLOSED`, `CASE_MISMATCH`, `INVENTORY_REQUIRED`, `SUCCESSOR_REQUIRED`, `TARGET_NOT_ELIGIBLE`, `VALIDATION`. */
  code: string;
}
type Result<T> = { ok: true; answer: T } | OffboardingRefusal;

interface CaseBody {
  caseId: string;
  organisationId: string;
  userId: string;
}

const no = (status: number, code: string): OffboardingRefusal => ({ ok: false, status, code });

function wellFormed(body: CaseBody): boolean {
  return isUuid(body.caseId) && isUuid(body.organisationId) && isUuid(body.userId);
}

/**
 * First step of every transaction of a case: one at a time, and only for the person it was opened
 * for. An inventory that was still running when the person came back stops here.
 */
async function openCase(tx: SqlExecutor, body: CaseBody, evenClosed = false): Promise<OffboardingRefusal | null> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 453))::text AS locked", [body.caseId]);
  const rows = await tx.query<{ other: boolean | null; closed: boolean | null }>(
    `SELECT bool_or(user_id <> $2 OR organisation_id <> $3) AS other, bool_or(object_type = '${MARK.closed}') AS closed
       FROM access_offboarding_items WHERE case_id = $1::text::uuid`,
    [body.caseId, body.userId, body.organisationId],
  );
  if (rows[0]?.other === true) return no(409, "CASE_MISMATCH");
  return rows[0]?.closed === true && !evenClosed ? no(409, "CASE_CLOSED") : null;
}

/** Contained types first: whether a parent goes to the list depends on what lies in it. */
function typesInOrder(registry: AccessRegistry): RegisteredType[] {
  return Object.values(registry.types).sort(
    (a, b) => Number(a.parent === undefined) - Number(b.parent === undefined) || (a.name < b.name ? -1 : 1),
  );
}

const systemCaller = (service: SystemCaller["service"], organisationId: string): SystemCaller => ({
  system: true,
  service,
  organisationId,
});

/* ---------------------------------------------------------------------------- the groups */

/** What is known about one thing of the person, itself and through what lies in it. */
interface Looked {
  loaded: LoadedThing;
  /** (a), (b), (d), (e), (f): one of them is enough. */
  shared: boolean;
  /** (a) alone, for the person's own outside accounts. */
  listed: boolean;
  /** (c): whoever uses it, to be asked. */
  using: Set<string>;
  /** `false` = no date of erasure, because nobody said that it may go. */
  erasable: boolean;
  facts: OffboardingFacts | null;
}
type OthersCanUse = (usingPrincipal: string) => boolean;

/** Kinds that mean people. A job, a key, a run or a thing says nothing about them (18.1). */
const PEOPLE = ["user", "team", "org", "platform_group", "lab_group", "public"];

function meansOthers(principal: string, userId: string): boolean {
  const kind = parsePrincipal(principal)?.kind;
  // Unreadable is a doubt, too.
  return kind === undefined || (PEOPLE.includes(kind) && principal !== P.user(userId));
}

async function namesOf(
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

async function factsOf(
  tx: SqlExecutor,
  declared: RegisteredType,
  ids: readonly string[],
): Promise<ReadonlyMap<string, OffboardingFacts> | null> {
  return declared.offboardingFacts === undefined || ids.length === 0 ? null : declared.offboardingFacts(tx, ids);
}

/**
 * Reads a page of things of one type. `sharedInside` holds the contained things of this person
 * that go to the successor: their parent goes with them.
 */
async function look(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: RegisteredType,
  person: Pick<CaseBody, "organisationId" | "userId">,
  ids: readonly string[],
  sharedInside: ReadonlySet<string>,
): Promise<Map<string, Looked>> {
  const { organisationId, userId } = person;
  const things = await loadThings(tx, registry, type.name, organisationId, ids);
  const names = await namesOf(tx, organisationId, type.name, ids);
  const facts = await factsOf(tx, type, ids);
  const parentIds = [...things.values()].flatMap(({ thing, parent }) =>
    thing.inherits && parent !== null ? [parent.id] : [],
  );
  const above =
    type.parent === undefined ? null : await namesOf(tx, organisationId, type.parent.type, [...new Set(parentIds)]);
  // A thing that inherits carries no stamp of its own while it is inside: its parent answers "ever shared" (24u.2).
  const aboveRows =
    type.parent === undefined || parentIds.length === 0
      ? null
      : await loadThings(tx, registry, type.parent.type, organisationId, [...new Set(parentIds)]);
  const found = new Map<string, Looked>();
  for (const [id, loaded] of things) {
    const { thing, parent } = loaded;
    const its = facts?.get(id) ?? null;
    const inherited = thing.inherits && parent !== null ? parent : null;
    const listed =
      [...(names.entries.get(id) ?? []), ...(inherited === null ? [] : (above?.entries.get(inherited.id) ?? []))].some(
        (principal) => meansOthers(principal, userId),
      ) ||
      (inherited !== null && inherited.ownerUserId !== userId);
    found.set(id, {
      loaded,
      listed,
      shared:
        listed ||
        loaded.firstSharedAt !== null ||
        (inherited !== null && (aboveRows?.get(inherited.id)?.firstSharedAt ?? null) !== null) ||
        its?.holdsOutsiderData === true ||
        its?.hasScheduled === true,
      using: new Set([
        ...(names.using.get(id) ?? []),
        ...(inherited === null ? [] : (above?.using.get(inherited.id) ?? [])),
      ]),
      erasable: its !== null && type.retention !== undefined,
      facts: its,
    });
  }

  for (const child of Object.values(registry.types)) {
    if (child.parent?.type !== type.name || things.size === 0) continue;
    const { columns } = child;
    const rows = await tx.query<{ id: string; parent: string; owner: string | null; managed: string | null; first: unknown }>(
      `SELECT ${quoteIdentifier(columns.id)}::text AS id, ${quoteIdentifier(child.parent.column)}::text AS parent,
              ${quoteIdentifier(columns.ownerUserId)}::text AS owner, ${quoteIdentifier(columns.managedBy)} AS managed,
              ${quoteIdentifier(columns.firstSharedAt)} AS first
         FROM ${quoteIdentifier(child.table)}
        WHERE ${quoteIdentifier(child.parent.column)} = ANY(${type.idType === "uuid" ? "$1::text[]::uuid[]" : "$1::text[]"})`,
      [[...things.keys()]],
    );
    // Without an owner of its own it is a part of the parent, and what is true of it is true of the parent.
    const partIds = rows.filter((row) => !row.owner && !row.managed).map((row) => row.id);
    const partNames = await namesOf(tx, organisationId, child.name, partIds);
    const partFacts = await factsOf(tx, child, partIds);
    for (const row of rows) {
      const parent = found.get(row.parent);
      if (parent === undefined) continue;
      const own = row.owner === userId;
      if ((row.owner && !own) || row.managed) parent.shared = true;
      if (own && sharedInside.has(`${child.name}/${row.id}`)) parent.shared = true;
      if (child.retention === "keep") parent.shared = true;
      if (row.owner || row.managed) continue;
      const its = partFacts?.get(row.id) ?? null;
      if (its === null || child.retention === undefined) parent.erasable = false;
      if (row.first !== null || its?.holdsOutsiderData === true || its?.hasScheduled === true) parent.shared = true;
      if ((partNames.entries.get(row.id) ?? []).some((name) => meansOthers(name, userId))) {
        parent.listed = true;
        parent.shared = true;
      }
      for (const name of partNames.using.get(row.id) ?? []) parent.using.add(name);
    }
  }
  return found;
}

/** The table of 18.1. */
function groupOf(type: RegisteredType, looked: Looked, othersCanUse: OthersCanUse): OffboardingGroup {
  if (type.retention === "keep") return "keep";
  // Never handed over: his own mailbox or calendar, unless he shared it himself.
  const shared =
    looked.facts?.personal === true ? looked.listed : looked.shared || [...looked.using].some(othersCanUse);
  if (shared) return "shared";
  return looked.loaded.privateHistory === "unknown" ? "unknown" : "private";
}

/** (c) for using things of this product: can anybody but the person see or start it? */
async function othersCanUseHere(
  tx: SqlExecutor,
  registry: AccessRegistry,
  person: Pick<CaseBody, "organisationId" | "userId">,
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
class Users {
  private readonly answers = new Map<string, boolean>();

  constructor(
    private readonly registry: AccessRegistry,
    private readonly person: Pick<CaseBody, "organisationId" | "userId">,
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
      const parsed = parsePrincipal(principal);
      const product = parsed?.kind === "cap" ? "horaizon" : parsed?.kind === "thing" ? parsed.productKey : null;
      const type = parsed?.kind === "cap" ? "capability" : parsed?.type;
      if (product === null || !parsed?.id || !type) continue;
      if (product === this.registry.productKey) here.push({ principal, type, id: parsed.id });
      else elsewhere.set(product, [...(elsewhere.get(product) ?? []), principal]);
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

async function ownedPage(
  tx: SqlExecutor,
  type: RegisteredType,
  person: Pick<CaseBody, "organisationId" | "userId">,
  after: string | null,
): Promise<string[]> {
  const { columns } = type;
  const id = quoteIdentifier(columns.id);
  const params: unknown[] = [person.userId];
  const where = [`${quoteIdentifier(columns.ownerUserId)} = $1`];
  if (columns.organisationId !== null) {
    where.push(`${quoteIdentifier(columns.organisationId)} = $${params.push(person.organisationId)}`);
  }
  if (after !== null) where.push(`${id} > ${idParam(type, `$${params.push(after)}`)}`);
  const rows = await tx.query<{ id: string }>(
    `SELECT ${id}::text AS id FROM ${quoteIdentifier(type.table)} WHERE ${where.join(" AND ")} ORDER BY ${id} LIMIT ${PAGE}`,
    params,
  );
  return rows.map((row) => row.id);
}

/* ------------------------------------------------------------------------------ inventory */

export interface OffboardingInventoryInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  body: OffboardingInventoryBody;
  /** The admin of the case as the rule sees him. A title is shown only if he may see the thing. `null` = no titles. */
  admin: Caller | null;
  /** To ask who else can use the things that use his. `null` = everything used by another product counts as shared. */
  products: AccessProductClient | null;
  /** For the number of people behind a team. Without it, and without `membersOf`, only single persons are counted. */
  platform?: MembersSource["platform"];
  /** The members of the product's own groups. */
  membersOf?: MembersSource["membersOf"];
  /**
   * Did the person have access to the product at the freeze? Say it if the product knows. The
   * default is what the tables show: he owns something, or an entry names him.
   */
  personHadAccess?: boolean;
  now?: () => Date;
  log: Log;
}

/** Same types, but nothing gets a date of erasure. For types nobody decided about (10.1, 24b.7). */
function withoutErasure(registry: AccessRegistry): AccessRegistry {
  const types = Object.fromEntries(
    Object.entries(registry.types).map(([name, type]) => [name, { ...type, retention: undefined }]),
  );
  return { ...registry, types };
}

/** Lists what the person owns and, in the same step, locks what nobody else works with. */
export async function offboardingInventory(
  input: OffboardingInventoryInput,
): Promise<Result<OffboardingInventoryAnswer>> {
  const { transaction, registry, body, log } = input;
  const { caseId, organisationId, userId } = body;
  if (!wellFormed(body) || !isUuid(body.adminUserId)) return no(400, "VALIDATION");
  if (input.admin !== null && (input.admin.personUserId !== body.adminUserId || input.admin.organisationId !== organisationId)) {
    throw new AccessUsageError("OPERATION_NOT_ALLOWED", "admin is another person than the one of the case.");
  }
  const now = input.now ?? (() => new Date());
  const users = new Users(registry, body, body.adminUserId, input.products, log);
  const undated = withoutErasure(registry);
  const caller: SystemCaller = { ...systemCaller("offboarding", organisationId), actorUserId: body.adminUserId };
  const key = [caseId, organisationId];
  const sharedInside = new Set<string>();
  const seen = new Set<string>();
  const stops = new Map<string, number>();
  const notDeclared = new Set<string>();
  const people = new Map<string, string[]>();
  let ownsAnything = false;

  // The keys first: they are the only thing that still works for the person.
  const frozen = await transaction(async (tx) => {
    const refused = await openCase(tx, body);
    if (refused === null && body.ordinaryMember) await freezeKeys(tx, registry, body, now());
    return refused;
  });
  if (frozen !== null) return frozen;
  if (body.ordinaryMember && registry.companyKeys === undefined) notDeclared.add(MARK.keys);

  for (const type of typesInOrder(registry)) {
    let after: string | null = null;
    for (;;) {
      const page: { ids: string[]; using: string[] } = await transaction(async (tx) => {
        const ids = await ownedPage(tx, type, body, after);
        const looked = await look(tx, registry, type, body, ids, sharedInside);
        return { ids, using: [...looked.values()].flatMap((one) => [...one.using]) };
      });
      if (page.ids.length > 0) {
        ownsAnything = true;
        await users.ask(transaction, page.using);
        const refused = await transaction((tx) => settle(tx, type, page.ids));
        if (refused !== null) return refused;
      }
      if (page.ids.length < PAGE) break;
      after = page.ids[page.ids.length - 1] as string;
    }
  }

  /** One page, decided again under the locks: somebody may have shared a thing while others were asked. */
  async function settle(tx: SqlExecutor, type: RegisteredType, ids: readonly string[]): Promise<OffboardingRefusal | null> {
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    const locked: string[] = [];
    for (const id of ids) {
      const found = await lockThing(tx, registry, { type: type.name, id, organisationId });
      if (found.found && found.loaded.thing.ownerUserId === userId) locked.push(id);
    }
    const before = new Set(
      (
        await tx.query<{ id: string }>(
          `SELECT object_id AS id FROM access_offboarding_items
            WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = $3 AND object_id = ANY($4::text[]) AND state = 'locked'`,
          [...key, type.name, locked],
        )
      ).map((row) => row.id),
    );
    const looked = await look(tx, registry, type, body, locked, sharedInside);
    for (const [id, one] of looked) {
      const { thing, privateHistory } = one.loaded;
      const erasable = one.erasable;
      if (!erasable && type.retention !== "keep") notDeclared.add(type.name);
      if (one.facts?.hasScheduled === true) stops.set(type.name, (stops.get(type.name) ?? 0) + 1);
      // Locked already, by this case or one before: decided, and nobody can have shared it since.
      if (thing.lockedAt !== null && before.has(id)) continue;
      const group =
        thing.lockedAt !== null
          ? privateHistory === "unknown" ? "unknown" : "private"
          : groupOf(type, one, users.othersCanUse);
      const locks = group === "private" || group === "unknown";
      // He threw it away himself and it has its date already. Nobody has to decide anything.
      if (locks && thing.lockedAt === null && thing.deletedAt !== null && thing.purgeAfter !== null) continue;
      if (!locks) seen.add(`${type.name}/${id}`);
      if (!locks) sharedInside.add(`${type.name}/${id}`);
      await tx.query(
        `INSERT INTO access_offboarding_items
           (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version, state)
         VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7::int, $8)
         ON CONFLICT (case_id, object_type, object_id) DO UPDATE
           SET item_group = EXCLUDED.item_group, access_version = EXCLUDED.access_version, state = EXCLUDED.state
         RETURNING 1`,
        [caseId, organisationId, userId, type.name, id, group, thing.accessVersion, locks ? "locked" : "listed"],
      );
      if (!locks || thing.lockedAt !== null) continue;
      const written = await writeAccess(tx, erasable ? registry : undated, {
        ref: { type: type.name, id, organisationId }, caller, now: now(), op: "offboard", caseId, action: "lock",
      });
      if (!written.ok) throw new Error(`Offboarding could not lock a thing (${written.code}).`);
    }
    return null;
  }

  return transaction(async (tx) => {
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    // Listed before, and not his any more, or meanwhile private and locked: off the list.
    const listed = await tx.query<{ type: string; id: string; item_group: string }>(
      `SELECT object_type AS type, object_id AS id, item_group FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state IN ('listed', 'changed') AND ${THINGS_ONLY}
        ORDER BY created_at, object_type, object_id`,
      key,
    );
    const stale = listed.filter((row) => !seen.has(`${row.type}/${row.id}`));
    await tx.query(
      `DELETE FROM access_offboarding_items AS i USING unnest($3::text[], $4::text[]) AS s(type, id)
        WHERE i.case_id = $1::text::uuid AND i.organisation_id = $2 AND i.object_type = s.type AND i.object_id = s.id RETURNING 1`,
      [...key, stale.map((row) => row.type), stale.map((row) => row.id)],
    );
    const counts = { shared: 0, private: 0, unknown: 0, keep: 0, companyKeysFrozen: 0 };
    for (const row of await tx.query<{ item_group: OffboardingGroup; n: number }>(
      `SELECT item_group, count(*)::int AS n FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state IN ('listed', 'changed', 'locked') AND ${THINGS_ONLY}
        GROUP BY item_group`,
      key,
    )) {
      counts[row.item_group] = row.n;
    }
    counts.companyKeysFrozen = await marked(tx, body, MARK.keys);
    await mark(tx, body, MARK.listed, "all", 1);
    const shared: OffboardingInventoryAnswer["shared"] = [];
    for (const row of listed) {
      if (shared.length === LIST_MAX) break;
      if (row.item_group !== "shared" || !seen.has(`${row.type}/${row.id}`)) continue;
      const one = await loadThing(tx, registry, { type: row.type, id: row.id, organisationId }, { title: true });
      if (one === null) continue;
      const sees = input.admin !== null && levelOf(one.thing, organisationId, input.admin, one.parent) !== null;
      const ref = { product: registry.productKey, type: row.type, id: row.id };
      shared.push({ ref, title: sees ? one.title : null, people: 0 });
      people.set(`${row.type}/${row.id}`, await namesWithParent(tx, organisationId, one));
    }
    const named = await tx.query(
      "SELECT 1 FROM access_entries WHERE organisation_id = $1 AND principal = $2 LIMIT 1",
      [organisationId, P.user(userId)],
    );
    return {
      ok: true as const,
      answer: {
        personHadAccess: input.personHadAccess ?? (ownsAnything || named.length > 0 || counts.companyKeysFrozen > 0),
        counts,
        shared,
        stops: [...stops].map(([kind, count]) => ({ kind, count })),
        ...(notDeclared.size === 0 ? {} : { notDeclared: [...notDeclared].sort() }),
      },
    };
  }).then(async (result) => {
    if (!result.ok) return result;
    const members = membersReader(input, organisationId);
    for (const row of result.answer.shared) {
      Object.assign(row, await countPeople(members, people.get(`${row.ref.type}/${row.ref.id}`) ?? [], userId));
    }
    return result;
  });
}

async function namesWithParent(tx: SqlExecutor, organisationId: string, { thing, parent }: LoadedThing): Promise<string[]> {
  const over = thing.inherits && parent !== null && parent.ownerUserId !== null ? [P.user(parent.ownerUserId)] : [];
  // At rest nobody on a list is reached (24m.6). The entries still say that it is not private.
  if (atRest(thing, parent)) return over;
  const its = (await namesOf(tx, organisationId, thing.type, [thing.id])).entries.get(thing.id) ?? [];
  if (!thing.inherits || parent === null) return its;
  const above = (await namesOf(tx, organisationId, parent.type, [parent.id])).entries.get(parent.id) ?? [];
  return [...its, ...above, ...over];
}

/* --------------------------------------------------------------------- marks and company keys */

async function mark(tx: SqlExecutor, body: CaseBody, name: string, id: string, count: number): Promise<void> {
  await tx.query(
    `INSERT INTO access_offboarding_items
       (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version, state)
     VALUES ($1::text::uuid, $2, $3, $4, $5, 'private', $6::int, 'locked')
     ON CONFLICT (case_id, object_type, object_id) DO UPDATE
       SET access_version = access_offboarding_items.access_version + EXCLUDED.access_version RETURNING 1`,
    [body.caseId, body.organisationId, body.userId, name, id, count],
  );
}

async function marked(tx: SqlExecutor, body: CaseBody, name: string): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `SELECT COALESCE(sum(access_version), 0)::int AS n FROM access_offboarding_items
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = $3`,
    [body.caseId, body.organisationId, name],
  );
  return rows[0]?.n ?? 0;
}

function keysWhere(registry: AccessRegistry, body: CaseBody): { table: string; frozenAt: string; where: string; params: unknown[] } | null {
  const keys = registry.companyKeys;
  if (keys === null || keys === undefined) return null;
  const params: unknown[] = [body.userId];
  let where = `${quoteIdentifier(keys.creatorColumn)} = $1`;
  if (keys.organisationColumn !== undefined) {
    where += ` AND ${quoteIdentifier(keys.organisationColumn)} = $${params.push(body.organisationId)}`;
  }
  return { table: quoteIdentifier(keys.table), frozenAt: quoteIdentifier(keys.frozenAtColumn), where, params };
}

/** Freezes the keys the person made. The time of the freeze says later which ones these were. */
async function freezeKeys(tx: SqlExecutor, registry: AccessRegistry, body: CaseBody, now: Date): Promise<void> {
  const keys = keysWhere(registry, body);
  if (keys === null) return;
  const at = now.toISOString();
  const rows = await tx.query(
    `UPDATE ${keys.table} SET ${keys.frozenAt} = $${keys.params.length + 1}::text::timestamptz
      WHERE ${keys.where} AND ${keys.frozenAt} IS NULL RETURNING 1`,
    [...keys.params, at],
  );
  if (rows.length > 0) await mark(tx, body, MARK.keys, at, rows.length);
}

async function releaseKeys(tx: SqlExecutor, registry: AccessRegistry, body: CaseBody): Promise<number> {
  const keys = keysWhere(registry, body);
  const times = await tx.query<{ at: string }>(
    `SELECT object_id AS at FROM access_offboarding_items
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = '${MARK.keys}' AND state = 'locked'`,
    [body.caseId, body.organisationId],
  );
  for (const { at } of keys === null ? [] : times) {
    await tx.query(
      `UPDATE ${keys?.table} SET ${keys?.frozenAt} = NULL
        WHERE ${keys?.where} AND ${keys?.frozenAt} = $${(keys?.params.length ?? 0) + 1}::text::timestamptz RETURNING 1`,
      [...(keys?.params ?? []), at],
    );
  }
  await tx.query(
    `UPDATE access_offboarding_items SET state = 'reinstated'
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = '${MARK.keys}' RETURNING 1`,
    [body.caseId, body.organisationId],
  );
  return marked(tx, body, MARK.keys);
}

/* -------------------------------------------------------------------------------- execute */

interface Item {
  type: string;
  id: string;
  item_group: OffboardingGroup;
  version: number;
}

async function itemPage(tx: SqlExecutor, body: CaseBody, states: readonly string[], after: Item | null): Promise<Item[]> {
  return tx.query<Item>(
    `SELECT object_type AS type, object_id AS id, item_group, access_version AS version
       FROM access_offboarding_items
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state = ANY($3::text[]) AND ${THINGS_ONLY}
        AND ($4::text IS NULL OR (object_type, object_id) > ($4::text, $5::text))
      ORDER BY object_type, object_id LIMIT ${PAGE}`,
    [body.caseId, body.organisationId, [...states], after?.type ?? null, after?.id ?? null],
  );
}

async function setState(tx: SqlExecutor, body: CaseBody, item: Pick<Item, "type" | "id">, state: string): Promise<void> {
  await tx.query(
    `UPDATE access_offboarding_items SET state = $5
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = $3 AND object_id = $4 RETURNING 1`,
    [body.caseId, body.organisationId, item.type, item.id, state],
  );
}

export interface OffboardingExecuteInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  body: OffboardingExecuteBody;
  now?: () => Date;
  log: Log;
}

/** Who is on the lists of these things, by name. Teams and the company are nobody to write to one by one. */
async function concernedBy(
  tx: SqlExecutor,
  registry: AccessRegistry,
  organisationId: string,
  things: ReadonlyArray<{ type: string; id: string }>,
  except: readonly string[],
): Promise<string[]> {
  const people = new Set<string>();
  for (const type of new Set(things.map((thing) => thing.type))) {
    const ids = things.filter((thing) => thing.type === type).map((thing) => thing.id);
    for (let from = 0; from < ids.length && people.size < LIST_MAX + except.length; from += PAGE) {
      const loaded = await loadThings(tx, registry, type, organisationId, ids.slice(from, from + PAGE));
      for (const { thing, parent } of loaded.values()) {
        for (const principal of listedPrincipals(thing, parent).keys()) {
          const one = parsePrincipal(principal);
          // One id the platform cannot read would cost the whole answer.
          if (one?.kind === "user" && isUuid(one.id)) people.add(one.id.toLowerCase());
        }
      }
    }
  }
  for (const one of except) people.delete(one.toLowerCase());
  return [...people].sort().slice(0, LIST_MAX);
}

/**
 * Hands over exactly the stored items (18.1), then takes the person off every list. Before the
 * first whole inventory of the case it does nothing at all and answers `409 INVENTORY_REQUIRED`:
 * a success with nothing in it would read as "done" (24i.7).
 */
export async function offboardingExecute(input: OffboardingExecuteInput): Promise<Result<OffboardingExecuteAnswer>> {
  const { transaction, registry, body } = input;
  const { caseId, organisationId, userId, successorUserId } = body;
  if (!wellFormed(body) || (successorUserId !== null && !isUuid(successorUserId))) return no(400, "VALIDATION");
  if (successorUserId === userId) return no(400, "TARGET_NOT_ELIGIBLE");
  const now = input.now ?? (() => new Date());
  const caller = systemCaller("offboarding", organisationId);

  const first = await transaction(async (tx) => {
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    if ((await marked(tx, body, MARK.listed)) === 0) return no(409, "INVENTORY_REQUIRED");
    if (successorUserId !== null) return null;
    const waiting = await tx.query(
      `SELECT 1 FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND item_group = 'shared' AND state IN ('listed', 'changed') LIMIT 1`,
      [caseId, organisationId],
    );
    return waiting.length > 0 ? no(400, "SUCCESSOR_REQUIRED") : null;
  });
  if (first !== null) return first;

  const handOver = async (tx: SqlExecutor, item: Item): Promise<void> => {
    const declared = Object.prototype.hasOwnProperty.call(registry.types, item.type) ? registry.types[item.type] : undefined;
    const ref: ThingRef = { type: item.type, id: item.id, organisationId };
    const locked = declared === undefined ? null : await lockThing(tx, registry, ref);
    if (locked === null || !locked.found) return setState(tx, body, item, "changed");
    const { thing } = locked.loaded;
    // Somebody worked on it since the admin saw the list: it is shown to him again first.
    if (thing.accessVersion !== item.version || thing.ownerUserId !== userId) return setState(tx, body, item, "changed");
    await endPersonalConsents(tx, registry, ref, now());
    const written = await writeAccess(tx, registry, {
      ref, caller, now: now(), op: "offboard", caseId, action: "transfer",
      ...(successorUserId === null ? {} : { toUserId: successorUserId }),
    });
    if (!written.ok) return setState(tx, body, item, "changed");
    return setState(tx, body, item, item.item_group === "keep" ? "kept" : "transferred");
  };

  for (const [states, work] of [
    [["listed"], handOver],
    [["locked"], (tx: SqlExecutor, item: Item) =>
      endPersonalConsents(tx, registry, { type: item.type, id: item.id, organisationId }, now())],
  ] as const) {
    let after: Item | null = null;
    for (;;) {
      const page: Item[] | OffboardingRefusal = await transaction(async (tx) => {
        const refused = await openCase(tx, body);
        if (refused !== null) return refused;
        const items = await itemPage(tx, body, states, after);
        for (const item of items) await work(tx, item);
        return items;
      });
      if (!Array.isArray(page)) return page;
      if (page.length < PAGE) break;
      after = page[page.length - 1] as Item;
    }
  }

  const dropped = await dropPerson(input.transaction, registry, {
    userId, organisationId, caseId, service: "offboarding", now,
    before: (tx) => openCase(tx, body),
    counted: (tx, count) => mark(tx, body, MARK.removed, "all", count),
  });
  if (typeof dropped !== "number") return dropped;

  return transaction(async (tx) => {
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    // His own open questions: nobody is there any more who would hear the answer.
    await tx.query("DELETE FROM access_pending_entries WHERE organisation_id = $1 AND asked_by = $2 RETURNING 1", [organisationId, userId]);
    const asked = await tx.query<{ type: string; id: string; used_by: string; slot: string }>(
      `SELECT DISTINCT object_type AS type, object_id AS id, used_by, slot_or_kind AS slot FROM access_consents
        WHERE organisation_id = $1 AND requested_by = $2 AND given_at IS NULL AND ended_at IS NULL`,
      [organisationId, userId],
    );
    const save = consentSave(tx, registry, caller, now());
    for (const row of asked) {
      const ref = { type: row.type, id: row.id, organisationId };
      const open = (await loadConsents(tx, ref, { usedBy: row.used_by, slotOrKind: row.slot })).filter(
        (consent) => consent.givenAt === null && consent.requestedBy === userId,
      );
      await recordConsentChanges(save, await endConsents(tx, open, "offboarded", null, now()));
    }
    const states = await tx.query<{ state: string; type: string; id: string }>(
      `SELECT state, object_type AS type, object_id AS id FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state IN ('transferred', 'kept', 'changed') AND ${THINGS_ONLY}
        ORDER BY object_type, object_id`,
      [caseId, organisationId],
    );
    const refs = (state: string): Ref[] =>
      states.filter((row) => row.state === state).map(({ type, id }) => ({ product: registry.productKey, type, id }));
    return {
      ok: true as const,
      answer: {
        transferred: refs("transferred").length,
        kept: refs("kept").length,
        changed: refs("changed"),
        entriesRemoved: await marked(tx, body, MARK.removed),
        ...(body.selfSelected === true && successorUserId !== null
          ? { concerned: await concernedBy(tx, registry, organisationId, states.filter((row) => row.state !== "changed"), [userId, successorUserId]) }
          : {}),
      },
    };
  });
}

/** 18.1: consents for the person's own outside accounts end, whether the account is locked or handed over. */
async function endPersonalConsents(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef, now: Date): Promise<void> {
  const declared = Object.prototype.hasOwnProperty.call(registry.types, ref.type) ? registry.types[ref.type] : undefined;
  if (declared?.offboardingFacts === undefined) return;
  if ((await declared.offboardingFacts(tx, [ref.id])).get(ref.id)?.personal !== true) return;
  await endNobodyAsked(tx, ref, null, "offboarded", now);
  const consents: AccessConsent[] = await loadConsents(tx, ref);
  if (consents.length === 0) return;
  const save = consentSave(tx, registry, systemCaller("offboarding", ref.organisationId), now);
  await recordConsentChanges(save, await endConsents(tx, consents, "offboarded", null, now));
  // The entry of a capability or a thing lives and ends with its consent (12.3).
  const remove = consents
    .filter((consent) => consent.slotOrKind === ENTRY_CONSENT && consent.givenAt !== null)
    .map((consent) => consent.usedBy);
  if (remove.length === 0) return;
  const written = await writeAccess(tx, registry, {
    ref, caller: systemCaller("consent", ref.organisationId), now, op: "system", remove, reason: "consent",
  });
  if (!written.ok) throw new Error(`Offboarding could not end the use of an account (${written.code}).`);
}

/** Entries, waiting entries and blocked marks of `user:<id>` on all things, page by page. */
async function dropPerson(
  transaction: RunInTransaction,
  registry: AccessRegistry,
  options: {
    userId: string;
    organisationId: string | null;
    caseId: string;
    service: "offboarding" | "person-deletion";
    now: () => Date;
    before?: (tx: SqlExecutor) => Promise<OffboardingRefusal | null>;
    counted?: (tx: SqlExecutor, count: number) => Promise<void>;
  },
): Promise<number | OffboardingRefusal> {
  const { userId, organisationId, caseId, service, now } = options;
  const principal = P.user(userId);
  const tables = ["access_entries", "access_pending_entries", "access_blocked"];
  interface Row {
    org: string;
    type: string;
    id: string;
  }
  let removed = 0;
  let after: Row | null = null;
  for (;;) {
    const page: Row[] | OffboardingRefusal = await transaction(async (tx) => {
      const refused = (await options.before?.(tx)) ?? null;
      if (refused !== null) return refused;
      const rows = await tx.query<Row>(
        `SELECT org, type, id FROM (${tables
          .map(
            (table) => `SELECT organisation_id::text AS org, object_type AS type, object_id AS id FROM ${table}
                         WHERE principal = $1 ${organisationId === null ? "" : "AND organisation_id = $5"}`,
          )
          .join(" UNION ")}) AS named
          WHERE $2::text IS NULL OR (org, type, id) > ($2::text, $3::text, $4::text)
          ORDER BY org, type, id LIMIT ${PAGE}`,
        [principal, after?.org ?? null, after?.type ?? null, after?.id ?? null, ...(organisationId === null ? [] : [organisationId])],
      );
      let count = 0;
      for (const row of rows) count += await dropOne(tx, row);
      if (count > 0) await options.counted?.(tx, count);
      removed += count;
      return rows;
    });
    if (!Array.isArray(page)) return page;
    if (page.length < PAGE) return removed;
    after = page[page.length - 1] as Row;
  }

  async function dropOne(tx: SqlExecutor, row: Row): Promise<number> {
    const ref: ThingRef = { type: row.type, id: row.id, organisationId: row.org };
    if (Object.prototype.hasOwnProperty.call(registry.types, row.type)) {
      let written: WriteAccessResult | null = null;
      // Somebody moved it between two reads. The next look sees where it is.
      for (let attempt = 0; attempt < 3 && (written === null || (!written.ok && written.code === "VERSION_CONFLICT")); attempt += 1) {
        written = await writeAccess(tx, registry, {
          ref, caller: systemCaller(service, row.org), now: now(), op: "offboard", caseId, action: "drop-person", userId,
        });
      }
      if (written?.ok === true) return written.changed ? 1 : 0;
      if (written?.code === "VERSION_CONFLICT") throw new Error("A thing keeps moving. Run it again.");
    }
    // No such thing, no such type or a list nobody reads: the rows go without the rule.
    let count = 0;
    for (const table of tables) {
      const gone = await tx.query(
        `DELETE FROM ${table} WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND principal = $4 RETURNING 1`,
        [row.org, row.type, row.id, principal],
      );
      if (table === "access_entries") count += gone.length;
    }
    return count;
  }
}

/* ------------------------------------------------------------------------------ reinstate */

export interface OffboardingReinstateInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  body: OffboardingReinstateBody;
  now?: () => Date;
}

/** The person is back within 30 days: what was locked opens, his keys work. What was handed over stays there. */
export async function offboardingReinstate(input: OffboardingReinstateInput): Promise<Result<OffboardingReinstateAnswer>> {
  const { transaction, registry, body } = input;
  const { caseId, organisationId } = body;
  if (!wellFormed(body)) return no(400, "VALIDATION");
  const now = input.now ?? (() => new Date());
  const caller = systemCaller("offboarding", organisationId);

  const started = await transaction(async (tx) => {
    const refused = await openCase(tx, body, true);
    if (refused !== null) return refused;
    // First of all: a run that is still on its way locks nothing more.
    await mark(tx, body, MARK.closed, "all", 0);
    await tx.query(
      `UPDATE access_offboarding_items SET state = 'reinstated'
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state IN ('listed', 'changed') RETURNING 1`,
      [caseId, organisationId],
    );
    return releaseKeys(tx, registry, body);
  });
  if (typeof started !== "number") return started;

  for (;;) {
    const page = await transaction(async (tx) => {
      const refused = await openCase(tx, body, true);
      if (refused !== null) return refused;
      const items = await itemPage(tx, body, ["locked"], null);
      for (const item of items) {
        const ref: ThingRef = { type: item.type, id: item.id, organisationId };
        const written = Object.prototype.hasOwnProperty.call(registry.types, item.type)
          ? await writeAccess(tx, registry, { ref, caller, now: now(), op: "offboard", caseId, action: "unlock" })
          : null;
        if (written !== null && !written.ok && written.status !== 404) {
          throw new Error(`Offboarding could not unlock a thing (${written.code}).`);
        }
        await setState(tx, body, item, written?.ok === true ? "reinstated" : "purged");
      }
      return items;
    });
    if (!Array.isArray(page)) return page;
    if (page.length < PAGE) break;
  }
  return transaction(async (tx) => {
    const rows = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND state = 'reinstated'
          AND item_group IN ('private', 'unknown') AND ${THINGS_ONLY}`,
      [caseId, organisationId],
    );
    return { ok: true as const, answer: { reinstated: rows[0]?.n ?? 0, companyKeysReleased: started } };
  });
}

/* ------------------------------------------------------------------- "Hand over my things" */

/** The `shared` group of a person who is still here (18.1), read only. At most 500 rows. */
export async function ownedSharedThings(input: {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  organisationId: string;
  userId: string;
  products: AccessProductClient | null;
  /** As in the inventory. */
  platform?: MembersSource["platform"];
  membersOf?: MembersSource["membersOf"];
  log: Log;
}): Promise<OwnedSharedAnswer> {
  const { transaction, registry, organisationId, userId } = input;
  if (!isUuid(organisationId) || !isUuid(userId)) return { items: [] };
  const person = { organisationId, userId };
  const users = new Users(registry, person, userId, input.products, input.log);
  const members = membersReader(input, organisationId);
  const sharedInside = new Set<string>();
  const items: OwnedSharedAnswer["items"] = [];
  for (const type of typesInOrder(registry)) {
    let after: string | null = null;
    while (items.length < LIST_MAX) {
      const page: { ids: string[]; looked: Map<string, Looked> } = await transaction(async (tx) => {
        const ids = await ownedPage(tx, type, person, after);
        return { ids, looked: await look(tx, registry, type, person, ids, sharedInside) };
      });
      await users.ask(transaction, [...page.looked.values()].flatMap((one) => [...one.using]));
      for (const [id, one] of page.looked) {
        const { thing } = one.loaded;
        if (thing.lockedAt !== null || thing.deletedAt !== null || one.facts?.personal === true) continue;
        // What the law keeps is offered as well when others work with it.
        if (groupOf({ ...type, retention: undefined }, one, users.othersCanUse) !== "shared") continue;
        sharedInside.add(`${type.name}/${id}`);
        if (items.length === LIST_MAX) break;
        const shown = await transaction(async (tx) => {
          const found = await loadThing(tx, registry, { type: type.name, id, organisationId }, { title: true });
          return found === null ? null : { found, names: await namesWithParent(tx, organisationId, found) };
        });
        if (shown === null) continue;
        items.push({
          ref: { product: registry.productKey, type: type.name, id },
          title: shown.found.title,
          ...(await countPeople(members, shown.names, userId)),
          version: shown.found.thing.accessVersion,
        });
      }
      if (page.ids.length < PAGE) break;
      after = page.ids[page.ids.length - 1] as string;
    }
  }
  return { items };
}

/* ---------------------------------------------------------------------------------- purge */

export interface PurgeDueInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  /** Needed when a type has no organisation column: one call per organisation (6.7). */
  organisationId?: string;
  now?: Date;
  log: Log;
}

/** Refusals of the write that only mean: this thing is not due any more. */
const PASSING: readonly string[] = ["NOT_FOUND", "VERSION_CONFLICT", "NOT_IN_TRASH", "NOT_DUE", "OWNER_INVALID"];

/** The nightly job of 14: erases what was in the trash or locked for 30 days. */
export async function purgeDue(input: PurgeDueInput): Promise<PurgeDueResult> {
  const { transaction, registry, log } = input;
  const now = input.now ?? new Date();
  const result: PurgeDueResult = { purged: 0, skipped: [] };

  const purgeOne = async (tx: SqlExecutor, ref: ThingRef): Promise<PurgeDueResult["skipped"][number] | boolean> => {
    const written = await writeAccess(tx, registry, { ref, caller: systemCaller("purge-job", ref.organisationId), now, op: "purge" });
    if (!written.ok) {
      const { code } = written;
      if (code === "MUST_KEEP" || code === "CONTAINS_OTHER_OWNERS") return { ref, code };
      // Everything else means that it was restored, moved or erased a moment ago, or that the
      // product said no (24m.7). Then it comes up every night, and somebody has to know why.
      if (!PASSING.includes(code)) {
        log({
          level: "warn",
          code: "ACCESS_PURGE_REFUSED",
          message: "The product does not let a thing go that is due. It is asked again tomorrow.",
          detail: { type: ref.type, id: ref.id, refusal: code },
        });
      }
      return false;
    }
    await tx.query(
      `UPDATE access_offboarding_items SET state = 'purged'
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND state = 'locked' RETURNING 1`,
      [ref.organisationId, ref.type, ref.id],
    );
    // What lay in it was erased with it.
    for (const child of Object.values(registry.types)) {
      if (child.parent?.type !== ref.type) continue;
      const childId = `t.${quoteIdentifier(child.columns.id)}::text`;
      await tx.query(
        `UPDATE access_offboarding_items AS i SET state = 'purged'
          WHERE i.organisation_id = $1 AND i.object_type = $2 AND i.state = 'locked'
            AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(child.table)} AS t WHERE ${childId} = i.object_id) RETURNING 1`,
        [ref.organisationId, child.name],
      );
    }
    return true;
  };
  const note = (outcome: PurgeDueResult["skipped"][number] | boolean): void => {
    if (outcome === true) result.purged += 1;
    else if (outcome !== false) result.skipped.push(outcome);
  };

  for (const type of typesInOrder(registry)) {
    const { columns } = type;
    if (columns.organisationId === null && input.organisationId === undefined) {
      throw new AccessUsageError("OPERATION_NOT_ALLOWED", `Type ${type.name} has no organisation column: name the organisation.`);
    }
    const id = quoteIdentifier(columns.id);
    let after: string | null = null;
    for (;;) {
      const page: ThingRef[] = await transaction(async (tx) => {
        const params: unknown[] = [now];
        let where = `${quoteIdentifier(columns.purgeAfter)} < $1`;
        if (columns.organisationId !== null && input.organisationId !== undefined) {
          where += ` AND ${quoteIdentifier(columns.organisationId)} = $${params.push(input.organisationId)}`;
        }
        if (after !== null) where += ` AND ${id} > ${idParam(type, `$${params.push(after)}`)}`;
        const org = columns.organisationId === null ? "NULL" : `${quoteIdentifier(columns.organisationId)}::text`;
        const rows = await tx.query<{ id: string; org: string | null }>(
          `SELECT ${id}::text AS id, ${org} AS org FROM ${quoteIdentifier(type.table)} WHERE ${where} ORDER BY ${id} LIMIT ${PAGE}`,
          params,
        );
        return rows
          .filter((row) => isThingId(type, row.id))
          .map((row) => ({ type: type.name, id: row.id, organisationId: row.org ?? (input.organisationId as string) }));
      });
      try {
        const outcomes = await transaction(async (tx) => {
          const made: Array<Awaited<ReturnType<typeof purgeOne>>> = [];
          for (const ref of page) made.push(await purgeOne(tx, ref));
          return made;
        });
        outcomes.forEach(note);
      } catch {
        // One thing that cannot be erased must not keep the other 199 for ever.
        for (const ref of page) {
          try {
            note(await transaction((tx) => purgeOne(tx, ref)));
          } catch (error) {
            log({
              level: "error",
              code: "ACCESS_PURGE_FAILED",
              message: "A thing that is due could not be erased. It is tried again tomorrow.",
              detail: { type: ref.type, id: ref.id, error: error instanceof Error ? error.name : "unknown" },
            });
          }
        }
      }
      if (page.length < PAGE) break;
      after = (page[page.length - 1] as ThingRef).id;
    }
  }
  if (result.skipped.length > 0) {
    log({
      level: "warn",
      code: "ACCESS_PURGE_SKIPPED",
      message: `${result.skipped.length} things are due and stay: kept by law, or something of others lies in them.`,
      detail: { count: result.skipped.length, things: result.skipped.slice(0, 50).map(({ ref, code }) => ({ type: ref.type, id: ref.id, code })) },
    });
  }
  return result;
}

/* ------------------------------------------------------------------------ person deletion */

export interface PersonDeletionResult {
  entriesRemoved: number;
  /** Rows of the case tables that stay, because something of the person still waits for its purge (18.5). */
  waitsForPurge: boolean;
  /** Things that still belong to the person. Offboarding comes first; nothing is done about them here. */
  stillOwned: number;
}

/** What stands where an erased person was. It is no valid principal, so nobody is ever told or let in by it. */
const ERASED = "user:erased";

/**
 * Takes the id out of what is kept as a whole: the events, what a consent covers, the report of the
 * migration. The rows stay. An event that nobody has sent yet is treated the same way: erasing a
 * person must not wait for another service, and nothing is sent inside a transaction.
 */
async function eraseInside(tx: SqlExecutor, userId: string, organisationId: string | null): Promise<void> {
  const params = [userId, ...(organisationId === null ? [] : [organisationId])];
  for (const [table, documents, ids] of [
    ["access_events", ["via", "before", "after"], ["object_id", "key_id"]],
    ["access_consents", ["scope"], []],
    ["access_migration", ["report"], []],
  ] as const) {
    const set = [
      // `user:<id>` and the bare id, also in the spelling of an old column.
      ...documents.map((name) => `${name} = regexp_replace(${name}::text, '(user:)?' || $1::text, '${ERASED}', 'gi')::jsonb`),
      // The platform takes no colon in the id of a thing or a key.
      ...ids.map((name) => `${name} = regexp_replace(${name}, $1::text, 'erased', 'gi')`),
    ];
    const holds = [...documents, ...ids].map((name) => `strpos(lower(${name}::text), lower($1::text)) > 0`);
    await tx.query(
      `UPDATE ${table} SET ${set.join(", ")}
        WHERE (${holds.join(" OR ")})${organisationId === null ? "" : " AND organisation_id = $2"} RETURNING 1`,
      params,
    );
  }
}

/** Takes a person out of the tables of the lists (18.5). Running it twice changes nothing. */
export async function personDeletion(input: {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  userId: string;
  /** Without it: in all organisations of these tables. */
  organisationId?: string;
  now?: () => Date;
}): Promise<PersonDeletionResult> {
  const { transaction, registry, userId } = input;
  const organisationId = input.organisationId ?? null;
  if (!isUuid(userId) || (organisationId !== null && !isUuid(organisationId))) {
    throw new AccessUsageError("OPERATION_NOT_ALLOWED", "Person deletion needs the id of the person.");
  }
  const dropped = await dropPerson(transaction, registry, {
    userId, organisationId, caseId: crypto.randomUUID() as string, service: "person-deletion", now: input.now ?? (() => new Date()),
  });
  const entriesRemoved = typeof dropped === "number" ? dropped : 0;
  const only = organisationId === null ? "" : " AND organisation_id = $2";
  const params = [userId, ...(organisationId === null ? [] : [organisationId])];

  await transaction(async (tx) => {
    await tx.query(
      `UPDATE access_consents SET circle = array_remove(circle, $1::text) WHERE $1::text = ANY(circle)${only} RETURNING 1`,
      [P.user(userId), ...params.slice(1)],
    );
    // A consent a person asked for must name somebody (6.2), and so must a waiting entry.
    // Two statements with a bare literal each: it takes the type of the column, text or uuid.
    await tx.query(
      `UPDATE access_consents SET requested_by = '${NOBODY}' WHERE requested_by = $1 AND origin = 'person'${only} RETURNING 1`,
      params,
    );
    await tx.query(`UPDATE access_consents SET requested_by = NULL WHERE requested_by = $1${only} RETURNING 1`, params);
    await tx.query(`UPDATE access_pending_entries SET asked_by = '${NOBODY}' WHERE asked_by = $1${only} RETURNING 1`, params);
    for (const [table, column] of [
      ["access_entries", "granted_by"],
      ["access_events", "actor_user_id"],
      ["access_consents", "given_by"],
      ["access_consents", "ended_by"],
      ["access_blocked", "blocked_by"],
    ] as const) {
      await tx.query(`UPDATE ${table} SET ${column} = NULL WHERE ${column} = $1${only} RETURNING 1`, params);
    }
    await eraseInside(tx, userId, organisationId);
    // Who made a thing and who put it in the trash. Where the person still owns it, offboarding comes first.
    for (const { columns, table } of Object.values(registry.types)) {
      const [owner, made, trashed] = [columns.ownerUserId, columns.createdBy, columns.deletedBy].map(quoteIdentifier);
      const its = columns.organisationId !== null && organisationId !== null;
      await tx.query(
        `UPDATE ${quoteIdentifier(table)}
            SET ${made} = CASE WHEN ${made} = $1 THEN NULL ELSE ${made} END,
                ${trashed} = CASE WHEN ${trashed} = $1 THEN NULL ELSE ${trashed} END
          WHERE (${made} = $1 OR ${trashed} = $1) AND ${owner} IS DISTINCT FROM $1
            ${its ? `AND ${quoteIdentifier(columns.organisationId as string)} = $2` : ""} RETURNING 1`,
        its ? params : [userId],
      );
    }
  });
  return transaction(async (tx) => {
    let stillOwned = 0;
    for (const { columns, table } of Object.values(registry.types)) {
      const its = columns.organisationId !== null && organisationId !== null;
      const rows = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${quoteIdentifier(table)}
          WHERE ${quoteIdentifier(columns.ownerUserId)} = $1${its ? ` AND ${quoteIdentifier(columns.organisationId as string)} = $2` : ""}`,
        its ? params : [userId],
      );
      stillOwned += rows[0]?.n ?? 0;
    }
    // What is gone waits for nothing: the product erased it itself, or its type is not declared any more.
    const known = Object.values(registry.types);
    for (const { name, table, columns } of known) {
      await tx.query(
        `DELETE FROM access_offboarding_items AS i WHERE i.user_id = $1${organisationId === null ? "" : " AND i.organisation_id = $2"}
            AND i.object_type = $${params.length + 1}
            AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(table)} AS t WHERE t.${quoteIdentifier(columns.id)}::text = i.object_id) RETURNING 1`,
        [...params, name],
      );
    }
    await tx.query(
      `DELETE FROM access_offboarding_items WHERE user_id = $1${only} AND ${THINGS_ONLY}
          AND NOT (object_type = ANY($${params.length + 1}::text[])) RETURNING 1`,
      [...params, known.map(({ name }) => name)],
    );
    const locked = await tx.query(
      `SELECT 1 FROM access_offboarding_items WHERE user_id = $1${only} AND state = 'locked' AND ${THINGS_ONLY} LIMIT 1`,
      params,
    );
    const waitsForPurge = locked.length > 0;
    if (!waitsForPurge) {
      await tx.query(`DELETE FROM access_offboarding_items WHERE user_id = $1${only} RETURNING 1`, params);
    }
    return { entriesRemoved, waitsForPurge, stillOwned };
  });
}

/**
 * A person leaves (SPEC-access-core 18.1), the nightly purge (14) and the deletion of a person in
 * the tables of the lists (18.5).
 *
 * The groups are decided here and nowhere else. Private, never shared things are erased, and only
 * shared things can be handed on (owner's decision of 29 Dec 2026). So `shared` needs a proof: somebody
 * else is on the list, it was shared once, or somebody else can see or start what works with it. A
 * schedule, data of outsiders and doubt are none. What is not proven is locked, and the nightly purge
 * erases it 30 days later.
 *
 * Every step is a transaction of at most 200 things. A run that was cut off is simply started
 * again. Other products are asked between the transactions, never inside one. One that fails to answer
 * cuts the run off (`AccessUnavailableError`), so an outage decides nothing in either direction.
 */
import { ENTRY_CONSENT, endConsents, endNobodyAsked, listedPrincipals, loadConsents } from "./consents";
import { OVERDUE_MS, eraseWith } from "./erase";
import { idParam, isThingId, isUuid, keptAtDeparture, loadThing, loadThings, lockThing, type LoadedThing } from "./executor";
import { quoteIdentifier } from "./filters";
import { atRest, levelOf } from "./levels";
import { countPeople, membersReader, type MembersSource } from "./members";
import { P, parsePrincipal } from "./principals";
import { hasOutsideErase } from "./registry";
import {
  AccessUnavailableError,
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
import { FAILURES_MAX, NightQuestion, Users, namesOf, provesOthers, type OtherProducts, type OthersCanUse } from "./using";
import {
  NOT_ANSWERED,
  SUCCESSOR_MARK,
  consentSave,
  datedType,
  eraseByNight,
  giveBack,
  handOnAtNight,
  lockLonger,
  recordConsentChanges,
  writeAccess,
} from "./write";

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
  /** Whom the case named. The night gives him what it has to keep (`handOnAtNight`). */
  successor: SUCCESSOR_MARK,
} as const;
const THINGS_ONLY = "position('-' in object_type) = 0";
/** In `stops`: private accounts that are locked without a date, because something in them stays (24z.17 a). */
const HOLDS_KEPT = "personal_holds_kept";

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

/* ------------------------------------------------------------- the own step of the product */

/** The person of a case, for the product's own step. */
export interface Leaver {
  caseId: string;
  organisationId: string;
  userId: string;
}

/**
 * What only the product knows about a person who leaves (24x, N25): open work, planned recordings, a
 * role. Each function runs in a transaction and under the lock of the case, and may be called more than
 * once for the same case: it has to reach the same end. When one throws, its transaction is rolled back,
 * the route answers 503 and the platform asks again. No network call in here: set a mark, and a job does
 * it. It writes the product's own columns; a list changes through `writeAccess` alone.
 */
export interface LeavingStep {
  /**
   * Numbers only, one for each kind of work, for `stops` of the inventory. The word is
   * `[a-z][a-z_]{1,39}`, never the name of a type and never `personal_holds_kept`. A zero is left out. No successor is asked for
   * because of such work (24y.9): the product gives it to its place.
   */
  inventory?(tx: SqlExecutor, who: Leaver & { adminUserId: string }): Promise<Readonly<Record<string, number>>>;
  /**
   * Before anything is handed over. A code (`A-Z`, `0-9`, `_`) refuses the whole execution with 409, and
   * nothing the step wrote stays. `successorUserId` can be `null`, also in a call after one with a
   * successor: that one takes nothing back.
   */
  execute?(tx: SqlExecutor, who: Leaver & { successorUserId: string | null }): Promise<null | { code: string }>;
  /** The person is back. Last, after the things are open again. Also for a case without an `execute`. */
  reinstate?(tx: SqlExecutor, who: Leaver): Promise<void>;
}

const REFUSAL_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const WORK_WORD = /^[a-z][a-z_]{1,39}$/;

/** Whatever goes wrong in the step is "ask again" (503). Its text reaches neither the answer nor the log. */
async function askProduct<T>(step: keyof LeavingStep, log: Log | undefined, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof AccessUnavailableError) throw error;
    log?.({
      level: "error",
      code: "ACCESS_LEAVING_FAILED",
      message: "The product's own step for a person who leaves failed. The platform asks again.",
      detail: { step, error: error instanceof Error ? error.name : "unknown" },
    });
    const failed = new AccessUnavailableError("The product could not take its step for a person who leaves.", error);
    // Where the signal of a framework is looked for (24m.5).
    throw Object.assign(failed, { cause: error });
  }
}

/** `stops` stands beside the types of the registry, so a word that is a type would count as things. */
function workOf(registry: AccessRegistry, answer: unknown): Array<{ kind: string; count: number }> {
  const plain = typeof answer === "object" && answer !== null && Object.getPrototypeOf(answer) === Object.prototype;
  const work = Object.entries(plain ? (answer as object) : {}).map(([kind, count]) => ({ kind, count: count as number }));
  const fits = work.every(
    ({ kind, count }) =>
      WORK_WORD.test(kind) &&
      kind !== HOLDS_KEPT &&
      !Object.prototype.hasOwnProperty.call(registry.types, kind) &&
      Number.isSafeInteger(count) &&
      count >= 0,
  );
  if (!plain || !fits) {
    throw new AccessUnavailableError("The product counted the work of a person with something that is no number under a word of its own.");
  }
  return work.filter(({ count }) => count > 0);
}

/** `null`, or the 409 with the product's code. */
function refusalOf(answer: unknown): OffboardingRefusal | null {
  if (answer === null) return null;
  const code = (answer as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && REFUSAL_CODE.test(code)) return no(409, code);
  throw new AccessUnavailableError("The product gave no answer about a person who leaves: null, or a code in capital letters.");
}

/* ---------------------------------------------------------------------------- the groups */

/** What is known about one thing of the person, itself and through what lies in it. */
interface Looked {
  loaded: LoadedThing;
  /** (a), (b), (f): one of them is enough. No schedule and no data of outsiders is one of them. */
  shared: boolean;
  /** (a) alone, for the person's own outside accounts. */
  listed: boolean;
  /** (c): whoever uses it, to be asked. */
  using: Set<string>;
  /** `false` = no date of erasure, because nobody said that it may go. */
  erasable: boolean;
  /** Something in it stays when it goes: kept, of somebody else, for the successor, or of a type nobody decided about. */
  holds: boolean;
  /** The type of each part without an owner that has something planned. It ends when this one is locked. */
  stopsInside: string[];
  facts: OffboardingFacts | null;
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
        (principal) => provesOthers(principal, userId),
      ) ||
      (inherited !== null && inherited.ownerUserId !== userId);
    found.set(id, {
      loaded,
      listed,
      shared:
        listed ||
        loaded.firstSharedAt !== null ||
        (inherited !== null && (aboveRows?.get(inherited.id)?.firstSharedAt ?? null) !== null),
      using: new Set([
        ...(names.using.get(id) ?? []),
        ...(inherited === null ? [] : (above?.using.get(inherited.id) ?? [])),
      ]),
      erasable: its !== null && type.retention !== undefined,
      holds: false,
      stopsInside: [],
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
    const partFacts = await factsOf(tx, child, keptAtDeparture(child) ? rows.map((row) => row.id) : partIds);
    for (const row of rows) {
      const parent = found.get(row.parent);
      if (parent === undefined) continue;
      const own = row.owner === userId;
      if ((row.owner && !own) || row.managed || (own && sharedInside.has(`${child.name}/${row.id}`))) {
        parent.shared = true;
        parent.holds = true;
      }
      const its = partFacts?.get(row.id) ?? null;
      // His own outside account is not kept by its type, so it holds nothing back either (24z.16).
      if (keptAtDeparture(child) && its?.personal !== true) {
        parent.shared = true;
        parent.holds = true;
      }
      if (child.retention === undefined) parent.holds = true;
      // His own part goes with the parent, and nobody told what is in it.
      if (own && child.offboardingFacts === undefined) parent.erasable = false;
      if (row.owner || row.managed) continue;
      if (its === null || child.retention === undefined) parent.erasable = false;
      if (its?.hasScheduled === true) parent.stopsInside.push(child.name);
      if (row.first !== null) parent.shared = true;
      if ((partNames.entries.get(row.id) ?? []).some((name) => provesOthers(name, userId))) {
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
  // Never handed over: his own mailbox or calendar, unless he shared it himself. Asked before what the
  // type says about keeping (24z.16).
  const personal = looked.facts?.personal === true;
  if (keptAtDeparture(type) && !personal) return "keep";
  const shared = personal ? looked.listed : looked.shared || [...looked.using].some(othersCanUse);
  if (shared) return "shared";
  return looked.loaded.privateHistory === "unknown" ? "unknown" : "private";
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

/** What the deletion of the person dated, by its marks (`datedType`), whoever had thrown it away. */
async function datedPage(tx: SqlExecutor, type: RegisteredType, body: CaseBody, after: string | null): Promise<string[]> {
  const params: unknown[] = [body.organisationId, body.userId, datedType(type.name)];
  const more = after === null ? "" : ` AND object_id > $${params.push(after)}`;
  const rows = await tx.query<{ id: string }>(
    `SELECT object_id AS id FROM access_offboarding_items
      WHERE organisation_id = $1 AND user_id = $2 AND object_type = $3${more} ORDER BY object_id LIMIT ${PAGE}`,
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
  /** To ask who else can use the things that use his. `null` = nobody can say it, so that alone makes nothing shared. */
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
  /** The product's own step. Missing = none. */
  leaving?: LeavingStep;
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

/**
 * Lists what the person owns and, in the same step, locks what is not provably shared. Throws
 * `AccessUnavailableError` when another product fails to answer who uses something: start it again.
 */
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
  let withoutDate = 0;

  // The keys first: they are the only thing that still works for the person.
  const frozen = await transaction(async (tx) => {
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    if (body.ordinaryMember) await freezeKeys(tx, registry, body, now());
    await forgetSuccessors(tx, body);
    return null;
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
      if (!erasable && !keptAtDeparture(type)) notDeclared.add(type.name);
      if (one.facts?.hasScheduled === true) stops.set(type.name, (stops.get(type.name) ?? 0) + 1);
      const account = one.facts?.personal === true && erasable;
      // A second look: what stood against the date may have moved away since.
      if (account && thing.lockedAt !== null && thing.purgeAfter === null) {
        const ref = { type: type.name, id, organisationId };
        if (one.holds || (await eraseByNight(tx, registry, { ref, userId, now: now(), soleUses: users.soleUses() })) === null) withoutDate += 1;
      }
      // Locked already, by this case or one before: decided, and nobody can have shared it since.
      const group =
        thing.lockedAt !== null
          ? privateHistory === "unknown" ? "unknown" : "private"
          : groupOf(type, one, users.othersCanUse);
      const locks = group === "private" || group === "unknown";
      // What a part without an owner has planned ends with its parent, and only here somebody hears of it.
      if (locks) for (const kind of one.stopsInside) stops.set(kind, (stops.get(kind) ?? 0) + 1);
      // A second look of this case moves no date.
      if (thing.lockedAt !== null && before.has(id)) continue;
      // In the trash with a date already: he threw it away himself, or an earlier deletion dated it. That one
      // keeps its day, also after a second departure (API.md). Before the night takes it, it asks once more.
      if (locks && thing.lockedAt === null && thing.deletedAt !== null && thing.purgeAfter !== null) continue;
      if (!locks) seen.add(`${type.name}/${id}`);
      if (!locks) sharedInside.add(`${type.name}/${id}`);
      let version = thing.accessVersion;
      if (!locks && thing.purgeAfter !== null) {
        // Dated in doubt by a deletion before, and proven since: the night must not come before the successor.
        const back = await giveBack(tx, registry, { ref: { type: type.name, id, organisationId }, userId, now: now() });
        version = back?.version ?? version;
      }
      await writeItem(tx, body, { type: type.name, id, item_group: group, version }, locks ? "locked" : "listed");
      if (!locks) continue;
      if (thing.lockedAt !== null) {
        // By a case before: the return in between never came here, so this departure gets its full 30 days (24z.22 d).
        if (thing.purgeAfter !== null) {
          await lockLonger(tx, registry, { ref: { type: type.name, id, organisationId }, userId, now: now() });
        }
        continue;
      }
      // A part for the successor is still his today, so the lock does not see it. The night would take it along.
      const stays = account && one.holds;
      if (stays) withoutDate += 1;
      const written = await writeAccess(tx, erasable && !stays ? registry : undated, {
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
    const counted = input.leaving?.inventory?.bind(input.leaving);
    const work =
      counted === undefined
        ? []
        : workOf(registry, await askProduct("inventory", log, () => counted(tx, { caseId, organisationId, userId, adminUserId: body.adminUserId })));
    await mark(tx, body, MARK.listed, "all", 1);
    const shared: OffboardingInventoryAnswer["shared"] = [];
    for (const row of listed) {
      if (shared.length === LIST_MAX) break;
      if (row.item_group !== "shared" || !seen.has(`${row.type}/${row.id}`)) continue;
      const { admin } = input;
      const one = await loadThing(tx, registry, { type: row.type, id: row.id, organisationId }, {
        title: ({ thing, parent }) => admin !== null && levelOf(thing, organisationId, admin, parent) !== null,
      });
      if (one === null) continue;
      const ref = { product: registry.productKey, type: row.type, id: row.id };
      shared.push({ ref, title: one.title, people: 0 });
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
        stops: [
          ...[...stops].map(([kind, count]) => ({ kind, count })),
          ...(withoutDate === 0 ? [] : [{ kind: HOLDS_KEPT, count: withoutDate }]),
          ...work,
        ],
        ...(notDeclared.size === 0 ? {} : { notDeclared: [...notDeclared].sort() }),
      },
    };
  }).then(async (result) => {
    if (!result.ok) return result;
    if (withoutDate > 0) {
      log({
        level: "warn",
        code: "ACCESS_PERSONAL_HOLDS_KEPT",
        message: "Private accounts of a person who leaves are locked without a date: something in them stays. Move it away and run the inventory again.",
        detail: { count: withoutDate },
      });
    }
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

/** One successor for each person: the last one named. A run without one takes nothing back. */
async function nameSuccessor(tx: SqlExecutor, body: CaseBody, successorUserId: string): Promise<void> {
  await tx.query(
    `DELETE FROM access_offboarding_items WHERE organisation_id = $1 AND user_id = $2 AND object_type = '${MARK.successor}' RETURNING 1`,
    [body.organisationId, body.userId],
  );
  await mark(tx, body, MARK.successor, successorUserId, 1);
}

/** A new departure starts without a successor, and who leaves now takes over from nobody any more. */
async function forgetSuccessors(tx: SqlExecutor, body: CaseBody): Promise<void> {
  await tx.query(
    `DELETE FROM access_offboarding_items
      WHERE organisation_id = $1 AND user_id = $2 AND object_type = '${MARK.successor}' AND case_id <> $3::text::uuid RETURNING 1`,
    [body.organisationId, body.userId, body.caseId],
  );
  await tx.query(
    `DELETE FROM access_offboarding_items WHERE organisation_id = $1 AND object_type = '${MARK.successor}' AND object_id = $2 RETURNING 1`,
    [body.organisationId, body.userId],
  );
}

/** The second row of `case-closed`: the return went through everything the deletion had dated. */
const DATES = "dates";

async function datesTakenBack(tx: SqlExecutor, body: CaseBody): Promise<boolean> {
  const rows = await tx.query(
    `SELECT 1 FROM access_offboarding_items
      WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = $3 AND object_id = $4`,
    [body.caseId, body.organisationId, MARK.closed, DATES],
  );
  return rows.length > 0;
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

/**
 * Freezes the keys the person made. The time of the freeze says later which ones these were. What an earlier
 * case froze and never gave back belongs to this one now, like the things it locked (24z.22 d): otherwise the
 * return would leave it frozen for ever. A key somebody froze by hand is not touched.
 */
async function freezeKeys(tx: SqlExecutor, registry: AccessRegistry, body: CaseBody, now: Date): Promise<void> {
  const keys = keysWhere(registry, body);
  if (keys === null) return;
  const at = now.toISOString();
  const earlier = await tx.query<{ at: string }>(
    `SELECT object_id AS at FROM access_offboarding_items
      WHERE case_id <> $1::text::uuid AND organisation_id = $2 AND user_id = $3 AND object_type = '${MARK.keys}' AND state = 'locked'`,
    [body.caseId, body.organisationId, body.userId],
  );
  const times = earlier.map((one) => one.at).filter((one) => one !== at);
  const next = keys.params.length + 1;
  const rows = await tx.query(
    `UPDATE ${keys.table} SET ${keys.frozenAt} = $${next}::text::timestamptz
      WHERE ${keys.where} AND (${keys.frozenAt} IS NULL OR ${keys.frozenAt} = ANY($${next + 1}::text[]::timestamptz[])) RETURNING 1`,
    [...keys.params, at, times],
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

async function writeItem(tx: SqlExecutor, body: CaseBody, item: Item, state: string): Promise<void> {
  await tx.query(
    `INSERT INTO access_offboarding_items
       (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version, state)
     VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7::int, $8)
     ON CONFLICT (case_id, object_type, object_id) DO UPDATE
       SET item_group = EXCLUDED.item_group, access_version = EXCLUDED.access_version, state = EXCLUDED.state
     RETURNING 1`,
    [body.caseId, body.organisationId, body.userId, item.type, item.id, item.item_group, item.version, state],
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
  /** The product's own step. Missing = none. */
  leaving?: LeavingStep;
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

  // A refusal of the product undoes what its step wrote, so it leaves the transaction as an error. It is
  // kept here and not in the error: a product's runner may wrap what it sees, or try again.
  const product: { refusal: OffboardingRefusal | null } = { refusal: null };
  const first = await transaction(async (tx) => {
    product.refusal = null;
    const refused = await openCase(tx, body);
    if (refused !== null) return refused;
    if ((await marked(tx, body, MARK.listed)) === 0) return no(409, "INVENTORY_REQUIRED");
    if (successorUserId === null) {
      const waiting = await tx.query(
        `SELECT 1 FROM access_offboarding_items
          WHERE case_id = $1::text::uuid AND organisation_id = $2 AND item_group = 'shared' AND state IN ('listed', 'changed') LIMIT 1`,
        [caseId, organisationId],
      );
      if (waiting.length > 0) return no(400, "SUCCESSOR_REQUIRED");
    } else await nameSuccessor(tx, body, successorUserId);
    const step = input.leaving?.execute?.bind(input.leaving);
    if (step === undefined) return null;
    product.refusal = refusalOf(await askProduct("execute", input.log, () => step(tx, { caseId, organisationId, userId, successorUserId })));
    if (product.refusal !== null) throw new Error("The product refuses to let this person go now.");
    return null;
  }).catch((error: unknown) => {
    if (product.refusal !== null) return product.refusal;
    throw error;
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
  /** The product's own step. Missing = none. */
  leaving?: LeavingStep;
  now?: () => Date;
  /** Only for a step that fails. */
  log?: Log;
}

/** The person is back within 30 days: what was locked opens, his keys work. What was handed over stays there. */
export async function offboardingReinstate(input: OffboardingReinstateInput): Promise<Result<OffboardingReinstateAnswer>> {
  const { transaction, registry, body } = input;
  const { caseId, organisationId, userId } = body;
  if (!wellFormed(body)) return no(400, "VALIDATION");
  const now = input.now ?? (() => new Date());
  const caller = systemCaller("offboarding", organisationId);

  const started = await transaction(async (tx) => {
    const refused = await openCase(tx, body, true);
    if (refused !== null) return refused;
    // First of all: a run that is still on its way locks nothing more.
    await mark(tx, body, MARK.closed, "all", 0);
    // Of this case alone: its end may come late, after the next departure has named somebody.
    await tx.query(
      `DELETE FROM access_offboarding_items
        WHERE case_id = $1::text::uuid AND organisation_id = $2 AND object_type = '${MARK.successor}' RETURNING 1`,
      [caseId, organisationId],
    );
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
        // Its erasing has begun, so he came too late for this one. It stays locked, and the others open (24y.5).
        const erasing = written !== null && !written.ok && written.code === "ERASING";
        if (written !== null && !written.ok && written.status !== 404 && !erasing) {
          throw new Error(`Offboarding could not unlock a thing (${written.code}).`);
        }
        await setState(tx, body, item, written?.ok === true ? "reinstated" : "purged");
      }
      return items;
    });
    if (!Array.isArray(page)) return page;
    if (page.length < PAGE) break;
  }
  const refusedDates = await undateAll();
  if (refusedDates !== null) return refusedDates;

  /**
   * What the deletion itself had put away with a date stands on no list of the case (`giveBack`). It gets
   * its row here, so that a repeat counts it as well. Containers first: what lies in them comes back to
   * something that is there. Once per case: a late repeat must not touch what a new deletion dated.
   */
  async function undateAll(): Promise<OffboardingRefusal | null> {
    for (const type of typesInOrder(registry).reverse()) {
      let after: string | null = null;
      for (;;) {
        const page: string[] | OffboardingRefusal | "done" = await transaction(async (tx) => {
          const refused = await openCase(tx, body, true);
          if (refused !== null) return refused;
          if (await datesTakenBack(tx, body)) return "done";
          const ids = await datedPage(tx, type, body, after);
          for (const id of ids) {
            const back = await giveBack(tx, registry, { ref: { type: type.name, id, organisationId }, userId, now: now() });
            if (back === null) continue;
            await writeItem(tx, body, { type: type.name, id, item_group: back.group, version: back.version }, "reinstated");
          }
          return ids;
        });
        if (page === "done") return null;
        if (!Array.isArray(page)) return page;
        if (page.length < PAGE) break;
        after = page[page.length - 1] as string;
      }
    }
    return transaction(async (tx) => {
      const refused = await openCase(tx, body, true);
      if (refused === null) await mark(tx, body, MARK.closed, DATES, 0);
      return refused;
    });
  }

  return transaction(async (tx) => {
    const step = input.leaving?.reinstate?.bind(input.leaving);
    if (step !== undefined) {
      const refused = await openCase(tx, body, true);
      if (refused !== null) return refused;
      await askProduct("reinstate", input.log, () => step(tx, { caseId, organisationId, userId }));
    }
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
        // Offered here it would only be refused there (24x.13). What contains it is offered as before.
        if (type.transferable === false) continue;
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
  /**
   * To ask who else can use the things that work with those of a person who left. Nothing of his is erased
   * by its date alone. `null` = nobody can be asked: what another product works with waits, and after
   * three days `overdue` counts it. That reaches a person only when the job reports the number.
   * `NO_OTHER_PRODUCTS` = no other product can use anything here, so nobody is asked. Say that only when it
   * is so, never because a client is missing. A row that names another product all the same makes its thing
   * wait.
   */
  products: OtherProducts | null;
  now?: Date;
  log: Log;
}

/**
 * One outside that hangs must not hold up the night for everybody else (24y.5: it can only delay, and
 * only its own). So many time-outs in a row for one type and organisation, or so much time for them
 * altogether, and the rest of them waits for the next night.
 */
const TIMEOUTS_MAX = 3;
const OUTSIDE_MS = 600_000;
const DAY_MS = 86_400_000;

/** Refusals of the write that only mean: this thing is not due any more. */
const PASSING: readonly string[] = ["NOT_FOUND", "VERSION_CONFLICT", "NOT_IN_TRASH", "NOT_DUE"];

/** Things with something outside whose uses are asked about together. The rest may not get its turn tonight. */
const ASKED_TOGETHER = 25;

/**
 * The nightly job of 14: erases what was in the trash or locked for 30 days. What a departure had dated is
 * asked about first, outside of every transaction (`NightQuestion`), and the write decides with the answer.
 * What has to stay is handed on in the same night (`handOnAtNight`): no later call may be needed for it.
 */
export async function purgeDue(input: PurgeDueInput): Promise<PurgeDueResult> {
  const { transaction, registry, log } = input;
  const now = input.now ?? new Date();
  const result: PurgeDueResult = { purged: 0, skipped: [] };

  type HandedOn = NonNullable<PurgeDueResult["handedOn"]>[number];
  type Outcome = PurgeDueResult["skipped"][number] | { handedOn: HandedOn } | "later" | "not-answered" | "refused" | "purged" | "passed";
  /** `leaver`: whose departure perhaps set the date. The write looks again, under the lock. */
  type Due = { ref: ThingRef; since: Date; leaver: string | null };
  const failures = new Map<string, number>();
  const unheard = new Set<string>();
  const newQuestion = (): NightQuestion => new NightQuestion(registry, input.products, failures, unheard, log);
  /** Each night begins somewhere else, so that a few that always hang or fail do not hide the rest for ever. */
  const inTurn = <T>(all: readonly T[], step: number): T[] => {
    const first = all.length <= step ? 0 : (Math.floor(now.getTime() / DAY_MS) * step) % all.length;
    return [...all.slice(first), ...all.slice(0, first)];
  };
  /**
   * What to hand to the write for these things. Things of one person are asked about in one go. `turned`:
   * their order went through `inTurn` already. A second turn on the same day can take the first one back.
   */
  const usesOf = async (question: NightQuestion, due: readonly Due[], turned = false): Promise<ReadonlyMap<Due, readonly string[]>> => {
    // A few people a product always fails for must not hide the others: not those behind them on this page,
    // so each night begins with somebody else, and not those on the next pages, so each page counts anew.
    failures.clear();
    const uses = new Map<Due, readonly string[]>();
    const people = new Map<string, { organisationId: string; userId: string; its: Due[] }>();
    for (const one of due) {
      if (one.leaver === null) continue;
      const { organisationId } = one.ref;
      const key = `${organisationId}/${one.leaver}`;
      const person = people.get(key) ?? { organisationId, userId: one.leaver, its: [] };
      person.its.push(one);
      people.set(key, person);
    }
    const each = [...people.values()];
    for (const { its, ...person } of turned ? each : inTurn(each, FAILURES_MAX)) {
      try {
        const said = await question.ask(transaction, person, its.map(({ ref }) => ref));
        for (const one of its) uses.set(one, said);
      } catch (error) {
        // Without an answer the write leaves alone what others may use. The night goes on for everybody else.
        log({
          level: "error",
          code: "ACCESS_PURGE_FAILED",
          message: "It could not be looked up who uses some things of a person who left. What others may use stays, and it is tried again tomorrow.",
          detail: { type: its[0]?.ref.type, count: its.length, error: error instanceof Error ? error.name : "unknown" },
        });
      }
    }
    return uses;
  };
  const judged = (ref: ThingRef, written: WriteAccessResult): Outcome => {
    if (written.ok) return "purged";
    const { code } = written;
    const why = (written.details as { why?: unknown } | undefined)?.why;
    if (code === "MUST_KEEP" || code === "CONTAINS_OTHER_OWNERS") return { ref, code };
    if (code === "ERASE_LATER") return why === NOT_ANSWERED ? "not-answered" : "later";
    // It was restored, moved or erased a moment ago.
    if (PASSING.includes(code)) return "passed";
    // The product said no (24m.7), or nobody can read who owns it. Then it comes up every night, and
    // somebody has to know why.
    log({
      level: "warn",
      code: "ACCESS_PURGE_REFUSED",
      message: "A thing that is due may not go. It is asked again tomorrow.",
      detail: { type: ref.type, id: ref.id, refusal: code },
    });
    return "refused";
  };
  /** What must stay gets its new owner now. In the trash of somebody who did not leave it just stays. */
  const handOn = async (tx: SqlExecutor, ref: ThingRef, soleUses: readonly string[] | undefined): Promise<Outcome | null> => {
    const why = await handOnAtNight(tx, registry, { ref, now, ...(soleUses === undefined ? {} : { soleUses }) });
    if (why === null) return null;
    // As with everything handed over: a return of the person does not take it back.
    await setLocked(tx, ref, "kept");
    return { handedOn: { ref, why } };
  };
  const mustStay = (written: WriteAccessResult): boolean =>
    !written.ok && (written.code === "MUST_KEEP" || written.code === "CONTAINS_OTHER_OWNERS");
  const purgeOne = async (tx: SqlExecutor, ref: ThingRef, soleUses: readonly string[] | undefined): Promise<Outcome> => {
    const written = await writeAccess(tx, registry, {
      ref, caller: systemCaller("purge-job", ref.organisationId), now, op: "purge", ...(soleUses === undefined ? {} : { soleUses }),
    });
    if (written.ok) await closeItems(tx, ref);
    return (mustStay(written) ? await handOn(tx, ref, soleUses) : null) ?? judged(ref, written);
  };
  /** With something outside: one thing at a time, in transactions of its own (24y.5). */
  const purgeOutside = async (ref: ThingRef, askedUses: readonly string[] | undefined, onLater: (why: string) => void): Promise<Outcome> => {
    const caller = systemCaller("purge-job", ref.organisationId);
    const alongside = (tx: SqlExecutor): Promise<void> => closeItems(tx, ref);
    const more = { alongside, onLater, ...(askedUses === undefined ? {} : { askedUses }) };
    const written = await eraseWith({ transaction, registry, ref, caller, now, log }, more);
    return (mustStay(written) ? await transaction((tx) => handOn(tx, ref, askedUses)) : null) ?? judged(ref, written);
  };
  const setLocked = async (tx: SqlExecutor, ref: ThingRef, state: "purged" | "kept"): Promise<void> => {
    await tx.query(
      `UPDATE access_offboarding_items SET state = $4
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND state = 'locked' RETURNING 1`,
      [ref.organisationId, ref.type, ref.id, state],
    );
  };
  /** The case of an offboarding does not wait for what is gone. */
  const closeItems = async (tx: SqlExecutor, ref: ThingRef): Promise<void> => {
    await setLocked(tx, ref, "purged");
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
  };
  /** Per type: since when the things are due that wait for the answer of another product. */
  const unanswered = new Map<string, Date[]>();
  const isOverdue = (since: Date): boolean => now.getTime() - since.getTime() >= OVERDUE_MS;
  /** Still there after its turn, whatever the reason. The job tells a person when the number is not 0. */
  const stays = ({ since }: Pick<Due, "since">): void => {
    if (isOverdue(since)) result.overdue = (result.overdue ?? 0) + 1;
  };
  const note = (outcome: Outcome, one: Due): void => {
    if (outcome === "purged") result.purged += 1;
    else if (outcome === "passed") return;
    else if (outcome === "refused") stays(one);
    else if (outcome === "later" || outcome === "not-answered") {
      result.later = (result.later ?? 0) + 1;
      const { type } = one.ref;
      if (outcome === "not-answered") unanswered.set(type, [...(unanswered.get(type) ?? []), one.since]);
      stays(one);
    } else if ("handedOn" in outcome) (result.handedOn ??= []).push(outcome.handedOn);
    else {
      result.skipped.push(outcome);
      // In the trash of somebody who is here, kept by law or with things of others in it: that is no fault.
      if (one.leaver !== null) stays(one);
    }
  };

  /** The things of one type and one organisation, whose outside is asked no longer than the budget allows. */
  const outsideOf = async (type: string, due: readonly Due[]): Promise<void> => {
    const turns = inTurn(due, TIMEOUTS_MAX);
    let spent = false;
    const budget = setTimeout(() => void (spent = true), OUTSIDE_MS);
    let timeouts = 0;
    let done = 0;
    const question = newQuestion();
    let uses: ReadonlyMap<Due, readonly string[]> = new Map();
    try {
      for (const one of turns) {
        if (spent || timeouts >= TIMEOUTS_MAX) break;
        if (done % ASKED_TOGETHER === 0) uses = await usesOf(question, turns.slice(done, done + ASKED_TOGETHER), true);
        done += 1;
        let hung = false;
        await attempt(one, () => purgeOutside(one.ref, uses.get(one), (why) => void (hung = why === "TIMEOUT")));
        timeouts = hung ? timeouts + 1 : 0;
      }
    } finally {
      clearTimeout(budget);
    }
    const left = turns.slice(done);
    if (left.length === 0) return;
    result.later = (result.later ?? 0) + left.length;
    left.forEach(stays);
    log({
      level: "warn",
      code: "ACCESS_ERASE_LATER",
      message: "What lies outside of the product answers too slowly. The rest of this type and organisation is asked the next night.",
      detail: { type, why: "NOT_ASKED", count: left.length },
    });
    const overdue = left.filter(({ since }) => isOverdue(since)).length;
    if (overdue > 0) {
      log({
        level: "error",
        code: "ACCESS_ERASE_OVERDUE",
        message: "Things should be gone for days, and what lies outside of the product is still not erased.",
        detail: { type, why: "NOT_ASKED", count: overdue },
      });
    }
  };
  const attempt = async (one: Due, work: () => Promise<Outcome>): Promise<void> => {
    const { ref } = one;
    try {
      note(await work(), one);
    } catch (error) {
      stays(one);
      log({
        level: "error",
        code: "ACCESS_PURGE_FAILED",
        message: "A thing that is due could not be erased. It is tried again tomorrow.",
        detail: { type: ref.type, id: ref.id, error: error instanceof Error ? error.name : "unknown" },
      });
    }
  };

  // What needs nobody outside goes first and never waits. A part still comes before what contains it:
  // a type that contains one with an outside has the outside as well.
  const inOrder = typesInOrder(registry).sort(
    (a, b) => Number(hasOutsideErase(registry, a.name)) - Number(hasOutsideErase(registry, b.name)),
  );
  for (const type of inOrder) {
    const { columns } = type;
    if (columns.organisationId === null && input.organisationId === undefined) {
      throw new AccessUsageError("OPERATION_NOT_ALLOWED", `Type ${type.name} has no organisation column: name the organisation.`);
    }
    const id = quoteIdentifier(columns.id);
    const outside = hasOutsideErase(registry, type.name);
    const waiting = new Map<string, Due[]>();
    const question = newQuestion();
    let after: string | null = null;
    for (;;) {
      const { page, last } = await transaction(async (tx): Promise<{ page: Due[]; last: string | null }> => {
        const params: unknown[] = [now];
        let where = `${quoteIdentifier(columns.purgeAfter)} < $1`;
        if (columns.organisationId !== null && input.organisationId !== undefined) {
          where += ` AND ${quoteIdentifier(columns.organisationId)} = $${params.push(input.organisationId)}`;
        }
        if (after !== null) where += ` AND ${id} > ${idParam(type, `$${params.push(after)}`)}`;
        const org = columns.organisationId === null ? "NULL" : `${quoteIdentifier(columns.organisationId)}::text`;
        const rows = await tx.query<{ id: string; org: string | null; since: Date; owner: string | null; locked: Date | null }>(
          `SELECT ${id}::text AS id, ${org} AS org, ${quoteIdentifier(columns.purgeAfter)} AS since, ${quoteIdentifier(columns.ownerUserId)}::text AS owner, ${quoteIdentifier(columns.lockedAt)} AS locked FROM ${quoteIdentifier(type.table)} WHERE ${where} ORDER BY ${id} LIMIT ${PAGE}`,
          params,
        );
        // No call can name such a row, so nobody can erase it. It must not end the page for what lies behind it.
        for (const row of rows) if (!isThingId(type, row.id)) stays({ since: new Date(row.since) });
        const due = rows
          .filter((row) => isThingId(type, row.id))
          .map((row) => ({
            ref: { type: type.name, id: row.id, organisationId: row.org ?? (input.organisationId as string) },
            since: new Date(row.since),
            leaver: row.owner,
            locked: row.locked !== null,
          }));
        const dated = await datedAmong(tx, type.name, due.map(({ ref }) => ref));
        // Only what a departure dated is asked about. His own date in the trash is nobody's question.
        const page = due.map(({ ref, since, leaver, locked }) => ({ ref, since, leaver: locked || dated(ref) ? leaver : null }));
        return { page, last: rows.length < PAGE ? null : (rows[rows.length - 1]?.id ?? null) };
      });
      if (outside) {
        for (const one of page) {
          const its = waiting.get(one.ref.organisationId);
          if (its === undefined) waiting.set(one.ref.organisationId, [one]);
          else its.push(one);
        }
      } else {
        const uses = await usesOf(question, page);
        try {
          const outcomes = await transaction(async (tx) => {
            const made: Array<[Outcome, Due]> = [];
            for (const one of page) made.push([await purgeOne(tx, one.ref, uses.get(one)), one]);
            return made;
          });
          for (const [outcome, one] of outcomes) note(outcome, one);
        } catch {
          // One thing that cannot be erased must not keep the other 199 for ever.
          for (const one of page) await attempt(one, () => transaction((tx) => purgeOne(tx, one.ref, uses.get(one))));
        }
      }
      if (last === null) break;
      after = last;
    }
    for (const due of waiting.values()) await outsideOf(type.name, due);
  }
  const waitsFor = [...unheard].sort();
  if (unanswered.size > 0 && waitsFor.length > 0) result.waitsFor = waitsFor;
  for (const [type, since] of unanswered) {
    const why = NOT_ANSWERED;
    log({
      level: "warn",
      code: "ACCESS_ERASE_LATER",
      message: "Another product did not say who else uses some things of a person who left. They stay, and it is asked again the next night.",
      detail: { type, why, count: since.length, waitsFor },
    });
    const overdue = since.filter(isOverdue).length;
    if (overdue > 0) {
      log({
        level: "error",
        code: "ACCESS_ERASE_OVERDUE",
        message: "Things of a person who left should be gone for days, and another product still does not say who else uses them.",
        detail: { type, why, count: overdue, waitsFor },
      });
    }
  }
  const { handedOn = [] } = result;
  if (handedOn.length > 0) {
    log({
      level: "warn",
      code: "ACCESS_PURGE_HANDED_ON",
      message: "Things of a person who left must stay, because others need them or the law keeps them. Whoever the case named as successor has them now, or the admins of the product.",
      detail: { count: handedOn.length, things: handedOn.slice(0, 50).map(({ ref, why }) => ({ type: ref.type, id: ref.id, why })) },
    });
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

/** Which of these carry the mark of a deletion (`datedType`). In one question per organisation. */
async function datedAmong(tx: SqlExecutor, type: string, refs: readonly ThingRef[]): Promise<(ref: ThingRef) => boolean> {
  const ids = new Map<string, string[]>();
  for (const { organisationId, id } of refs) ids.set(organisationId, [...(ids.get(organisationId) ?? []), id]);
  const found = new Set<string>();
  for (const [organisationId, its] of ids) {
    const rows = await tx.query<{ id: string }>(
      `SELECT object_id AS id FROM access_offboarding_items
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[])`,
      [organisationId, datedType(type), its],
    );
    for (const { id } of rows) found.add(`${organisationId}/${id}`);
  }
  return ({ organisationId, id }) => found.has(`${organisationId}/${id}`);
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
    // Whoever named him as successor has none now.
    await tx.query(
      `DELETE FROM access_offboarding_items WHERE object_type = '${MARK.successor}' AND object_id = $1${only} RETURNING 1`,
      params,
    );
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
      // The mark beside a date of the deletion stays as long as the thing may still be given back or handed
      // over, and so does the name of the one it would go to.
      const marks = [...known.map(({ name }) => datedType(name)), MARK.successor];
      await tx.query(
        `DELETE FROM access_offboarding_items WHERE user_id = $1${only}
            AND NOT (object_type = ANY($${params.length + 1}::text[])) RETURNING 1`,
        [...params, stillOwned === 0 ? [] : marks],
      );
    }
    return { entriesRemoved, waitsForPurge, stillOwned };
  });
}

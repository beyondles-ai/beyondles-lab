/**
 * What the dialog, the locked page, the trash and the share preview say (SPEC-access-core 13, 14),
 * without HTTP. `core/access-routes/` answers it, behind Next and behind Express.
 *
 * Two steps everywhere, because no network call happens in a transaction: `load…` reads the rows
 * and judges them by the rule, the function after it asks for names.
 *
 * What a reader may not see is dropped HERE and not in the browser: the names of teams he is not
 * in, the title of a parent or a used thing he cannot open, and for `see` and `use` everything but
 * the owner.
 */
import {
  ENTRY_CONSENT,
  circleOf,
  listedPrincipals,
  loadConsent,
  loadConsents,
  questionFingerprint,
  questionOf,
  usingPrincipal,
} from "./consents";
import { checkConsents, consentPlace, type ItemOwner } from "./consent-service";
import { isUuid, keptAmong, loadEntries, loadThing, loadThings, loadWaiting, titlesFrom, type LoadedThing } from "./executor";
import { quoteIdentifier, sqlAccess } from "./filters";
import { asReleased, atRest, canPurge, canRestore, decodeEntry, inTrashView, levelOf, levelThroughOwn } from "./levels";
import { countPeople, each, logCutList, membersReader, type PeopleCount } from "./members";
import { checkRefusal, containerOf, gainedThroughParent, holdsBack, mayChangeList, planAccessChange, releasedPair, unconfirmed, warningName } from "./patch";
import { recheckPendingEntries } from "./pending";
import { P, parsePrincipal } from "./principals";
import { allowedLevel, kindsOffered, levelsOffered, typeOf } from "./registry";
import { resendCircle, sendCircle } from "./run-circle";
import {
  AccessUnavailableError,
  type AccessConsent,
  type AccessEntry,
  type AccessEntryView,
  type AccessPatch,
  type AccessPlan,
  type AccessPlatformClient,
  type AccessProductClient,
  type AccessRegistry,
  type AccessThing,
  type Caller,
  type CheckedPrincipal,
  type ConsentsCheckAnswer,
  type ConsentsCheckBody,
  type ConsentView,
  type EntryInput,
  type GetAccessBody,
  type KindLabel,
  type Level,
  type LevelVia,
  type LockedDetails,
  type Log,
  type MembersOf,
  type MyRequest,
  type OwnerLabelsAnswer,
  type OwnerView,
  type PendingSources,
  type PendingView,
  type PlanAccessChangeInput,
  type PreviewAnswer,
  type PreviewWarning,
  type Ref,
  type RegisteredType,
  type RequestView,
  type RunInTransaction,
  type SqlExecutor,
  type StoredLevel,
  type ThingRef,
  type ThingsSummaryAnswer,
  type ThingsSummaryBody,
  type TrashPage,
  type UsedByAnswer,
  type UsedThing,
  type UsedThingAnswer,
  type UsedThingView,
  type WriteAccessResult,
} from "./types";
import { reachHere } from "./using";
import { isAnswerFor, loadReleased, usingThings, writeAccess, type UsingThing } from "./write";

export type AccessLanguage = "en" | "de";

/** What the answers are made of. Only the first three are needed, the rest makes them richer. */
export interface AccessViewSources {
  registry: AccessRegistry;
  transaction: RunInTransaction;
  platform: AccessPlatformClient;
  /** The other products (12.2, 13.7). Without it nothing of them can be used in a shared thing. */
  products?: AccessProductClient | null;
  /**
   * The members of the product's own groups. For "can still use this through Sales", for the
   * deciders at a place and for the number of people. For the rest the platform is asked.
   */
  membersOf?: MembersOf;
  /** The names of the product's own groups (`group:<product>:…`). */
  labGroupLabels?(organisationId: string, principals: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** The product's own answer about its groups, before one gets a new or higher entry. Without it: unknown. */
  checkLabGroups?(
    caller: Caller,
    principals: readonly string[],
  ): Promise<ReadonlyMap<string, CheckedPrincipal>>;
  /** For a thing made of others: from how many sources, and how many of them the caller sees. */
  derived?(
    tx: SqlExecutor,
    ref: ThingRef,
    caller: Caller,
  ): Promise<{ sourceCount: number; visibleToCaller: number } | null>;
  /** Warnings of 13.8 only the product can know. Asked for changes that open something. */
  warnings?(
    tx: SqlExecutor,
    /** `toParentId`: a move under this parent, whose list the thing takes over. */
    question: { ref: ThingRef; patch: AccessPatch; caller: Caller; toParentId?: string },
  ): Promise<readonly PreviewWarning[]>;
  /** Opening the dialog looks at waiting entries again (12.2). The same object as in the outbox loop. */
  pending?: PendingSources;
  log: Log;
  now?: () => Date;
}

export interface Refused {
  ok: false;
  status: number;
  code: string;
  details?: Record<string, unknown>;
}
const refuse = (status: number, code: string, details?: Record<string, unknown>): Refused => ({
  ok: false,
  status,
  code,
  ...(details === undefined ? {} : { details }),
});

const RANK: Readonly<Record<Level, number>> = { see: 1, use: 2, change: 3, owner: 4 };
const CHECK_MAX = 100;

const knows = (registry: AccessRegistry, type: string): boolean =>
  Object.prototype.hasOwnProperty.call(registry.types, type);
const refKey = (ref: Pick<Ref, "type" | "id">): string => `${ref.type}/${ref.id}`;
const unique = (values: Iterable<string>): string[] => [...new Set(values)];

/* -------------------------------------------------------------------------------- names */

const WORDS = {
  company: { en: "Whole company", de: "Ganze Firma" },
  orgAdmins: { en: "Admins of the organisation", de: "Admins der Organisation" },
  productAdmins: { en: "Admins of this product", de: "Admins dieses Produkts" },
  aTeam: { en: "Managers of a team", de: "Leitung eines Teams" },
  aGroup: { en: "A group of this product", de: "Eine Gruppe dieses Produkts" },
} as const;

/** The words for the whole company, for a search field as well. */
export const COMPANY_WORDS = WORDS.company;

interface Named {
  label: string | null;
  /** `false` for somebody who left, and for a team or a capability that is gone or not visible. */
  known: boolean;
  hasProduct?: boolean;
  archived?: boolean;
}

export class AccessNames {
  constructor(
    private readonly language: AccessLanguage,
    private readonly named: ReadonlyMap<string, Named>,
    /** False after a write whose names could not be loaded (13.2). */
    readonly complete: boolean,
  ) {}

  get(principal: string): Named | undefined {
    return this.named.get(principal);
  }
  person(userId: string | null): string | null {
    return userId === null ? null : (this.named.get(`user:${userId}`)?.label ?? null);
  }
  /** A name for an entry. `null` = nobody may say it, or it has none. */
  of(principal: string): string | null {
    const parsed = parsePrincipal(principal);
    if (parsed === null) return null;
    if (parsed.kind === "org") return WORDS.company[this.language];
    if (parsed.kind === "platform_group") return this.place(principal);
    return this.named.get(principal)?.label ?? null;
  }
  /** A place always has words: "managed by" stands where the owner would stand. */
  place(principal: string): string {
    const parsed = parsePrincipal(principal);
    if (parsed?.group === "org-admins") return WORDS.orgAdmins[this.language];
    if (parsed?.group === "product-admins") return WORDS.productAdmins[this.language];
    if (parsed?.group === "team-managers") {
      const team = this.named.get(`team:${parsed.id}`)?.label;
      if (!team) return WORDS.aTeam[this.language];
      return this.language === "de" ? `Leitung von ${team}` : `Managers of ${team}`;
    }
    return this.named.get(principal)?.label ?? WORDS.aGroup[this.language];
  }
  ownerOf(owner: ItemOwner): string | null {
    if (owner.ownerUserId !== null) return this.person(owner.ownerUserId);
    return owner.managedBy === null ? null : this.place(owner.managedBy);
  }
}

/**
 * Every principal whose name is needed, asked in one go. Throws when the platform does not answer.
 * A team, and the place of its managers, is named only for a `reader` who may see that team (24z.22 l).
 * For everybody else, and without a reader, the platform is not even asked: `place` then has the
 * neutral words, and the team itself no name.
 * A capability is not among them: whether the reader may know its name is said by its own product.
 */
export async function loadNames(
  sources: AccessViewSources,
  input: {
    organisationId: string;
    actorUserId: string;
    language: AccessLanguage;
    principals: Iterable<string | null>;
    /** Who reads the names. The actor only asks the platform: he may be somebody else. */
    reader?: Caller | null;
  },
): Promise<AccessNames> {
  const { organisationId, actorUserId } = input;
  const reader = input.reader?.organisationId === organisationId ? input.reader : null;
  const people: string[] = [];
  const others: string[] = [];
  const groups: string[] = [];
  for (const principal of new Set(input.principals)) {
    const parsed = principal === null ? null : parsePrincipal(principal);
    if (parsed === null) continue;
    if (parsed.kind === "user") people.push(parsed.principal);
    else if (parsed.kind === "team" || parsed.group === "team-managers") {
      if (reader !== null && seesTeam(reader, parsed.id ?? "")) others.push(`team:${parsed.id}`);
    } else if (parsed.kind === "lab_group" && parsed.productKey === sources.registry.productKey) groups.push(parsed.principal);
  }
  const named = new Map<string, Named>();
  const parts: Array<{ principals: string[]; labelsOnly: boolean }> = [];
  for (const [list, labelsOnly] of [[unique(people), false], [unique(others), true]] as const) {
    for (let at = 0; at < list.length; at += CHECK_MAX) parts.push({ principals: list.slice(at, at + CHECK_MAX), labelsOnly });
  }
  // Persons are asked in full: only that answer says who has the product.
  await each(parts, async ({ principals, labelsOnly }) => {
    const checked = await sources.platform.checkPrincipals({
      organisationId,
      actorUserId,
      principals,
      ...(labelsOnly ? { labelsOnly: true as const } : {}),
    });
    for (const principal of principals) {
      const answer = checked.get(principal);
      if (answer === undefined || (!answer.ok && answer.code === "UNAVAILABLE")) {
        throw new AccessUnavailableError("The platform did not name everybody.");
      }
      named.set(principal, {
        label: answer.label ?? null,
        known: answer.ok,
        ...(answer.ok && answer.hasProduct !== undefined ? { hasProduct: answer.hasProduct } : {}),
        ...(answer.ok && answer.archived !== undefined ? { archived: answer.archived } : {}),
      });
    }
  });
  if (groups.length > 0 && sources.labGroupLabels !== undefined) {
    for (const [principal, label] of await sources.labGroupLabels(organisationId, unique(groups))) {
      named.set(principal, { label, known: true });
    }
  }
  return new AccessNames(input.language, named, true);
}

/* --------------------------------------------------------------------- who may know what */

/** May this person know the name of the team? His own teams, and all for an organisation admin (13.4). */
export function seesTeam(caller: Caller, teamId: string): boolean {
  return (
    caller.principals.includes(`team:${teamId}`) ||
    caller.principals.includes(`group:team-managers:${teamId}`) ||
    caller.principals.includes(`group:org-admins:${caller.organisationId}`)
  );
}
function isHidden(caller: Caller, principal: string): boolean {
  const parsed = parsePrincipal(principal);
  const names = parsed?.kind === "team" || parsed?.group === "team-managers";
  return names && !seesTeam(caller, parsed?.id ?? "");
}

/** The person or the place behind a thing. One without its own belongs to the owner of its parent (5.3). */
export function ownerBehind({ thing, parent }: Pick<LoadedThing, "thing" | "parent">): ItemOwner {
  const own = thing.ownerUserId !== null || thing.managedBy !== null;
  const from = own || parent === null ? thing : parent;
  return { ownerUserId: from.ownerUserId, managedBy: from.managedBy };
}
const principalOf = ({ ownerUserId, managedBy }: ItemOwner): string | null =>
  ownerUserId === null ? managedBy : `user:${ownerUserId}`;

function kindOf(registry: AccessRegistry, type: string): KindLabel {
  const { labels } = typeOf(registry, type);
  return { type, en: labels.en, de: labels.de };
}

/* ------------------------------------------------------------------- things that use others */

/** One thing that works with others, as far as this product knows it. */
interface Using {
  /** `null` when the reader may not see it. */
  title: string | null;
  visible: boolean;
  owner: ItemOwner;
  /** Everybody on the list, the owner and the parent's list included. */
  principals: string[];
  /** Of these who gets in now: at rest the owner and the managers of the place alone (24m.6). */
  reached: string[];
}

/** `cap:<id>` or `thing:<this product>/<type>/<id>` as a thing of this product, else `null`. */
function ownRef(registry: AccessRegistry, usedBy: string): { type: string; id: string } | null {
  const parsed = parsePrincipal(usedBy);
  if (parsed === null || parsed.id === null) return null;
  const ref =
    parsed.kind === "cap" && registry.productKey === "horaizon"
      ? { type: "capability", id: parsed.id }
      : parsed.kind === "thing" && parsed.productKey === registry.productKey && parsed.type !== null
        ? { type: parsed.type, id: parsed.id }
        : null;
  return ref !== null && knows(registry, ref.type) ? ref : null;
}

/** The product a `used_by` belongs to. */
function productOf(usedBy: string): string | null {
  const parsed = parsePrincipal(usedBy);
  return parsed?.kind === "cap" ? "horaizon" : parsed?.kind === "thing" ? parsed.productKey : null;
}

/** Whether this reader sees a thing: the question a title depends on. `null` = nobody reads. */
const seenBy =
  (organisationId: string, reader: Caller | null) =>
  ({ thing, parent }: LoadedThing): boolean =>
    reader !== null && levelOf(thing, organisationId, reader, parent) !== null;

async function loadUsing(
  tx: SqlExecutor,
  registry: AccessRegistry,
  organisationId: string,
  reader: Caller | null,
  usedBy: readonly string[],
): Promise<Map<string, Using>> {
  const found = new Map<string, Using>();
  for (const name of usedBy) {
    const ref = ownRef(registry, name);
    if (ref === null) continue;
    const loaded = await loadThing(tx, registry, { ...ref, organisationId }, { title: seenBy(organisationId, reader) });
    if (loaded === null) continue;
    const { thing, parent } = loaded;
    const above = thing.inherits && parent !== null ? parent : null;
    const entries = [...(await loadEntries(tx, thing)), ...(above === null ? [] : await loadEntries(tx, above))];
    const visible = reader !== null && levelOf(thing, organisationId, reader, parent) !== null;
    const all = (list: readonly AccessEntry[]): string[] =>
      unique([...circleOf({ ...thing, entries: list }), ...(above === null ? [] : circleOf({ ...above, entries: [] }))]);
    found.set(name, {
      title: visible ? loaded.title : null,
      visible,
      owner: ownerBehind(loaded),
      principals: all(entries),
      reached: all(atRest(thing, parent) ? [] : entries),
    });
  }
  return found;
}

/**
 * `things/summary` for things of this product (13.7). A thing it does not know is left out: nobody can
 * use what is not there. `othersCanUse` is `true` only when that is proven, because whoever asks hands a
 * private thing over with it (owner's decision of 29 Dec 2026), and `false` only when nothing is open,
 * because whoever asks erases at once with that. `null`: it is here, and nobody here can say for sure. Then
 * the night of whoever asks waits, while a thing that is left out is let go once its days are over.
 */
export async function summarizeThings(
  sources: AccessViewSources,
  input: { organisationId: string; reader: Caller | null; body: ThingsSummaryBody; language: AccessLanguage },
): Promise<ThingsSummaryAnswer> {
  const { organisationId, body } = input;
  const { soleUserId } = body;
  const others = new Map<string, boolean | null>();
  const using = await sources.transaction(async (tx) => {
    const found = await loadUsing(tx, sources.registry, organisationId, input.reader, unique(body.usedBy));
    if (soleUserId === undefined) return found;
    // The stored entries, also of a thing at rest or in the trash: they come back (18.1).
    for (const name of found.keys()) {
      const reach = await reachHere(tx, sources.registry, { organisationId, userId: soleUserId }, [name]);
      const open = !reach.others && (reach.unclear || reach.elsewhere.length > 0);
      others.set(name, open ? null : reach.others);
    }
    return found;
  });
  const names = await loadNames(sources, {
    organisationId,
    actorUserId: body.userId,
    language: input.language,
    reader: input.reader,
    // A job asks in the name of the person who is gone: nobody reads the names, and the platform may not
    // answer him any more.
    principals: body.userId === soleUserId ? [] : [...using.values()].map(({ owner }) => principalOf(owner)),
  });
  const members = membersReader(sources, organisationId);
  const items = await each([...using], async ([usedBy, one]) => ({
    usedBy,
    label: one.title,
    ownerName: names.ownerOf(one.owner),
    ...(await countPeople(members, one.reached)),
    ...(soleUserId === undefined ? {} : { othersCanUse: others.get(usedBy) ?? null }),
  }));
  return { items };
}

/* ------------------------------------------------------------------------ the dialog, rows */

/** What one look into the database says about a thing the caller has a level on. */
export interface DialogFacts {
  ref: ThingRef;
  loaded: LoadedThing;
  level: Level;
  parentTitle: string | null;
  /** Only with `change` and `owner`. */
  full: null | {
    entries: AccessEntry[];
    /** While the thing inherits, and of a parent at rest: its keys do not say who is on its list. */
    parentEntries: AccessEntry[];
    childrenWithOwnAccess: number;
    consents: AccessConsent[];
    waiting: Array<EntryInput>;
    /** What this product's own used things still miss for the waiting entries. */
    missing: { items: ConsentsCheckAnswer["items"]; owners: ItemOwner[] };
    /** `null` = the type uses nothing. */
    used: UsedThing[] | null;
    ownUsed: Map<string, { title: string | null; owner: ItemOwner }>;
    using: Map<string, Using>;
    derived: { sourceCount: number; visibleToCaller: number } | null;
  };
}

/** `null` = the caller has no level, for whatever reason. All of them are the same 404 (13.5). */
export async function loadDialogFacts(
  tx: SqlExecutor,
  sources: Pick<AccessViewSources, "registry" | "derived">,
  caller: Caller,
  ref: ThingRef,
): Promise<DialogFacts | null> {
  const { registry } = sources;
  if (!knows(registry, ref.type)) return null;
  const loaded = await loadThing(tx, registry, ref, { title: seenBy(ref.organisationId, caller) });
  if (loaded === null) return null;
  const { thing, parent } = loaded;
  const org = ref.organisationId;
  const level = levelOf(thing, org, caller, parent);
  if (level === null) return null;

  let parentTitle: string | null = null;
  if (parent !== null && levelOf(parent, org, caller) !== null) {
    parentTitle = (await loadThing(tx, registry, parent, { title: true }))?.title ?? null;
  }
  const facts: DialogFacts = { ref, loaded, level, parentTitle, full: null };
  if (level === "see" || level === "use") return facts;

  const entries = await loadEntries(tx, thing);
  const consents = await loadConsents(tx, ref);
  const waiting = (await loadWaiting(tx, ref)).map(({ principal, level: wanted }) => ({ principal, level: wanted }));
  const declared = typeOf(registry, ref.type);
  const used = declared.usedThings === undefined ? null : [...(await declared.usedThings(tx, ref))];
  const mine = (used ?? []).filter((item) => item.product === registry.productKey && knows(registry, item.type));
  const ownUsed: NonNullable<DialogFacts["full"]>["ownUsed"] = new Map();
  for (const item of mine) {
    const one = await loadThing(tx, registry, { type: item.type, id: item.id, organisationId: org }, { title: seenBy(org, caller) });
    if (one === null) continue;
    const visible = levelOf(one.thing, org, caller, one.parent) !== null;
    ownUsed.set(refKey(item), { title: visible ? one.title : null, owner: ownerBehind(one) });
  }
  const missing: NonNullable<DialogFacts["full"]>["missing"] = { items: [], owners: [] };
  if (waiting.length > 0 && mine.length > 0 && caller.personUserId !== null) {
    const answer = await checkConsents(tx, registry, {
      organisationId: org,
      callingProduct: registry.productKey,
      actor: caller,
      body: questionFor(registry, ref, caller.personUserId, waiting.map((entry) => entry.principal), mine),
    });
    if (answer.ok) Object.assign(missing, { items: answer.answer.items, owners: answer.owners });
  }
  facts.full = {
    entries,
    parentEntries: parent !== null && (thing.inherits || parent.held === true) ? await loadEntries(tx, parent) : [],
    childrenWithOwnAccess: await countChildren(tx, registry, ref),
    consents,
    waiting,
    missing,
    used,
    ownUsed,
    using: await loadUsing(tx, registry, org, caller, usedByOf(entries, consents)),
    derived: (await sources.derived?.(tx, ref, caller)) ?? null,
  };
  return facts;
}

/** The things that work with this one: its `cap:` and `thing:` entries and its live consents. */
function usedByOf(entries: readonly AccessEntry[], consents: readonly AccessConsent[]): string[] {
  return unique([
    ...entries.map((entry) => entry.principal).filter((principal) => productOf(principal) !== null),
    ...consents.map((consent) => consent.usedBy),
  ]);
}

function questionFor(
  registry: AccessRegistry,
  ref: ThingRef,
  actorUserId: string,
  circle: readonly string[],
  used: readonly UsedThing[],
): ConsentsCheckBody {
  return {
    usedBy: usingPrincipal(registry, ref.type, ref.id),
    circle: unique(circle),
    actorUserId,
    refs: used.map(({ type, id, slot }) => ({ type, id, slot })),
  };
}

async function countChildren(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef): Promise<number> {
  let count = 0;
  for (const { table, columns, parent } of Object.values(registry.types)) {
    if (parent?.type !== ref.type) continue;
    const params: unknown[] = [ref.id];
    let where = `${quoteIdentifier(parent.column)}::text = $1 AND NOT ${quoteIdentifier(columns.inherits)}
      AND ${quoteIdentifier(columns.deletedAt)} IS NULL AND ${quoteIdentifier(columns.lockedAt)} IS NULL`;
    if (columns.organisationId !== null) {
      where += ` AND ${quoteIdentifier(columns.organisationId)} = $${params.push(ref.organisationId)}`;
    }
    const rows = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdentifier(table)} WHERE ${where}`, params);
    count += rows[0]?.n ?? 0;
  }
  return count;
}

/** Entries that wait may be free by now. Asked when somebody who may share opens the dialog (12.2). */
export async function refreshWaiting(sources: AccessViewSources, facts: DialogFacts): Promise<boolean> {
  if (sources.pending === undefined || facts.full === null || facts.full.waiting.length === 0) return false;
  const { released, declined } = await recheckPendingEntries({
    transaction: sources.transaction,
    registry: sources.registry,
    sources: sources.pending,
    platform: sources.platform,
    only: facts.ref,
    ...(sources.now === undefined ? {} : { now: sources.now }),
    log: sources.log,
  });
  return released + declined > 0;
}

/* ----------------------------------------------------------------------- the dialog, answer */

export interface DialogReader {
  caller: Caller;
  language: AccessLanguage;
  /** The person's own token, for his requests. `null` = they are not shown. */
  userToken: string | null;
  /**
   * After a write that is committed. Whatever cannot be loaded now is left out and said so:
   * `namesUnavailable` (13.2). Before a read, a missing name is a 503.
   */
  written?: true;
}

/** The person of a dialog. Every caller of a route here has one: the routes see to it. */
function personOf(caller: Caller): string {
  if (caller.personUserId === null) throw new AccessUnavailableError("Only a person can ask for names.");
  return caller.personUserId;
}

/** The body of 13.1, full or reduced. */
export async function accessBody(
  sources: AccessViewSources,
  facts: DialogFacts,
  reader: DialogReader,
): Promise<GetAccessBody> {
  if (reader.written !== true) return bodyOf(sources, facts, reader, true);
  try {
    return await bodyOf(sources, facts, { ...reader, written: undefined }, true);
  } catch (error) {
    // The write stands. What went wrong is only the picture of it.
    sources.log({
      level: "warn",
      code: "ACCESS_NAMES_UNAVAILABLE",
      message: "A list was saved, and the names for the answer could not be loaded.",
      detail: { type: facts.ref.type, id: facts.ref.id, error: error instanceof Error ? error.name : "unknown" },
    });
    return bodyOf(sources, facts, reader, false);
  }
}

async function bodyOf(
  sources: AccessViewSources,
  facts: DialogFacts,
  reader: Omit<DialogReader, "written"> & { written?: true | undefined },
  ask: boolean,
): Promise<GetAccessBody> {
  const { registry } = sources;
  const { ref, loaded, level, full } = facts;
  const { caller, language } = reader;
  const { thing } = loaded;
  const behind = ownerBehind(loaded);
  const via = levelVia(facts, caller);
  const wanted: Array<string | null> = [principalOf(behind), via.through];

  const nobody = new AccessNames(language, new Map(), false);
  const name = (principals: Iterable<string | null>): Promise<AccessNames> | AccessNames =>
    ask
      ? loadNames(sources, { organisationId: ref.organisationId, actorUserId: personOf(caller), language, reader: caller, principals })
      : nobody;
  const base = (names: AccessNames) => ({
    version: thing.accessVersion,
    kind: kindOf(registry, ref.type),
    // A type without a title is called what it is. The dialog needs a text here.
    title: loaded.title ?? typeOf(registry, ref.type).labels[language],
    owner: ownerView(behind, names),
    managedBy: behind.managedBy === null ? null : { label: names.place(behind.managedBy) },
    myLevelVia: viaView(via, names, facts.parentTitle),
    humanPresent: caller.humanPresent,
  });

  if (full === null) {
    const mine = ask ? await myRequestFor(sources, ref, reader.userToken) : null;
    return { ...base(await name(wanted)), myLevel: level as "see" | "use", myRequest: mine };
  }

  const org = ref.organisationId;
  const rows = rowsOf(facts);
  const shown = rows.filter((row) => !isHidden(caller, row.principal));
  const hidden = unique(rows.filter((row) => isHidden(caller, row.principal)).map((row) => row.principal)).length;
  const mayDecide = level === "owner";
  const mayShare = mayChangeList(typeOf(registry, ref.type), level as Level);
  const consents = mayDecide ? full.consents : [];
  const asking = full.consents.filter((consent) => consent.givenAt === null && consent.slotOrKind === ENTRY_CONSENT);

  // Who is asked is who can answer.
  const requests = ask && mayShare ? await sources.platform.openRequests(org, ref) : [];
  const users = ask ? await usersOf(sources, facts, caller, language) : null;
  const waits = ask ? await waitingFor(sources, facts, caller) : { items: [], owners: [] };
  const usedThings = await usedView(sources, facts, caller, ask);
  const notes = ask ? await teamsAbove(sources, org, shown) : new Map<string, { level: Level; principal: string }>();

  const names = await name([
    ...wanted,
    ...shown.map((row) => row.principal),
    ...full.waiting.map((entry) => entry.principal),
    ...asking.map((consent) => consent.usedBy),
    ...consents.flatMap((consent) => [...consent.circle, consent.requestedBy === null ? null : `user:${consent.requestedBy}`]),
    ...requests.map((request) => `user:${request.userId}`),
    ...waits.owners.map(principalOf),
    ...(usedThings.owners ?? []).map(principalOf),
  ]);

  // The name of a using thing is what its own product tells THIS reader. No answer = no name.
  const labelOf = (principal: string): string | null =>
    names.complete ? (users?.items.get(principal)?.label ?? names.of(principal)) : null;
  const above = loaded.parent;
  const beyond = above === null ? new Map<string, number>() : listedPrincipals(above.held === true ? asReleased(above, full.parentEntries) : above, null);
  const present = caller.humanPresent;
  const owns = level === "owner" && present;
  const edits = present && mayShare;
  const view = (row: Row): AccessEntryView => entryView(row, facts, names, notes, edits, labelOf(row.principal));
  const container = containerOf(registry, thing, above);
  const { parent: contained, transferable } = typeOf(registry, ref.type);
  const kinds = kindsOffered(registry, ref.type);
  return {
    ...base(names),
    myLevel: level as "change" | "owner",
    entries: shown.map(view),
    hiddenEntries: hidden,
    public: {
      level: (full.entries.find((entry) => entry.principal === P.public)?.level ?? null) as "see" | "use" | null,
      offered: allowedLevel(registry, ref.type, "public") !== null,
    },
    ...(atRest(thing, above) ? { held: true as const } : {}),
    inherits:
      contained === undefined || above === null
        ? null
        : { on: thing.inherits, parent: { type: above.type, id: above.id, title: facts.parentTitle } },
    beyondParent:
      above === null || thing.inherits
        ? []
        : shown.filter((row) => row.from === "own" && (beyond.get(row.principal) ?? 0) < RANK[row.level]).map(view),
    childrenWithOwnAccess: full.childrenWithOwnAccess,
    levelsOffered: levelsOffered(registry, ref.type),
    ...(kinds === null ? {} : { kindsOffered: kinds }),
    orgSharingAllowed: mayShareWithCompany(caller),
    usedIn: users === null ? { unavailable: true } : users.usedIn,
    usedThings: usedThings.view(names),
    consents: await Promise.all(consents.map((consent) => consentView(sources, consent, consents, caller, names, users?.items ?? new Map()))),
    pending: [
      ...full.waiting.map((entry) => ({
        ...entry,
        waitingFor: waits.items.flatMap((item, at) =>
          item.status !== "covered" && !item.actorIsOwner && item.principals.includes(entry.principal)
            ? [{ ref: item.ref, ownerName: item.ownerName ?? ownerNameAt(waits.owners[at], names) }]
            : [],
        ),
      })),
      ...asking.map((consent) => ({
        principal: consent.usedBy,
        level: consent.requestedLevel ?? "see",
        waitingFor: [
          { ref: { product: registry.productKey, type: ref.type, id: ref.id }, ownerName: names.ownerOf(behind) },
        ],
      })),
    ]
      .filter((entry) => !isHidden(caller, entry.principal))
      .map((entry): PendingView => ({ ...entry, label: labelOf(entry.principal) })),
    requests: requests.map((request): RequestView => ({ ...request, name: names.person(request.userId) })),
    derived: full.derived,
    actions: {
      share: edits,
      public: owns && allowedLevel(registry, ref.type, "public") !== null,
      inherits: owns && contained !== undefined && above !== null,
      // A thing that belongs to its parent's owner has nobody to transfer it from (10.3).
      transfer: owns && transferable !== false && (thing.ownerUserId !== null || thing.managedBy !== null),
      trash: present && typeOf(registry, ref.type).trashable !== false,
      // Out of the trash only, and a thing in the trash has no dialog.
      purge: false,
      ...(container === null ? {} : { container: owns }),
    },
    ...(container === null || !owns ? {} : { container }),
    ...(names.complete ? {} : { namesUnavailable: true as const }),
  };
}

const ownerNameAt = (owner: ItemOwner | undefined, names: AccessNames): string | null =>
  owner === undefined ? null : names.ownerOf(owner);

function ownerView({ ownerUserId }: ItemOwner, names: AccessNames): OwnerView | null {
  if (ownerUserId === null) return null;
  const known = names.get(`user:${ownerUserId}`);
  return { userId: ownerUserId, name: known?.label ?? null, active: known?.known ?? !names.complete };
}

/** The live role and setting are the platform's. A caller without them may not offer it. */
export function mayShareWithCompany(caller: Caller): boolean {
  if (caller.principals.includes(`group:org-admins:${caller.organisationId}`)) return true;
  return caller.context?.membersMayShareOrg === true;
}

interface Via {
  kind: LevelVia["kind"];
  through: string | null;
}

/** Why the caller has his level: his own thing first, then the shortest way. */
function levelVia({ loaded: { thing, parent }, level }: DialogFacts, caller: Caller): Via {
  const carried = new Set(caller.principals);
  const ways = thing.accessKeys.flatMap((key): Via[] => {
    const entry = decodeEntry(key);
    if (entry === null || !carried.has(entry.principal)) return [];
    const kind = parsePrincipal(entry.principal)?.kind;
    if (kind === undefined) return [];
    const own = entry.level === "own" ? levelThroughOwn(caller, kind) : entry.level;
    // Capped by a source, every way gives the same, and the owner is still the owner (24h.3).
    const gives = own !== null && thing.sources !== undefined && level === "see" ? "see" : own;
    if (gives !== level) return [];
    if (entry.level === "own") return [{ kind: kind === "user" ? "owner" : "manager", through: kind === "user" ? null : entry.principal }];
    return [{ kind: "entry", through: kind === "user" ? null : entry.principal }];
  });
  const direct = ways.find((way) => way.through === null) ?? ways[0];
  return direct ?? { kind: parent === null ? "entry" : "parent", through: null };
}
function viaView({ kind, through }: Via, names: AccessNames, parentTitle: string | null): LevelVia {
  const label = kind === "parent" ? parentTitle : through === null ? null : names.of(through);
  return label === null ? { kind } : { kind, label };
}

/* ------------------------------------------------------------------------------- entries */

interface Row {
  principal: string;
  level: StoredLevel;
  origin: AccessEntry["origin"];
  from: "own" | "parent";
  /** The owner of the parent has more than an entry can say. */
  owns?: true;
}

/** The effective list: the own entries, and those of the parent while the thing inherits. */
function rowsOf({ loaded: { thing, parent }, full }: DialogFacts): Row[] {
  const from = (list: readonly AccessEntry[], origin: Row["from"]): Row[] =>
    list
      .filter((entry) => entry.principal !== P.public)
      .map((entry) => ({ principal: entry.principal, level: entry.level, origin: entry.origin, from: origin }));
  const rows = from(full?.entries ?? [], "own");
  if (parent === null || !thing.inherits) return rows;
  const above = from(full?.parentEntries ?? [], "parent");
  // With an owner of its own the thing does not name the parent's, who gets in all the same.
  const theirs = principalOf(parent);
  const mine = principalOf(thing);
  if (theirs !== null && mine !== null && theirs !== mine) {
    above.unshift({ principal: theirs, level: "change", origin: "person", from: "parent", owns: true });
  }
  return [...rows, ...above.filter((row) => row.principal !== mine)];
}

/** For a person with an entry: a team or the company on the same list that gives him more. */
async function teamsAbove(
  sources: AccessViewSources,
  organisationId: string,
  rows: readonly Row[],
): Promise<Map<string, { level: Level; principal: string }>> {
  const best = new Map<string, { level: Level; principal: string }>();
  const people = rows.filter((row) => row.principal.startsWith("user:"));
  const raise = (principal: string, group: Row): void => {
    const has = best.get(principal);
    if (has === undefined || RANK[group.level] > RANK[has.level]) best.set(principal, { level: group.level, principal: group.principal });
  };
  const lowest = Math.min(...people.map((row) => RANK[row.level]));
  const above = rows.filter((row) => !row.principal.startsWith("user:") && RANK[row.level] > lowest);
  for (const group of above) {
    if (group.principal !== P.org(organisationId)) continue;
    for (const row of rows) if (/^(user|team):/.test(row.principal)) raise(row.principal, group);
  }
  const read = membersReader(sources, organisationId);
  const names = new Set(people.map((row) => row.principal));
  const teams = above.filter((row) => row.principal.startsWith("team:"));
  try {
    await each(teams, async (team) => {
      const members = await read(team.principal);
      if (members === null) return;
      logCutList(sources.log, team.principal, members, "The dialog may not show who can do more through it.");
      for (const userId of members.userIds) {
        if (names.has(`user:${userId}`)) raise(`user:${userId}`, team);
      }
    });
  } catch (error) {
    // The list itself is right without this line. Nothing on it says that it is complete.
    sources.log({
      level: "warn",
      code: "ACCESS_MEMBERS_UNKNOWN",
      message: "The members of a team are not known. The dialog does not show who can do more through it.",
      detail: { error: error instanceof Error ? error.name : "unknown" },
    });
  }
  return best;
}

function entryView(
  row: Row,
  facts: DialogFacts,
  names: AccessNames,
  notes: ReadonlyMap<string, { level: Level; principal: string }>,
  edits: boolean,
  label: string | null,
): AccessEntryView {
  const parsed = parsePrincipal(row.principal);
  const named = names.get(row.principal);
  const note = notes.get(row.principal);
  const through = note === undefined ? null : names.of(note.principal);
  return {
    principal: row.principal,
    kind: parsed?.kind ?? "user",
    label,
    level: row.level,
    effectiveNote:
      row.owns === true
        ? { level: "owner", through: facts.parentTitle ?? "" }
        : note !== undefined && through !== null && RANK[note.level] > RANK[row.level]
          ? { level: note.level, through }
          : null,
    inheritedFrom:
      row.from === "own" ? null : { type: facts.loaded.parent?.type ?? facts.ref.type, title: facts.parentTitle },
    noProductAccess: named?.hasProduct === false,
    archived: named?.archived === true,
    origin: row.origin,
    canEdit: row.from === "own" && edits,
  };
}

/* ------------------------------------------------------------------------- used, using */

/** Who works with this thing, asked of the products they belong to. */
async function usersOf(
  sources: AccessViewSources,
  facts: DialogFacts,
  caller: Caller,
  language: AccessLanguage,
): Promise<{
  usedIn: { count: number; people: number; morePeople?: true } | { unavailable: true } | null;
  items: Map<string, { label: string | null; ownerName: string | null }>;
}> {
  const { registry, products } = sources;
  const org = facts.ref.organisationId;
  const usedBy = usedByOf(facts.full?.entries ?? [], facts.full?.consents ?? []);
  const items = new Map<string, { label: string | null; ownerName: string | null }>();
  if (usedBy.length === 0) return { usedIn: products ? { count: 0, people: 0 } : null, items };

  const own = [...(facts.full?.using ?? [])];
  const names = await loadNames(sources, {
    organisationId: org,
    actorUserId: personOf(caller),
    language,
    reader: caller,
    principals: own.map(([, one]) => principalOf(one.owner)),
  });
  let count = 0;
  let people = 0;
  let more = false;
  let silent = false;
  const add = (name: string, label: string | null, ownerName: string | null): void => {
    items.set(name, { label, ownerName });
    count += 1;
  };
  // Two parts may hold the same persons, so they are never added: the largest one is surely reached.
  // A number of another product comes without ids. As soon as a second number joins it, from
  // anywhere, the largest is only a floor (24j.6, 24k.8).
  let ownPeople = 0;
  let foreign = 0;
  const reached = (some: PeopleCount): void => {
    people = Math.max(people, some.people);
    more ||= some.morePeople === true;
  };
  const members = membersReader(sources, org);
  try {
    // The ids behind this product's own things are known: everybody counts once.
    const mine = await countPeople(members, own.flatMap(([, one]) => one.reached));
    reached(mine);
    ownPeople = mine.people;
    for (const [name, one] of own) add(name, one.title, names.ownerOf(one.owner));
  } catch {
    silent = true;
  }
  const others = unique(usedBy.map((name) => productOf(name) ?? "")).filter((name) => name !== registry.productKey);
  await each(others, async (product) => {
    const asked = usedBy.filter((name) => productOf(name) === product);
    const answer = await (products?.thingsSummary(product, org, { userId: personOf(caller), usedBy: asked }) ?? Promise.reject(new Error())).catch(() => null);
    for (const item of answer?.items ?? []) {
      if (!asked.includes(item.usedBy)) continue;
      add(item.usedBy, item.label, item.ownerName);
      reached(item);
      if (item.people > 0) foreign += 1;
    }
    // An answer with a hole is no number either.
    if (asked.some((name) => !items.has(name))) silent = true;
  });
  more ||= foreign > 1 || (foreign > 0 && ownPeople > 0);
  return { usedIn: silent ? { unavailable: true } : { count, people, ...(more ? { morePeople: true as const } : {}) }, items };
}

/** What this thing works with. */
async function usedView(
  sources: AccessViewSources,
  facts: DialogFacts,
  caller: Caller,
  ask: boolean,
): Promise<{ owners: ItemOwner[]; view(names: AccessNames): UsedThingView[] | { unavailable: true } | null }> {
  const { registry, products } = sources;
  const used = facts.full?.used ?? null;
  if (used === null) return { owners: [], view: () => null };
  const ownUsed = facts.full?.ownUsed ?? new Map<string, { title: string | null; owner: ItemOwner }>();
  const foreign = new Map<string, { label: string | null; ownerName: string | null }>();
  const others = unique(used.map((item) => item.product)).filter((product) => product !== registry.productKey);
  let silent = !ask && others.length > 0;
  if (!silent) {
    await each(others, async (product) => {
      const asked = used.filter((item) => item.product === product);
      const usedBy = asked.map((item) => P.thing(product, item.type, item.id));
      const body = { userId: personOf(caller), usedBy: unique(usedBy) };
      const answer = await (products?.thingsSummary(product, facts.ref.organisationId, body) ?? Promise.reject(new Error())).catch(() => null);
      for (const item of answer?.items ?? []) foreign.set(item.usedBy, { label: item.label, ownerName: item.ownerName });
      if (usedBy.some((name) => !foreign.has(name))) silent = true;
    });
  }
  return {
    owners: [...ownUsed.values()].map((one) => one.owner),
    view: (names) =>
      silent
        ? { unavailable: true }
        : used.map((item): UsedThingView => {
            const own = item.product === registry.productKey ? ownUsed.get(refKey(item)) : undefined;
            const other = foreign.get(item.product === registry.productKey ? "" : P.thing(item.product, item.type, item.id));
            const ownerUserId = own?.owner.ownerUserId ?? item.ownerUserId ?? null;
            return {
              ref: { product: item.product, type: item.type, id: item.id },
              label: own?.title ?? other?.label ?? null,
              ownerName: own === undefined ? (other?.ownerName ?? null) : names.ownerOf(own.owner),
              mine: ownerUserId !== null && ownerUserId === caller.personUserId,
              // Only what sits in a fixed place is a thing this one uses. A free place holds nothing.
              slot: "fixed",
            };
          }),
  };
}

/** Whose yes the waiting entries still need. A neighbour that is silent leaves the names out. */
async function waitingFor(
  sources: AccessViewSources,
  facts: DialogFacts,
  caller: Caller,
): Promise<{ items: ConsentsCheckAnswer["items"]; owners: Array<ItemOwner> }> {
  const full = facts.full;
  if (full === null || full.waiting.length === 0) return { items: [], owners: [] };
  const items = [...full.missing.items];
  const owners = [...full.missing.owners];
  const used = (full.used ?? []).filter((item) => item.product !== sources.registry.productKey);
  const circle = full.waiting.map((entry) => entry.principal);
  await each(unique(used.map((item) => item.product)), async (product) => {
    const slots = used.filter((item) => item.product === product);
    const body = questionFor(sources.registry, facts.ref, personOf(caller), circle, slots);
    const answer = await (sources.products?.checkConsents(product, facts.ref.organisationId, body) ?? Promise.reject(new Error())).catch(() => null);
    if (answer?.ok !== true) return;
    for (const item of answer.answer.items) {
      items.push(item);
      owners.push({ ownerUserId: null, managedBy: null });
    }
  });
  return { items, owners };
}

/** What these limits allow, by name (24z.22 q). `undefined` = the product does not say, or not in a form anybody can read. */
function limitsOf(sources: Pick<AccessViewSources, "registry" | "log">, type: string, scope: Record<string, unknown>): { names: string[] | null } | undefined {
  const { consentScope } = typeOf(sources.registry, type);
  if (consentScope === undefined) return undefined;
  let error = "TypeError";
  try {
    const names: unknown = consentScope.names(scope);
    if (names === null || (Array.isArray(names) && names.every((name) => typeof name === "string"))) return { names };
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.name : "unknown";
  }
  // The dialog still opens: the owner has to be able to say no.
  sources.log({ level: "error", code: "CONSENT_LIMITS_NOT_NAMED", message: "The product did not name the limits of a consent.", detail: { type, error } });
  return undefined;
}

/** `beside`: the consents of the same thing, for the one that lives in the same place. */
async function consentView(
  sources: Pick<AccessViewSources, "registry" | "log">,
  consent: AccessConsent,
  beside: readonly AccessConsent[],
  caller: Caller,
  names: AccessNames,
  using: ReadonlyMap<string, { label: string | null; ownerName: string | null }>,
): Promise<ConsentView> {
  const label = (principal: string): string | null => (isHidden(caller, principal) ? null : names.of(principal));
  const known = using.get(consent.usedBy);
  const { usedBy, slotOrKind } = consent;
  const live = beside.find((one) => one.givenAt !== null && one.usedBy === usedBy && one.slotOrKind === slotOrKind) ?? null;
  const question = consent.givenAt === null ? questionOf(sources.registry, consent, live) : null;
  const limits = question === null ? undefined : limitsOf(sources, consent.ref.type, question.scope);
  const circle = question?.circle ?? consent.circle;
  return {
    id: consent.id,
    usedBy: { label: known?.label ?? null, ownerName: known?.ownerName ?? null },
    circle: circle.map(label),
    givenAt: consent.givenAt?.toISOString() ?? null,
    // `loadConsents` never hands out the row that says nobody had to be asked.
    origin: consent.origin as ConsentView["origin"],
    open: consent.givenAt === null,
    askedBy: names.person(consent.requestedBy),
    teams: circle
      .filter((principal) => principal.startsWith("team:"))
      .map(label)
      .filter((name): name is string => name !== null),
    ...(circle.includes(P.public) ? { guests: true as const } : {}),
    ...(question === null
      ? {}
      : {
          about: question.about,
          requestedLevel: question.level,
          ...(limits === undefined ? {} : { limits }),
          fingerprint: await questionFingerprint(consent, question),
        }),
  };
}

/* ------------------------------------------------------------------------ no access (13.5) */

/** The own request for this thing: an open one first, else the latest. */
export async function myRequestFor(
  sources: Pick<AccessViewSources, "platform" | "registry">,
  ref: ThingRef,
  userToken: string | null,
): Promise<MyRequest | null> {
  if (userToken === null) return null;
  const mine = (await sources.platform.myRequests(ref.organisationId, userToken))
    // Two products may have a type of the same name.
    .filter(({ productKey }) => productKey === undefined || productKey === sources.registry.productKey)
    .filter((request) => request.type === ref.type && request.objectId === ref.id)
    .sort((a, b) => Number(b.status === "open") - Number(a.status === "open") || (a.createdAt < b.createdAt ? 1 : -1));
  const found = mine[0];
  if (found === undefined) return null;
  const { id, level, status, createdAt, expiresAt, againFrom, remindedAt, productKey } = found;
  return {
    id, level, status, createdAt, expiresAt, againFrom,
    ...(remindedAt === undefined ? {} : { remindedAt }),
    ...(productKey === undefined ? {} : { productKey }),
  };
}

/** A thing somebody proved to have come across: it exists, it is live, and he has no level on it. */
export interface LockedFacts {
  ref: ThingRef;
  owner: ItemOwner;
  /** Persons with an own `change` (13.6), unless only the owner changes the list. At a place they come after its managers. */
  changers: string[];
}

export async function loadLockedFacts(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef): Promise<LockedFacts | null> {
  if (!knows(registry, ref.type)) return null;
  const loaded = await loadThing(tx, registry, ref);
  if (loaded === null) return null;
  const { thing, parent } = loaded;
  // The trash and a lock are nobody's business, whatever was proven.
  const gone = (one: AccessThing | null): boolean => one !== null && (one.deletedAt !== null || one.lockedAt !== null);
  if (gone(thing) || gone(parent)) return null;
  // At rest it is there for its owner and the managers of its place alone (24m.6). Everybody else
  // reads the answer for a thing that does not exist, and nobody can ask for access.
  if (atRest(thing, parent)) return null;
  const owner = ownerBehind(loaded);
  const none = owner.ownerUserId === null && owner.managedBy === null;
  // The clearing list of a migration, or an owner that is no person: there is nobody to ask.
  if (none || (owner.ownerUserId !== null && !isUuid(owner.ownerUserId))) return null;
  const from = thing.ownerUserId === null && thing.managedBy === null && parent !== null ? [thing, parent] : [thing];
  const changers: string[] = [];
  const byChange = mayChangeList(typeOf(registry, ref.type), "change");
  for (const one of byChange ? from : []) {
    for (const { principal, level } of await loadEntries(tx, one)) {
      const id = parsePrincipal(principal)?.kind === "user" ? principal.slice("user:".length) : null;
      if (id !== null && level === "change") changers.push(id);
    }
  }
  return { ref, owner, changers: unique(changers) };
}

/** 16.6: at most this many persons are asked. */
const DECIDERS_MAX = 50;

/** Who is asked: the owner, or the managers of the place, and persons with an own `change`. */
export async function decidersOf(sources: AccessViewSources, facts: LockedFacts, without: string): Promise<string[]> {
  const { owner, ref } = facts;
  let first: readonly string[] = owner.ownerUserId === null ? [] : [owner.ownerUserId];
  if (owner.ownerUserId === null && owner.managedBy !== null) {
    first = (await membersReader(sources, ref.organisationId)(owner.managedBy))?.userIds ?? [];
  }
  return unique([...first, ...facts.changers]).filter((userId) => userId !== without).slice(0, DECIDERS_MAX);
}

/** The details of `403 ACCESS_REQUIRED`. Built from ids and names, never from the title. */
export async function lockedDetails(
  sources: AccessViewSources,
  facts: LockedFacts,
  reader: DialogReader,
): Promise<LockedDetails> {
  const person = personOf(reader.caller);
  const deciders = await decidersOf(sources, facts, person);
  const names = await loadNames(sources, {
    organisationId: facts.ref.organisationId,
    actorUserId: person,
    language: reader.language,
    reader: reader.caller,
    // A few more than are shown: somebody who left has no name.
    principals: [principalOf(facts.owner), ...deciders.slice(0, 10).map((userId) => `user:${userId}`)],
  });
  return {
    kind: kindOf(sources.registry, facts.ref.type),
    ownerName: names.ownerOf(facts.owner),
    deciders: deciders.map((userId) => names.person(userId)).filter((name): name is string => name !== null).slice(0, 3),
    myRequest: await myRequestFor(sources, facts.ref, reader.userToken),
    levelsOffered: levelsOffered(sources.registry, facts.ref.type),
  };
}

/* ------------------------------------------------------------------------- changing a list */

interface PlanFacts {
  input: Omit<PlanAccessChangeInput, "patch" | "checked" | "used" | "warnings">;
  title: string | null;
  /** The thing itself first, then what it contains (12.2). */
  using: UsingThing[];
  warnings: PreviewWarning[];
}

export interface PreparedChange {
  ok: true;
  plan: AccessPlan;
  patch: AccessPatch;
  checked: ReadonlyMap<string, CheckedPrincipal>;
  /** Answers of OTHER products. The write asks its own things itself. */
  foreign: UsedByAnswer[];
  warnings: PreviewWarning[];
  /** The owners of this product's own used things, for the names. */
  owners: Map<string, ItemOwner>;
  facts: PlanFacts;
}

async function loadPlanFacts(
  tx: SqlExecutor,
  sources: AccessViewSources,
  caller: Caller,
  ref: ThingRef,
): Promise<PlanFacts | null> {
  const { registry } = sources;
  if (!knows(registry, ref.type)) return null;
  const loaded = await loadThing(tx, registry, ref, { title: seenBy(ref.organisationId, caller) });
  if (loaded === null) return null;
  const { thing, parent } = loaded;
  const onlyEntries = { slotOrKind: ENTRY_CONSENT };
  return {
    title: loaded.title,
    using: await usingThings(tx, registry, ref),
    warnings: [],
    input: {
      registry,
      thing,
      entries: await loadEntries(tx, thing),
      parent: parent === null ? null : { thing: parent, entries: await loadEntries(tx, parent) },
      caller,
      now: sources.now?.() ?? new Date(),
      consents: await loadConsents(tx, ref, onlyEntries),
      parentConsents: parent === null ? [] : await loadConsents(tx, parent, onlyEntries),
      waiting: await loadWaiting(tx, ref),
    },
  };
}

type Planned = { ok: true; plan: AccessPlan } | Refused;

/** The plan with every warning confirmed: for the preview, and to learn what a change would open. */
function planConfirmed(input: PlanAccessChangeInput): Planned {
  const first = planAccessChange(input);
  if (first.ok || first.code !== "CONFIRM_REQUIRED") return first as Planned;
  const { warnings } = first.details as { warnings: PreviewWarning[] };
  const confirm = [...(input.patch.confirm ?? []), ...warnings.map(warningName)];
  return planAccessChange({ ...input, patch: { ...input.patch, confirm } }) as Planned;
}

/** Everything a patch needs from others, asked before the transaction, and all checks of 10.3. */
export async function prepareChange(
  sources: AccessViewSources,
  input: { caller: Caller; ref: ThingRef; patch: AccessPatch; /** The answer to a request never lowers (13.6). */ raiseOnly?: true },
): Promise<PreparedChange | Refused> {
  const { caller, ref } = input;
  const nobody: ReadonlyMap<string, CheckedPrincipal> = new Map();
  const looked = await sources.transaction(async (tx) => {
    const facts = await loadPlanFacts(tx, sources, caller, ref);
    if (facts === null) return null;
    const patch = input.raiseOnly === true ? raising(input.patch, facts.input.entries) : input.patch;
    const first = planConfirmed({ ...facts.input, patch, checked: nobody });
    const opens = !first.ok && first.code === "PRINCIPAL_CHECK_UNAVAILABLE";
    // Only for somebody who may share, and only when there is something to warn about.
    // At rest nobody gets in now, but the list that is saved will let them in later (24m.6).
    const later = first.ok && first.plan.newInCircle.length > 0 && atRest(facts.input.thing, facts.input.parent?.thing);
    if ((opens || later || (first.ok && first.plan.widened)) && sources.warnings !== undefined) {
      facts.warnings = [...(await sources.warnings(tx, { ref, patch, caller }))];
    }
    return { facts, patch, first };
  });
  if (looked === null) return refuse(404, "NOT_FOUND");
  const { facts, patch, first } = looked;
  if (!first.ok && first.code !== "PRINCIPAL_CHECK_UNAVAILABLE") return first;

  const checked = first.ok ? nobody : await askPrincipals(sources, caller, principalsToAsk(facts.input, patch));
  const base = { ...facts.input, patch, checked, warnings: facts.warnings };
  const second = planConfirmed(base);
  if (!second.ok) return second;

  const asked = await askUsed(sources, caller, ref, facts.using, second.plan.newInCircle, patch.slotChoices);
  if (asked === null) return refuse(503, "CONSENT_CHECK_UNAVAILABLE");
  const used = [...asked.own, ...asked.foreign];
  // The owner of a used thing will be asked: said once per thing, and nothing to confirm (13.8).
  const told = new Set(facts.warnings.map((warning) => (warning.ref === undefined ? warning.kind : warningName(warning))));
  const warnings = [...facts.warnings];
  for (const item of used) {
    if (item.status === "covered" || item.actorIsOwner) continue;
    const warning: PreviewWarning = { kind: "foreign_thing", ref: item.ref, label: null, ownerName: item.ownerName, needsConfirm: false };
    if (told.has(warningName(warning))) continue;
    told.add(warningName(warning));
    warnings.push(warning);
  }
  // Nothing it works with and nothing to warn of beyond that: the plan is the one from above.
  const whole = used.length === 0 ? second : planConfirmed({ ...base, used, warnings });
  if (!whole.ok) return whole;
  return { ok: true, plan: whole.plan, patch, checked, foreign: asked.foreign, warnings, owners: asked.owners, facts };
}

const higherThan = (entries: readonly EntryInput[], { principal, level }: EntryInput): boolean => {
  const has = entries.find((entry) => entry.principal === principal);
  return has === undefined || RANK[level] > RANK[has.level];
};
function raising(patch: AccessPatch, entries: readonly EntryInput[]): AccessPatch {
  return { ...patch, set: (patch.set ?? []).filter((entry) => higherThan(entries, entry)) };
}

/** Every new or higher entry, the new owner, and the company when the parent brings it in. */
function principalsToAsk(input: PlanFacts["input"], patch: AccessPatch): string[] {
  const { thing, entries } = input;
  // Its container is loaded with it, and the platform knows no things.
  const container = containerOf(input.registry, thing, input.parent?.thing ?? null)?.principal;
  const wanted = (patch.set ?? [])
    .filter((entry) => entry.principal !== container && higherThan(entries, entry))
    .map((entry) => entry.principal);
  if (patch.transferTo !== undefined) wanted.push(patch.transferTo);
  const { thing: free, parent } = releasedPair(input);
  const now = { inherits: thing.inherits, parent };
  const company = P.org(thing.organisationId);
  if (gainedThroughParent(free, now, { inherits: patch.inherits ?? thing.inherits, parent }).includes(company)) {
    wanted.push(company);
  }
  return wanted;
}

/** 16.3. Nobody who could not be asked is in the answer. */
async function askPrincipals(
  sources: AccessViewSources,
  caller: Caller,
  wanted: readonly string[],
): Promise<ReadonlyMap<string, CheckedPrincipal>> {
  const groups = unique(wanted).filter((principal) => parsePrincipal(principal)?.kind === "lab_group");
  const others = unique(wanted).filter((principal) => !groups.includes(principal));
  const checked = new Map<string, CheckedPrincipal>();
  for (const group of groups) checked.set(group, { ok: false, code: "KIND_NOT_CHECKABLE" });
  const ask = async (work: Promise<ReadonlyMap<string, CheckedPrincipal>>, names: readonly string[]): Promise<void> => {
    try {
      const answers = await work;
      for (const name of names) {
        const answer = answers.get(name);
        if (answer !== undefined) checked.set(name, answer);
      }
    } catch (error) {
      if (!(error instanceof AccessUnavailableError)) throw error;
      for (const name of names) checked.delete(name);
    }
  };
  if (groups.length > 0 && sources.checkLabGroups !== undefined) await ask(sources.checkLabGroups(caller, groups), groups);
  if (others.length > 0) {
    const question = { organisationId: caller.organisationId, actorUserId: personOf(caller), principals: others };
    await ask(sources.platform.checkPrincipals(question), others);
  }
  return checked;
}

/** What the used things still miss for whom the change lets in. `null` = somebody did not answer. */
async function askUsed(
  sources: AccessViewSources,
  caller: Caller,
  ref: ThingRef,
  using: readonly UsingThing[],
  circle: readonly string[],
  slotChoices: AccessPatch["slotChoices"] = {},
): Promise<{ own: UsedByAnswer[]; foreign: UsedByAnswer[]; owners: Map<string, ItemOwner> } | null> {
  const all = { own: [] as UsedByAnswer[], foreign: [] as UsedByAnswer[], owners: new Map<string, ItemOwner>() };
  if (circle.length === 0) return all;
  for (const { by, used } of using) {
    // Who starts brings his own: such a slot of the changed thing is empty.
    const slots = by === undefined ? used.filter((item) => slotChoices[item.slot] !== "starter") : used;
    if (slots.length === 0) continue;
    const asked = await askUsedOf(sources, caller, { ...ref, ...by }, slots, circle, all.owners);
    if (asked === null) return null;
    const named = (answer: UsedThingAnswer): UsedByAnswer => (by === undefined ? answer : { ...answer, by });
    all.own.push(...asked.own.map(named));
    all.foreign.push(...asked.foreign.map(named));
  }
  return all;
}

/** The same for one using thing. */
async function askUsedOf(
  sources: AccessViewSources,
  caller: Caller,
  ref: ThingRef,
  slots: readonly UsedThing[],
  circle: readonly string[],
  owners: Map<string, ItemOwner>,
): Promise<{ own: UsedThingAnswer[]; foreign: UsedThingAnswer[] } | null> {
  const { registry } = sources;
  const question = (items: readonly UsedThing[]): ConsentsCheckBody => questionFor(registry, ref, personOf(caller), circle, items);

  const mine = slots.filter((item) => item.product === registry.productKey && knows(registry, item.type));
  const own: UsedThingAnswer[] = [];
  if (mine.length > 0) {
    await sources.transaction(async (tx) => {
      // One by one: a used thing that is gone holds nobody back, and must not hide the others.
      for (const item of mine) {
        const input = { organisationId: ref.organisationId, callingProduct: registry.productKey, actor: caller, body: question([item]) };
        const answer = await checkConsents(tx, registry, input);
        if (!answer.ok) continue;
        answer.answer.items.forEach((one, at) => {
          const itself = one.ref.type === item.type && one.ref.id === item.id && one.slot === item.slot;
          // A source that keeps somebody out belongs to the answer about this thing (24j.4).
          if (!itself && !answer.sourceOf[at]?.has(consentPlace(item))) return;
          if (own.some((known) => refKey(known.ref) === refKey(one.ref) && known.slot === one.slot)) return;
          own.push(one);
          owners.set(refKey(one.ref), answer.owners[at] as ItemOwner);
        });
      }
    });
  }
  const foreign: UsedThingAnswer[] = [];
  for (const product of unique(slots.map((item) => item.product)).filter((name) => name !== registry.productKey)) {
    const items = slots.filter((item) => item.product === product);
    let answer: Awaited<ReturnType<AccessProductClient["checkConsents"]>> | undefined;
    try {
      answer = await sources.products?.checkConsents(product, ref.organisationId, question(items));
    } catch (error) {
      if (!(error instanceof AccessUnavailableError)) throw error;
    }
    if (answer?.ok !== true) return null;
    const found = answer.answer.items.filter((one) => one.ref.product === product);
    if (!items.every((item) => found.some((one) => isAnswerFor(one, item, undefined)))) return null;
    foreign.push(...found);
  }
  return { own, foreign };
}

/**
 * Everything 10.3 asks for, with the REAL `confirm`: what the preview says about a warning is not
 * the person's yes. Writes nothing and holds nothing, so a refusal costs nobody anything.
 */
export async function confirmedChange(
  sources: AccessViewSources,
  input: { caller: Caller; ref: ThingRef; patch: AccessPatch; raiseOnly?: true },
): Promise<PreparedChange | Refused> {
  const ready = await prepareChange(sources, input);
  if (!ready.ok) return ready;
  const { patch, checked, foreign, facts } = ready;
  const final = planAccessChange({ ...facts.input, patch, checked, used: foreign, warnings: facts.warnings });
  return final.ok ? ready : { ...final, details: final.details as Record<string, unknown> | undefined };
}

/**
 * A patch from the first check to the commit (13.2, 12.2). The owners of used things in other
 * products are asked, or his own consent is given, BEFORE the list is written: if that fails,
 * nothing was opened and nobody waits for an answer that was never asked for. They hear for whom
 * their thing is needed also when nobody has to be asked (24k.5), and after the save when somebody
 * went; then a silent neighbour is only logged.
 */
export async function applyChange(
  sources: AccessViewSources,
  input: { caller: Caller; ref: ThingRef; patch: AccessPatch; requestId?: string },
  prepared?: PreparedChange,
): Promise<WriteAccessResult> {
  const { caller, ref, requestId } = input;
  const ready =
    prepared ?? (await confirmedChange(sources, { caller, ref, patch: input.patch, ...(requestId === undefined ? {} : { raiseOnly: true }) }));
  if (!ready.ok) return ready;
  const { plan, facts, foreign } = ready;
  const { thing, parent } = facts.input;
  const gone = new Set(plan.remove);
  const above = (plan.inherits ?? thing.inherits) && parent !== null ? [...listedPrincipals(releasedPair(facts.input).parent ?? parent.thing, null).keys()] : [];
  const circleWith = (waiting: readonly EntryInput[]): string[] => unique([
    ...circleOf({
      ...(plan.owner ?? { ownerUserId: thing.ownerUserId, managedBy: thing.managedBy }),
      entries: [...facts.input.entries.filter((entry) => !gone.has(entry.principal)), ...plan.upsert, ...waiting],
    }),
    ...above,
  ]);
  const told = await askOwners(sources, caller, ref, facts, foreign, () => ({
    circle: circleWith(plan.pendingEntries),
    // Who waits joins when he comes in.
    now: circleWith([]),
    ...(input.patch.slotChoices === undefined ? {} : { slotChoices: input.patch.slotChoices }),
  }));
  if (!told.ok) return told;
  const result = await sources.transaction((tx) =>
    writeAccess(tx, sources.registry, {
      ref,
      caller,
      ...(sources.now === undefined ? {} : { now: sources.now() }),
      op: "patch",
      patch: input.patch,
      checked: ready.checked,
      used: foreign,
      warnings: facts.warnings,
      ...(requestId === undefined ? {} : { requestId }),
    }),
  );
  if (result.ok ? result.changed && plan.newInCircle.length === 0 : told.sent) {
    const stood = releasedPair(facts.input);
    const before = result.ok ? () => listedPrincipals(stood.thing, stood.parent).keys() : null;
    await resendCircle(sources, { ref, userId: caller.personUserId, before });
  }
  return result;
}

/** A move from the first check to the commit (13.2). The new parent opens the thing like a patch. */
export async function applyMove(
  sources: AccessViewSources,
  input: { caller: Caller; ref: ThingRef; toParentId: string | null; expectedVersion: number; confirm?: readonly string[] },
): Promise<WriteAccessResult> {
  const { registry } = sources;
  const { caller, ref, toParentId, expectedVersion, confirm } = input;
  const move = { op: "move" as const, toParentId, expectedVersion };
  const write = (more: Partial<Extract<Parameters<typeof writeAccess>[2], { op: "move" }>> = {}): Promise<WriteAccessResult> =>
    sources.transaction((tx) =>
      writeAccess(tx, registry, { ref, caller, ...(sources.now === undefined ? {} : { now: sources.now() }), ...more, ...move }),
    );
  /** Nobody comes in, and with the old parent somebody may have gone. */
  const plain = async (): Promise<WriteAccessResult> => {
    const result = await write();
    if (result.ok && result.changed) await resendCircle(sources, { ref, userId: caller.personUserId, before: null });
    return result;
  };
  const above = knows(registry, ref.type) ? typeOf(registry, ref.type).parent : undefined;
  if (toParentId === null || above === undefined || !caller.humanPresent) return plain();

  const looked = await sources.transaction(async (tx) => {
    const facts = await loadPlanFacts(tx, sources, caller, ref);
    const target = (await loadThing(tx, registry, { ...ref, type: above.type, id: toParentId }))?.thing ?? null;
    if (facts === null || target === null) return null;
    const { thing } = facts.input;
    const parent = facts.input.parent?.thing ?? null;
    // Who may not do this is told so by the write, and nobody is asked for him before.
    const there = levelOf(target, ref.organisationId, caller, null);
    const may = levelOf(thing, ref.organisationId, caller, parent) === "owner" && (there === "change" || there === "owner");
    if (!may || thing.accessVersion !== expectedVersion || thing.parentId === toParentId) return null;
    const { inherits } = thing;
    const free = releasedPair(facts.input);
    const freeTarget = await loadReleased(tx, target);
    const gained = gainedThroughParent(free.thing, { inherits, parent: free.parent }, { inherits, parent: freeTarget });
    if (gained.length > 0 && sources.warnings !== undefined) {
      facts.warnings = [...(await sources.warnings(tx, { ref, patch: { expectedVersion }, caller, toParentId }))];
    }
    return { facts, gained, target: freeTarget };
  });
  if (looked === null || looked.gained.length === 0) return plain();
  const { facts, gained, target } = looked;
  const company = P.org(ref.organisationId);
  const checked = gained.includes(company) ? await askPrincipals(sources, caller, [company]) : new Map<string, CheckedPrincipal>();
  const asked = await askUsed(sources, caller, ref, facts.using, gained);
  if (asked === null) return refuse(503, "CONSENT_CHECK_UNAVAILABLE");
  const more = { checked, used: asked.foreign, warnings: facts.warnings, ...(confirm === undefined ? {} : { confirm }) };
  // Whatever holds the move back is found by the write itself. Only what it would let through may
  // reach another product before.
  const refusal = moveRefusal(checked, gained, company, asked, more);
  let sent = false;
  if (!refusal) {
    // What it lay in goes off its list with the move.
    const left = containerOf(registry, facts.input.thing, facts.input.parent?.thing ?? null)?.principal;
    const entries = facts.input.entries.filter((entry) => entry.principal !== left);
    const circle = unique([...circleOf({ ...facts.input.thing, entries }), ...listedPrincipals(target, null).keys()]);
    const told = await askOwners(sources, caller, ref, facts, asked.foreign, () => ({ circle, now: circle }));
    if (!told.ok) return told;
    sent = told.sent;
  }
  const result = await write(more);
  if (!result.ok && sent) await resendCircle(sources, { ref, userId: caller.personUserId, before: null });
  return result;
}

function moveRefusal(
  checked: ReadonlyMap<string, CheckedPrincipal>,
  gained: readonly string[],
  company: string,
  asked: { own: UsedByAnswer[]; foreign: UsedByAnswer[] },
  more: { warnings: readonly PreviewWarning[]; confirm?: readonly string[] },
): boolean {
  const names = new Set(gained);
  return (
    (names.has(company) && checkRefusal(checked, company) !== null) ||
    unconfirmed(more.warnings, { confirm: [...(more.confirm ?? [])] }).length > 0 ||
    [...asked.own, ...asked.foreign].some((item) => holdsBack(item, names))
  );
}

/**
 * Registers at the other products: his own things are given, others' owners are asked. Where nobody
 * is missing, what can run without a starter still needs the circle to be known there (24k.5).
 * `sent` = the circle went out like that, before the change is written.
 */
async function askOwners(
  sources: AccessViewSources,
  caller: Caller,
  ref: ThingRef,
  facts: PlanFacts,
  foreign: readonly UsedByAnswer[],
  /** Worked out only when there is somebody to ask: a list may hold 5,000 entries. */
  whom: () => { circle: readonly string[]; now: readonly string[]; slotChoices?: AccessPatch["slotChoices"] },
): Promise<Refused | { ok: true; sent: boolean }> {
  const { products } = sources;
  if (foreign.length === 0 || !products) return { ok: true, sent: false };
  const { circle, now: joined, slotChoices = {} } = whom();
  const open = foreign.filter((item) => item.status !== "covered");
  // The questions to the neighbours took a while. A list that somebody saved meanwhile refuses this
  // change anyway, and then no other product should have heard of it.
  const now = await sources.transaction((tx) => loadThing(tx, sources.registry, ref));
  if (now?.thing.accessVersion !== facts.input.thing.accessVersion) return refuse(409, "VERSION_CONFLICT");
  const silent = refuse(503, "CONSENT_CHECK_UNAVAILABLE");
  // First what asks nobody: when that fails, nobody was asked for nothing.
  let sent: boolean;
  try {
    const question = { registry: sources.registry, products, log: sources.log, ref, title: facts.title, userId: personOf(caller), using: facts.using, circle: joined };
    sent = await sendCircle(question, (item, by) => {
      if (by === undefined && slotChoices[item.slot] === "starter") return false;
      return !open.some((one) => one.ref.product === item.product && one.slot === item.slot && one.by?.type === by?.type && one.by?.id === by?.id);
    });
  } catch (error) {
    if (!(error instanceof AccessUnavailableError)) throw error;
    return silent;
  }
  for (const { by, own, used } of facts.using) {
    const its = open.filter((item) => item.by?.type === by?.type && item.by?.id === by?.id);
    const using = { ...ref, ...by };
    for (const product of unique(its.map((item) => item.ref.product))) {
      const waiting = its.filter((item) => item.ref.product === product);
      // The other product names a source that holds somebody back beside the used thing (24j.4). It
      // knows itself what the thing is made from: it is told about the slot, and asks the right owner.
      const slots = new Set(waiting.map((item) => item.slot));
      const known = used.filter((one) => one.product === product);
      const items = [
        ...known.filter((one) => slots.has(one.slot)).map(({ type, id, slot, scope }) => ({ type, id, slot, scope })),
        ...waiting
          .filter((item) => !known.some((one) => one.slot === item.slot))
          .map(({ ref: { type, id }, slot }) => ({ type, id, slot, scope: undefined })),
      ];
      try {
        const answer = await products.registerConsents(product, ref.organisationId, personOf(caller), {
          usedBy: usingPrincipal(sources.registry, using.type, using.id),
          usedByLabel: (by === undefined ? facts.title : null) ?? typeOf(sources.registry, using.type).labels.en,
          circle: unique([...circle, ...own]),
          items: items.map(({ scope, ...item }) => ({ ...item, ...(scope === undefined ? {} : { scope }) })),
        });
        if (!answer.ok) return silent;
      } catch (error) {
        if (!(error instanceof AccessUnavailableError)) throw error;
        return silent;
      }
    }
  }
  return { ok: true, sent };
}

/** Names for warnings and waiting entries. A thing the caller may not see has no title here. */
export async function previewBody(
  sources: AccessViewSources,
  ref: ThingRef,
  parts: { warnings: readonly PreviewWarning[]; pending: AccessPlan["pending"] },
  reader: Pick<DialogReader, "caller" | "language">,
): Promise<PreviewAnswer> {
  const { registry } = sources;
  const refs = [...parts.warnings.map((warning) => warning.ref), ...parts.pending.flatMap((one) => one.waitingFor.map((item) => item.ref))];
  const own = new Map<string, { title: string | null; owner: ItemOwner }>();
  await sources.transaction(async (tx) => {
    for (const one of refs) {
      if (one === undefined || one.product !== registry.productKey || !knows(registry, one.type) || own.has(refKey(one))) continue;
      const loaded = await loadThing(tx, registry, { type: one.type, id: one.id, organisationId: ref.organisationId }, { title: seenBy(ref.organisationId, reader.caller) });
      if (loaded === null) continue;
      const visible = levelOf(loaded.thing, ref.organisationId, reader.caller, loaded.parent) !== null;
      own.set(refKey(one), { title: visible ? loaded.title : null, owner: ownerBehind(loaded) });
    }
  });
  const names = await loadNames(sources, {
    organisationId: ref.organisationId,
    actorUserId: personOf(reader.caller),
    language: reader.language,
    reader: reader.caller,
    principals: [...[...own.values()].map((one) => principalOf(one.owner)), ...parts.pending.map((one) => one.principal)],
  });
  const about = (one: Ref | undefined) => (one?.product === registry.productKey ? own.get(refKey(one)) : undefined);
  return {
    warnings: parts.warnings.map((warning) => {
      const mine = about(warning.ref);
      if (warning.ref === undefined) return warning;
      return {
        ...warning,
        // The hook of the product names a thing of its own only as far as the caller sees it.
        label: warning.ref.product === registry.productKey ? (mine?.title ?? null) : (warning.label ?? null),
        ownerName: warning.ownerName ?? ownerNameAt(mine?.owner, names),
      };
    }),
    pending: parts.pending.map((one) => ({
      principal: one.principal,
      label: isHidden(reader.caller, one.principal) ? null : names.of(one.principal),
      level: one.level,
      waitingFor: one.waitingFor.map((item) => ({ ref: item.ref, ownerName: item.ownerName ?? ownerNameAt(about(item.ref)?.owner, names) })),
    })),
  };
}

/* ------------------------------------------------------------------------- labels and trash */

/** Whose things these are (15.1). What the caller does not see is left out, without a word. */
export async function ownerLabels(
  sources: AccessViewSources,
  refs: ReadonlyArray<{ type: string; id: string }>,
  reader: Pick<DialogReader, "caller" | "language">,
): Promise<OwnerLabelsAnswer> {
  const { registry } = sources;
  const { caller } = reader;
  const org = caller.organisationId;
  const seen = await sources.transaction(async (tx) => {
    const found: Array<{ key: string; owner: ItemOwner }> = [];
    for (const type of unique(refs.map((ref) => ref.type)).filter((name) => knows(registry, name))) {
      const things = await loadThings(tx, registry, type, org, refs.filter((ref) => ref.type === type).map((ref) => ref.id));
      for (const [id, loaded] of things) {
        if (levelOf(loaded.thing, org, caller, loaded.parent) === null) continue;
        found.push({ key: refKey({ type, id }), owner: ownerBehind(loaded) });
      }
    }
    return found;
  });
  const names = await loadNames(sources, {
    organisationId: org,
    actorUserId: personOf(caller),
    language: reader.language,
    reader: caller,
    principals: seen.map(({ owner }) => principalOf(owner)),
  });
  const owners: OwnerLabelsAnswer["owners"] = {};
  for (const { key, owner } of seen) {
    const name = names.ownerOf(owner);
    if (name === null) continue;
    const mine = owner.ownerUserId !== null && owner.ownerUserId === caller.personUserId;
    owners[key] = { name, mine, ...(owner.managedBy === null ? {} : { place: name }) };
  }
  return { owners };
}

export const TRASH_PAGE = 50;

/** Where the next page goes on: behind this row. */
export interface TrashCursor {
  /** Milliseconds, as the database computes them. */
  at: number;
  type: string;
  id: string;
}

/** The trash of a person: what is his, and what he put there and may still change (9.7, 14). */
export async function trashPage(
  sources: AccessViewSources,
  question: { type: string | null; after: TrashCursor | null },
  reader: Pick<DialogReader, "caller" | "language">,
): Promise<{ page: Omit<TrashPage, "nextCursor">; next: TrashCursor | null }> {
  const { registry } = sources;
  const { caller } = reader;
  const org = caller.organisationId;
  const types = Object.values(registry.types).filter((type) => question.type === null || type.name === question.type);
  const found = await sources.transaction(async (tx) => {
    const rows: Array<TrashCursor & { title: string | null }> = [];
    for (const type of types) rows.push(...(await trashRows(tx, registry, type, caller, question.after)));
    rows.sort((a, b) => b.at - a.at || compare(a.type, b.type) || compare(a.id, b.id));
    const page = rows.slice(0, TRASH_PAGE);
    const things = new Map<string, LoadedThing>();
    for (const type of unique(page.map((row) => row.type))) {
      const ids = page.filter((row) => row.type === type).map((row) => row.id);
      for (const [id, loaded] of await loadThings(tx, registry, type, org, ids)) things.set(refKey({ type, id }), loaded);
    }
    const shown = page.flatMap((row) => {
      const loaded = things.get(refKey(row));
      // The rule once more, on the row itself.
      return loaded !== undefined && inTrashView(loaded.thing, org, caller, loaded.parent) ? [{ row, loaded }] : [];
    });
    // Asked only for what this person sees, once for each type.
    for (const type of types.filter(({ titlesOf }) => titlesOf !== undefined)) {
      const own = shown.filter(({ row }) => row.type === type.name).map(({ row }) => row);
      const titles = await titlesFrom(tx, type, own.map((row) => row.id));
      for (const row of own) row.title = titles.get(row.id) ?? null;
    }
    const kept = new Set<string>();
    for (const type of unique(shown.map(({ row }) => row.type))) {
      const ids = shown.filter(({ row }) => row.type === type).map(({ row }) => row.id);
      for (const id of await keptAmong(tx, registry, type, ids)) kept.add(refKey({ type, id }));
    }
    return { page, shown, kept, more: rows.length > TRASH_PAGE };
  });
  const { shown } = found;
  const names = await loadNames(sources, {
    organisationId: org,
    actorUserId: personOf(caller),
    language: reader.language,
    reader: caller,
    principals: shown.flatMap(({ loaded }) => [
      principalOf(ownerBehind(loaded)),
      loaded.thing.deletedBy === null ? null : `user:${loaded.thing.deletedBy}`,
    ]),
  });
  const last = found.page[found.page.length - 1];
  return {
    page: {
      items: shown.map(({ row, loaded: { thing, parent, ...rest } }) => {
        // The row keeps its date: only the answer promises no day that never comes.
        const kept = found.kept.has(refKey(row));
        return {
          ref: { product: registry.productKey, type: row.type, id: row.id },
          kind: kindOf(registry, row.type),
          title: row.title,
          ownerName: names.ownerOf(ownerBehind({ ...rest, thing, parent } as LoadedThing)),
          deletedByName: names.person(thing.deletedBy),
          deletedAt: (thing.deletedAt as Date).toISOString(),
          purgeAfter: kept ? null : (thing.purgeAfter?.toISOString() ?? null),
          canRestore: caller.humanPresent && canRestore(thing, org, caller, parent),
          canPurge: canPurge(thing, org, caller, parent) && !kept,
          waitsForOwner: !kept && thing.purgeAfter === null,
          ...(kept ? { kept } : {}),
        };
      }),
    },
    next: found.more && last !== undefined ? { at: last.at, type: last.type, id: last.id } : null,
  };
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function trashRows(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: RegisteredType,
  caller: Caller,
  after: TrashCursor | null,
): Promise<Array<TrashCursor & { title: string | null }>> {
  const above = type.parent === undefined ? null : typeOf(registry, type.parent.type);
  const access = sqlAccess(caller.organisationId, caller, "see", {
    alias: "t",
    columns: type.columns,
    firstParam: 1,
    trash: "only",
    ...(above === null || type.parent === undefined
      ? {}
      : { parent: { alias: "p", columns: above.columns, required: type.parent.required } }),
  });
  const params = [...access.params];
  const column = (name: string): string => `"t".${quoteIdentifier(name)}`;
  // As a number, so that a page never depends on the time zone or the microseconds of a column.
  const at = `floor(extract(epoch FROM ${column(type.columns.deletedAt)}) * 1000)::float8`;
  const id = `${column(type.columns.id)}::text COLLATE "C"`;
  let where = access.text;
  if (after !== null) {
    const time = `$${params.push(after.at)}::float8`;
    // The order over all types is time, type, id. Of the row's own type only what comes behind it.
    const later = compare(type.name, after.type);
    const equal = later < 0 ? "FALSE" : later > 0 ? "TRUE" : `${id} > $${params.push(after.id)}`;
    where += ` AND (${at} < ${time} OR (${at} = ${time} AND ${equal}))`;
  }
  const title = type.titleColumn === null ? "NULL" : `${column(type.titleColumn)}::text`;
  const join =
    above === null || type.parent === undefined
      ? ""
      : `LEFT JOIN ${quoteIdentifier(above.table)} AS p ON "p".${quoteIdentifier(above.columns.id)} = ${column(type.parent.column)}`;
  const rows = await tx.query<{ id: string; at: number; title: string | null }>(
    `SELECT ${id} AS id, ${at} AS at, ${title} AS title FROM ${quoteIdentifier(type.table)} AS t ${join}
      WHERE ${where} ORDER BY ${at} DESC, ${id} LIMIT ${TRASH_PAGE + 1}`,
    params,
  );
  return rows.map((row) => ({ at: Number(row.at), type: type.name, id: row.id, title: row.title }));
}

/** Who answered a consent before, by name. For `409 ALREADY_DECIDED`. */
export async function consentDecidedBy(sources: AccessViewSources, consentId: string, reader: Pick<DialogReader, "caller" | "language">): Promise<string | null> {
  const { caller } = reader;
  const consent = await sources.transaction((tx) => loadConsent(tx, caller.organisationId, consentId));
  if (consent?.givenBy == null) return null;
  return (await sources.platform.memberNames(caller.organisationId, personOf(caller), [consent.givenBy])).get(consent.givenBy) ?? null;
}

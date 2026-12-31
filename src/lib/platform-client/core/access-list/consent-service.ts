/**
 * What stands behind the consent routes (SPEC-access-core 12, 13.6, 13.7), without a framework.
 * The route proves who calls (kind of token, `cp`, organisation) and hands that in. Everything
 * runs in the caller's transaction.
 *
 * No name is known here: the answers carry `ownerName: null`, and `owners`, item by item, says
 * whose name the route fills in. `owners` itself is not for the answer.
 */
import {
  ENTRY_CONSENT,
  asLive,
  askConsent,
  consentGaps,
  consentPlace,
  giveConsent,
  isAsked,
  isNobodyAsked,
  loadConsent,
  loadConsents,
  loadConsentsOf,
  noteNobodyAsked,
  placeOfRow,
  questionFingerprint,
  questionOf,
  wholeCircleMayUse,
  widensScope,
  worksAlone,
  type ConsentGap,
  type Place,
} from "./consents";
import { isThingId, loadEntries, loadThings, lockThing, type LoadedThing } from "./executor";
import { can, levelOf, requireHuman } from "./levels";
import { parsePrincipal } from "./principals";
import { allowedLevel, levelsOffered, typeOf } from "./registry";
import type {
  AccessConsent,
  AccessRegistry,
  Caller,
  ConsentsCheckAnswer,
  ConsentsCheckBody,
  ConsentsEndAnswer,
  ConsentsRegisterAnswer,
  ConsentsRegisterBody,
  ConsentsUsedAnswer,
  JudgedThing,
  SqlExecutor,
  StoredLevel,
  ThingRef,
} from "./types";
import { consentSave, endFormerSources, finishConsents, leaveSlots, mayChangeList, recordConsentChanges, refusedByProduct, writeAccess } from "./write";

export { consentPlace, type Place };

/** 13.7 */
export const CONSENT_ITEMS_MAX = 100;
/** The entries of a thing (10.3), its owner included. */
const CIRCLE_MAX = 5_001;
const LEVELS: readonly string[] = ["see", "use", "change"];
const RANK: Readonly<Record<StoredLevel, number>> = { see: 1, use: 2, change: 3 };

/** `details`: only of a refusal of the product (`beforeChange`). */
export type ServiceRefusal = { ok: false; status: number; code: string; details?: Record<string, unknown> };
export type ServiceAnswer<T> = ({ ok: true } & T) | ServiceRefusal;

/** Whose name belongs to an item. A place has no person. */
export interface ItemOwner {
  ownerUserId: string | null;
  managedBy: string | null;
}

function refuse(status: number, code: string): ServiceRefusal {
  return { ok: false, status, code };
}
const VALIDATION = (): ServiceRefusal => refuse(400, "VALIDATION");
const NOT_FOUND = (): ServiceRefusal => refuse(404, "NOT_FOUND");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 300;
}
function only(value: Record<string, unknown>, members: readonly string[]): boolean {
  return Object.keys(value).every((member) => members.includes(member));
}
/** A slot id, or `entry`. */
function isSlot(value: unknown): value is string {
  return isText(value) && value.length <= 128;
}

/**
 * Does the using thing belong to the product that calls (13.7)? Otherwise one product could ask
 * for, give or end consents in the name of another.
 */
function usedByRefusal(usedBy: unknown, callingProduct: string): ServiceRefusal | null {
  if (!isText(usedBy)) return VALIDATION();
  const parsed = parsePrincipal(usedBy);
  if (parsed === null || (parsed.kind !== "cap" && parsed.kind !== "thing")) return VALIDATION();
  const product = parsed.kind === "cap" ? "horaizon" : parsed.productKey;
  return product === callingProduct ? null : refuse(403, "CALLER_NOT_ALLOWED");
}

function isCircle(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= CIRCLE_MAX &&
    value.every((principal) => isText(principal) && parsePrincipal(principal) !== null)
  );
}

function knows(registry: AccessRegistry, type: unknown): type is string {
  return typeof type === "string" && Object.prototype.hasOwnProperty.call(registry.types, type);
}

const ownerOf = ({ thing }: JudgedThing): ItemOwner => ({
  ownerUserId: thing.ownerUserId,
  managedBy: thing.managedBy ?? null,
});

/** The person an inherited thing belongs to is the owner of its parent (5.3). */
function askedOwner(loaded: JudgedThing): ItemOwner {
  const own = ownerOf(loaded);
  if (own.ownerUserId !== null || own.managedBy !== null || !loaded.parent) return own;
  return { ownerUserId: loaded.parent.ownerUserId, managedBy: loaded.parent.managedBy };
}

/* --------------------------------------------------------------------------------- check */

/** The place a gap is about: what a used thing is made from is asked for in the slot of that thing. */
const placeOfGap = ({ thing }: ConsentGap, slot: string): Place => ({ type: thing.type, id: thing.id, slot });

/**
 * `consents/check`: what is missing before `circle` may use what `usedBy` works with. `refs` has
 * to name EVERY slot of the using thing: a slot whose question is still open, or was declined,
 * has no live consent by which it could be found.
 *
 * A source that keeps somebody out is an item of its own (24j.4), and so is one whose yes only a
 * run without a starter needs: that one names no principal and holds nobody back. `sourceOf`, item by item, names
 * the places it was found behind, for a caller that asked about one of them.
 *
 * An open question about a source nothing in the slot is made from any more ends here (24k.7).
 */
export async function checkConsents(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: {
    organisationId: string;
    callingProduct: string;
    /** The person of `actorUserId`, with the principals of this product. */
    actor: Caller;
    body: unknown;
    /**
     * 24u.1: the product itself read `refs` from the using thing, so nothing in it is new. Only for the
     * check of waiting entries, never for what came in from outside: it says of any id whether it is there.
     */
    builtIn?: boolean;
    now?: Date;
  },
): Promise<ServiceAnswer<{ answer: ConsentsCheckAnswer; owners: ItemOwner[]; sourceOf: ReadonlyArray<ReadonlySet<string>> }>> {
  const { organisationId, actor } = input;
  if (!isRecord(input.body) || !only(input.body, ["usedBy", "circle", "actorUserId", "refs"])) return VALIDATION();
  const body = input.body as unknown as ConsentsCheckBody;
  const foreign = usedByRefusal(body.usedBy, input.callingProduct);
  if (foreign !== null) return foreign;
  const refs = body.refs ?? [];
  const fits =
    isCircle(body.circle) &&
    Array.isArray(refs) &&
    refs.length <= CONSENT_ITEMS_MAX &&
    refs.every((ref) => isRecord(ref) && only(ref, ["type", "id", "slot"]) && isText(ref.id) && isSlot(ref.slot));
  if (!fits) return VALIDATION();
  const sameActor = actor.personUserId !== null && actor.personUserId === body.actorUserId;
  if (!sameActor || actor.organisationId !== organisationId) return refuse(403, "CALLER_NOT_ALLOWED");
  if (refs.some((ref) => !knows(registry, ref.type))) return NOT_FOUND();

  const usedBy = body.usedBy;
  const rows = await loadConsentsOf(tx, organisationId, usedBy);
  const over = await endFormerSources(tx, registry, { organisationId, usedBy, named: refs, present: rows, now: input.now });
  const present = rows.filter(({ id }) => !over.has(id));
  const places = new Map<string, Place>();
  for (const consent of present) {
    // A `cap:` entry that is only asked for is not there yet and holds nobody back.
    if (consent.givenAt === null && consent.slotOrKind === ENTRY_CONSENT) continue;
    const place = placeOfRow(consent);
    places.set(consentPlace(place), place);
  }
  const entries = await tx.query<{ type: string; id: string }>(
    `SELECT object_type AS type, object_id AS id FROM access_entries
      WHERE organisation_id = $1 AND principal = $2 ORDER BY object_type, object_id`,
    [organisationId, body.usedBy],
  );
  for (const entry of entries) {
    const place = { type: entry.type, id: entry.id, slot: ENTRY_CONSENT };
    places.set(consentPlace(place), place);
  }
  const known = new Set([...places.values()].map(({ type, id }) => `${type}\n${id}`));
  const declined = await tx.query<{ type: string; id: string; slot: string; circle: string[]; at: Date | string }>(
    // A no to other limits, beside a consent these people were in, refuses none of them (24z.22 q).
    `SELECT object_type AS type, object_id AS id, slot_or_kind AS slot, circle, ended_at AS at FROM access_consents AS gone
      WHERE organisation_id = $1 AND used_by = $2 AND end_reason = 'declined'
        AND (slot_or_kind = '${ENTRY_CONSENT}' OR NOT EXISTS (
          SELECT 1 FROM access_consents AS lived
           WHERE lived.organisation_id = gone.organisation_id AND lived.used_by = gone.used_by AND lived.object_type = gone.object_type
             AND lived.object_id = gone.object_id AND lived.slot_or_kind = gone.slot_or_kind AND lived.given_at <= gone.ended_at
             AND (lived.ended_at IS NULL OR lived.ended_at > gone.ended_at) AND lived.circle @> gone.circle))
      ORDER BY ended_at DESC, id`,
    [organisationId, body.usedBy],
  );
  // Asked for, agreed to or refused before: this place belongs to the using thing, whoever looks (24k.6).
  const settled = new Set([...places.keys(), ...declined.map(consentPlace)]);
  for (const ref of refs) places.set(consentPlace(ref), { type: ref.type, id: ref.id, slot: ref.slot });

  const things = new Map<string, LoadedThing>();
  for (const type of new Set([...places.values()].map((place) => place.type))) {
    if (!knows(registry, type)) continue;
    const ids = [...places.values()].filter((place) => place.type === type).map((place) => place.id);
    for (const [id, thing] of await loadThings(tx, registry, type, organisationId, ids)) {
      things.set(`${type}\n${id}`, thing);
    }
  }
  for (const ref of refs) {
    const key = `${ref.type}\n${ref.id}`;
    const found = things.get(key);
    // Something new needs `use` now. What is built in already stays askable while it is hidden.
    if (found === undefined) return NOT_FOUND();
    if (input.builtIn === true || settled.has(consentPlace(ref))) continue;
    const ask = known.has(key) ? live(found) : found;
    if (!can(ask.thing, organisationId, actor, "use", ask.parent)) return NOT_FOUND();
  }
  const asked = new Map<string, { place: Place; one: JudgedThing; kept: Set<string>; ask: Set<string>; behind: Set<string>; run: boolean }>();
  const at = (place: Place, one: JudgedThing) => {
    const key = consentPlace(place);
    const there = asked.get(key) ?? { place, one, kept: new Set<string>(), ask: new Set<string>(), behind: new Set<string>(), run: false };
    asked.set(key, there);
    return there;
  };
  const rowsAt = (place: Place): AccessConsent[] =>
    present.filter((row) => !isNobodyAsked(row)).filter(({ ref, slotOrKind }) => ref.type === place.type && ref.id === place.id && slotOrKind === place.slot);
  // The places that were asked about first, then the sources behind them that nobody named.
  for (const place of places.values()) {
    const loaded = things.get(`${place.type}\n${place.id}`);
    if (loaded !== undefined) at(place, live(loaded));
  }
  for (const { place, one } of [...asked.values()]) {
    const entry = place.slot === ENTRY_CONSENT;
    // Whether anything is missing does not depend on who clicks: the owner still has to register.
    const gaps = consentGaps({
      used: one.thing,
      usedParent: one.parent,
      usedBy: body.usedBy,
      circle: body.circle,
      live: rowsAt(place).find((consent) => consent.givenAt !== null) ?? null,
      consents: present,
      min: entry ? "see" : "use",
      entry,
    });
    for (const gap of gaps) {
      const found = at(gap.source ? placeOfGap(gap, place.slot) : place, gap);
      for (const principal of gap.kept) found.kept.add(principal);
      for (const principal of gap.ask) found.ask.add(principal);
      found.run ||= gap.run;
      if (gap.source) found.behind.add(consentPlace(place));
    }
  }

  const answer: ConsentsCheckAnswer = { items: [] };
  const owners: ItemOwner[] = [];
  const sourceOf: Array<ReadonlySet<string>> = [];
  for (const { place, one, kept, ask, behind, run } of asked.values()) {
    const { thing, parent } = live(one);
    const item = {
      ref: { product: registry.productKey, type: place.type, id: place.id },
      slot: place.slot,
      ownerName: null,
      actorIsOwner: levelOf(thing, organisationId, actor, parent) === "owner",
    };
    owners.push(askedOwner(one));
    sourceOf.push(behind);
    const missing = [...kept].sort();
    if (missing.length === 0 && !run) {
      answer.items.push({ ...item, status: "covered", principals: [] });
      continue;
    }
    const its = rowsAt(place);
    const open = its.find((consent) => consent.givenAt === null);
    if (open !== undefined && missing.every((principal) => open.circle.includes(principal))) {
      answer.items.push({ ...item, status: "asked", principals: missing });
      continue;
    }
    const no = declined.find(
      ({ type, id, slot, circle }) =>
        type === place.type &&
        id === place.id &&
        slot === place.slot &&
        (run || circle.some((principal) => ask.has(principal))),
    );
    answer.items.push(
      no === undefined
        ? { ...item, status: "missing", principals: missing }
        : {
            ...item,
            status: "declined",
            principals: missing,
            declinedAt: new Date(no.at).toISOString(),
          },
    );
  }
  return { ok: true, answer, owners, sourceOf };
}

function live<T extends JudgedThing>(loaded: T): T {
  return { ...loaded, thing: asLive(loaded.thing), parent: asLive(loaded.parent ?? null) };
}

/* ------------------------------------------------------------------------------ register */

/**
 * `consents/register`: the owner of the used thing gives, everybody else asks. The token names
 * the person; it is the one place where a product takes another product's word for a click (3.3).
 * All items or none.
 *
 * What an item is made from has owners of its own (24j.4). Each source that keeps somebody of the
 * circle out is asked for by the same call, in the same slot, and is an item of the answer. So is
 * each source without a consent when `usedBy` can work without a starter, who could stand in.
 *
 * Where nobody has to be asked, because the whole circle may use the thing already, that is what is
 * stored, together with the circle (24k.5) and the scope of the slot (24l.2): a run without a starter
 * lives on it. `covered` stays the answer.
 *
 * Limits wider than those of the consent that lives are asked for, also when nobody is new in the circle
 * (24z.22 q): the answer is `asked`, and until the owner agrees the slot works within the old ones. Only who may
 * use the thing himself can ask for that.
 */
export async function registerConsents(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { caller: Caller; callingProduct: string; body: unknown; now?: Date },
): Promise<ServiceAnswer<{ answer: ConsentsRegisterAnswer; asked: AskedConsent[] }>> {
  const { caller } = input;
  const person = caller.personUserId;
  // A personal key is a person as well, but nobody clicked.
  if (caller.callerKind !== "human" || person === null || caller.keyId !== null) return refuse(403, "HUMAN_ONLY");
  if (!isRecord(input.body) || !only(input.body, ["usedBy", "usedByLabel", "circle", "items"])) return VALIDATION();
  const body = input.body as unknown as ConsentsRegisterBody;
  const foreign = usedByRefusal(body.usedBy, input.callingProduct);
  if (foreign !== null) return foreign;
  const { items } = body;
  const fits =
    isCircle(body.circle) &&
    (body.usedByLabel === undefined || typeof body.usedByLabel === "string") &&
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= CONSENT_ITEMS_MAX &&
    items.every(
      (item) =>
        isRecord(item) &&
        only(item, ["type", "id", "slot", "scope", "requestedLevel"]) &&
        isText(item.id) &&
        isSlot(item.slot) &&
        (item.scope === undefined || isRecord(item.scope)) &&
        // Only an entry has a level. A slot gives `use` and nothing else.
        (item.slot === ENTRY_CONSENT
          ? typeof item.requestedLevel === "string" && LEVELS.includes(item.requestedLevel)
          : item.requestedLevel === undefined),
    ) &&
    new Set(items.map((item) => consentPlace(item))).size === items.length;
  if (!fits) return VALIDATION();
  if (items.some((item) => !knows(registry, item.type))) return NOT_FOUND();

  const kind = parsePrincipal(body.usedBy)?.kind === "cap" ? "cap" : "thing";
  const org = caller.organisationId;
  const now = input.now ?? new Date();

  // Locked in one order. The first that is not there ends it: its refusal comes when it is its turn below.
  const locked = new Map<string, LoadedThing>();
  const askOnly = new Set<string>();
  const order = [...items].sort((a, b) => (consentPlace(a) < consentPlace(b) ? -1 : 1));
  let missing: ServiceRefusal = NOT_FOUND();
  for (const item of order) {
    const key = `${item.type}\n${item.id}`;
    if (locked.has(key)) continue;
    const answer = await lockThing(tx, registry, { type: item.type, id: item.id, organisationId: org });
    if (!answer.found) {
      if (answer.reason === "moved") missing = refuse(409, "VERSION_CONFLICT");
      break;
    }
    locked.set(key, answer.loaded);
  }
  // Read under the locks and not before: the owner may have ended or narrowed a consent while this call waited,
  // and what he took back is given by nobody else.
  const present = await loadConsentsOf(tx, org, body.usedBy);

  // Every check, so that a refusal leaves nothing behind.
  for (const item of order) {
    const loaded = locked.get(`${item.type}\n${item.id}`);
    if (loaded === undefined) return missing;
    const builtIn = present.some(({ ref }) => ref.type === item.type && ref.id === item.id);
    const { thing, parent } = builtIn ? live(loaded) : loaded;
    const level = levelOf(thing, org, caller, parent);
    // An entry is on the list, a slot is not.
    const enough = item.slot === ENTRY_CONSENT ? mayChangeList(typeOf(registry, item.type), level) : level !== null && level !== "see";
    if (level === null || !enough) {
      // Example 4 of 12.5: Cem shares a capability that works with a lead he cannot see. He may
      // ask its owner about what the capability holds already. He never gives and never raises.
      if (!(await holds(tx, present, org, body.usedBy, item))) {
        return level === null ? NOT_FOUND() : refuse(403, "FORBIDDEN");
      }
      askOnly.add(consentPlace(item));
    }
    if (item.slot === ENTRY_CONSENT) {
      const wanted = item.requestedLevel as StoredLevel;
      const most = allowedLevel(registry, item.type, kind);
      if (most === null) return refuse(400, "PRINCIPAL_NOT_ALLOWED");
      if (RANK[wanted] > RANK[most] || !levelsOffered(registry, item.type).includes(wanted)) {
        return refuse(400, "LEVEL_NOT_OFFERED");
      }
    }
  }

  const gapsOf = (item: Item, consents: readonly AccessConsent[]): ConsentGap[] => {
    const { thing, parent } = live(locked.get(`${item.type}\n${item.id}`) as LoadedThing);
    const mine = ({ ref, slotOrKind, givenAt }: AccessConsent): boolean =>
      givenAt !== null && ref.type === item.type && ref.id === item.id && slotOrKind === item.slot;
    const entry = item.slot === ENTRY_CONSENT;
    return consentGaps({
      used: thing,
      usedParent: parent,
      usedBy: body.usedBy,
      circle: body.circle,
      live: consents.find(mine) ?? null,
      consents,
      min: entry ? "see" : "use",
      entry,
    });
  };
  const owned = (item: Item): boolean => {
    const { thing, parent } = live(locked.get(`${item.type}\n${item.id}`) as LoadedThing);
    return levelOf(thing, org, caller, parent) === "owner";
  };
  /** For whom the owner of the thing has to be asked. Nobody, when he is the one who calls. */
  const toAsk = (item: Item): readonly string[] =>
    owned(item) ? [] : (gapsOf(item, present).find((gap) => !gap.source)?.ask ?? []);
  /** The consent that lives in the place of an item of somebody else. Only its owner gives other limits (24z.22 q). */
  const agreedOf = (item: Item): AccessConsent | null =>
    owned(item) ? null : (present.find((row) => row.givenAt !== null && consentPlace(placeOfRow(row)) === consentPlace(item)) ?? null);
  /**
   * The limits an item names. Who may not use the thing himself says nothing about them where somebody agreed or
   * is asked already: he would learn how his compare, and could change or take back the question of a colleague.
   */
  const scopeOf = (item: Item): Record<string, unknown> | undefined =>
    askOnly.has(consentPlace(item)) && present.some((row) => !isNobodyAsked(row) && consentPlace(placeOfRow(row)) === consentPlace(item))
      ? undefined
      : item.scope;

  // The last checks, still before the first write: an entry that is about to be given changes a list,
  // so the product may refuse it like a share in the dialog (24m.7).
  for (const item of order) {
    if (item.slot !== ENTRY_CONSENT || askOnly.has(consentPlace(item))) continue;
    if (toAsk(item).length > 0 || widensScope(registry, agreedOf(item), scopeOf(item))) continue;
    const ref: ThingRef = { type: item.type, id: item.id, organisationId: org };
    if (await stands(tx, present, ref, body.usedBy, body.circle, item.requestedLevel as StoredLevel)) continue;
    const no = await refusedByProduct({ tx, ref, registry }, { operation: "patch", wider: true }, { narrower: false, caller });
    if (no !== null) return no;
  }

  const save = consentSave(tx, registry, caller, now);
  const results = new Map<string, "given" | "asked" | "covered">();
  const asked: AskedConsent[] = [];
  for (const item of order) {
    const loaded = locked.get(`${item.type}\n${item.id}`) as LoadedThing;
    const { thing, parent } = live(loaded);
    const ref: ThingRef = { type: item.type, id: item.id, organisationId: org };
    const isEntry = item.slot === ENTRY_CONSENT;
    const key = { ref, usedBy: body.usedBy, slotOrKind: item.slot };
    const byOwner = owned(item);
    const ask = toAsk(item);
    const its = present.filter((row) => consentPlace(placeOfRow(row)) === consentPlace(item));
    const noted = its.some(isNobodyAsked);
    if (!isEntry && worksAlone(body.usedBy) && (noted || (!byOwner && !its.some((row) => row.givenAt !== null)))) {
      // Who may not use the thing himself opens nothing: his scope goes into the question alone, and the
      // run keeps the stored one until the owner agreed.
      const scope = askOnly.has(consentPlace(item)) ? undefined : item.scope;
      await noteNobodyAsked(tx, key, wholeCircleMayUse({ thing, parent }, body.circle) ? body.circle : null, scope, now);
    }
    const agreed = agreedOf(item);
    const wanted = scopeOf(item);
    // Limits within the ones that live ask for nothing, but they take back a question about wider ones.
    const limits = isEntry ? widensScope(registry, agreed, wanted) : agreed !== null && wanted !== undefined;
    if (ask.length > 0 || limits) {
      const question = await askConsent(tx, key, {
        circle: isEntry ? body.circle : ask,
        scope: wanted,
        requestedLevel: isEntry ? (item.requestedLevel as StoredLevel) : null,
        requestedBy: person,
        now,
        registry,
      });
      await recordConsentChanges(save, question.changes);
      for (const { kind: what, consent } of question.changes) if (what === "asked") asked.push({ consent, owner: askedOwner(loaded) });
      results.set(consentPlace(item), question.state === "open" ? "asked" : "covered");
      continue;
    }
    if (askOnly.has(consentPlace(item)) || (!isEntry && !byOwner)) {
      results.set(consentPlace(item), "covered");
      continue;
    }
    const changes = await giveConsent(tx, key, {
      circle: body.circle,
      scope: item.scope,
      givenBy: person,
      requestedBy: person,
      origin: "person",
      now,
      registry,
    });
    await recordConsentChanges(save, changes);
    let changed = changes.length > 0;
    if (isEntry) {
      const level = item.requestedLevel as StoredLevel;
      changed = (await writeEntry(tx, registry, ref, body.usedBy, level, person, now)) || changed;
    }
    results.set(consentPlace(item), changed ? "given" : "covered");
  }

  // Now what the items are made from, with the rows as they are after the items themselves.
  const after = await loadConsentsOf(tx, org, body.usedBy);
  const sent = new Set(items.map(consentPlace));
  const behind = new Map<string, { place: Place; one: JudgedThing; ask: Set<string> }>();
  for (const item of order) {
    for (const gap of gapsOf(item, after)) {
      const place = placeOfGap(gap, item.slot);
      const key = consentPlace(place);
      if (!gap.source || (gap.ask.length === 0 && !gap.run)) continue;
      // Sent as well: "covered" was said of the circle, and a run still needs the yes.
      if (sent.has(key) && !(gap.run && results.get(key) === "covered")) continue;
      const found = behind.get(key) ?? { place, one: live<JudgedThing>(gap), ask: new Set<string>() };
      behind.set(key, found);
      for (const principal of gap.ask) found.ask.add(principal);
    }
  }
  for (const [name, { place, one, ask }] of behind) {
    const key = { ref: { type: place.type, id: place.id, organisationId: org }, usedBy: body.usedBy, slotOrKind: place.slot };
    // The scope of an item is in the words of that thing, so it says nothing about a source.
    if (levelOf(one.thing, org, caller, one.parent) === "owner") {
      const given = { circle: body.circle, givenBy: person, requestedBy: person, origin: "person" as const, now, registry };
      await recordConsentChanges(save, await giveConsent(tx, key, given));
      results.set(name, "given");
      continue;
    }
    results.set(name, "asked");
    // Only a run waits: one open question is enough, for whomever it was asked.
    if (ask.size === 0 && isAsked(after, key)) continue;
    const circle = ask.size === 0 ? body.circle : [...ask];
    const question = await askConsent(tx, key, { circle, requestedLevel: null, requestedBy: person, now, asSource: !sent.has(name), registry });
    await recordConsentChanges(save, question.changes);
    for (const { consent } of question.changes) asked.push({ consent, owner: askedOwner(one) });
  }
  await endFormerSources(tx, registry, { organisationId: org, usedBy: body.usedBy, named: items, now });
  return {
    ok: true,
    asked,
    answer: {
      items: [...items, ...[...behind.values()].map(({ place }) => place).filter((place) => !sent.has(consentPlace(place)))].map((item) => ({
        ref: { product: registry.productKey, type: item.type, id: item.id },
        slot: item.slot,
        result: results.get(consentPlace(item)) as "given" | "asked" | "covered",
      })),
    },
  };
}

type Item = ConsentsRegisterBody["items"][number];

/** Is this place filled already for the using thing, with at least the level that is asked for? */
async function holds(
  tx: SqlExecutor,
  present: readonly AccessConsent[],
  organisationId: string,
  usedBy: string,
  item: ConsentsRegisterBody["items"][number],
): Promise<boolean> {
  const live = present.some(
    (row) => (row.givenAt !== null || isNobodyAsked(row)) && consentPlace(placeOfRow(row)) === consentPlace(item),
  );
  if (!live || item.requestedLevel === undefined) return live;
  const entries = await loadEntries(tx, { type: item.type, id: item.id, organisationId });
  const has = entries.find((entry) => entry.principal === usedBy);
  return has !== undefined && RANK[has.level] >= RANK[item.requestedLevel];
}

/** Is the entry there with this level already, agreed to for all of the circle? Then giving it changes nothing. */
async function stands(
  tx: SqlExecutor,
  present: readonly AccessConsent[],
  ref: ThingRef,
  usedBy: string,
  circle: readonly string[],
  level: StoredLevel,
): Promise<boolean> {
  const live = present.find(
    (row) => row.givenAt !== null && row.slotOrKind === ENTRY_CONSENT && row.ref.type === ref.type && row.ref.id === ref.id,
  );
  if (live === undefined || !circle.every((principal) => live.circle.includes(principal))) return false;
  const has = (await loadEntries(tx, ref)).find((entry) => entry.principal === usedBy);
  return has !== undefined && RANK[has.level] >= RANK[level];
}

/** A new question, for the message to the owner (`usedByLabel` goes into it and is not stored). */
export interface AskedConsent {
  consent: AccessConsent;
  owner: ItemOwner;
}

/** The entry behind an `entry` consent, in the same transaction (12.3). Never lowers one. */
async function writeEntry(
  tx: SqlExecutor,
  registry: AccessRegistry,
  ref: ThingRef,
  principal: string,
  level: StoredLevel,
  actorUserId: string | null,
  now: Date,
): Promise<boolean> {
  const result = await writeAccess(tx, registry, {
    ref,
    caller: { system: true, service: "consent", organisationId: ref.organisationId, actorUserId },
    now,
    op: "system",
    set: [{ principal, level }],
    reason: "consent",
  });
  if (!result.ok) throw new Error(`The entry of a consent was refused: ${result.code}`);
  return result.changed;
}

/* ----------------------------------------------------------------------------------- end */

/** `consents/end`: the using thing, one slot, or one used thing is gone. The same call twice ends nothing. */
export async function endConsentsFor(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { organisationId: string; callingProduct: string; body: unknown; now?: Date },
): Promise<ServiceAnswer<{ answer: ConsentsEndAnswer }>> {
  const { body, organisationId } = input;
  if (!isRecord(body) || !only(body, ["usedBy", "slot", "ref"])) return VALIDATION();
  const foreign = usedByRefusal(body.usedBy, input.callingProduct);
  if (foreign !== null) return foreign;
  const { slot, ref } = body;
  if (slot !== undefined && !isSlot(slot)) return VALIDATION();
  if (ref !== undefined && !(isRecord(ref) && only(ref, ["type", "id"]) && isText(ref.type) && isText(ref.id))) {
    return VALIDATION();
  }
  const about = ref as { type: string; id: string } | undefined;
  const wanted = (consent: AccessConsent): boolean =>
    (slot === undefined || consent.slotOrKind === slot) &&
    (about === undefined || (consent.ref.type === about.type && consent.ref.id === about.id));
  const first = (await loadConsentsOf(tx, organisationId, body.usedBy as string)).filter(wanted);
  // The things first, in the order every write uses, then the rows as they are now.
  const keys = [...new Set(first.map(({ ref: used }) => `${used.type}\n${used.id}`))].sort();
  for (const key of keys) {
    const [type, id] = key.split("\n") as [string, string];
    if (knows(registry, type)) await lockThing(tx, registry, { type, id, organisationId });
  }
  const system = { system: true, service: "consent", organisationId } as const;
  const ended = await leaveSlots(tx, registry, system, { usedBy: body.usedBy as string, slot, ref: about, now: input.now ?? new Date() });
  return { ok: true, answer: { ended } };
}

/* ---------------------------------------------------------------------------------- used */

/** `consents/used`: what a thing works with in this product. Never a title: `label` is always `null`. */
export async function usedByConsents(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { organisationId: string; callingProduct: string; body: unknown },
): Promise<ServiceAnswer<{ answer: ConsentsUsedAnswer; owners: ItemOwner[] }>> {
  const { body, organisationId } = input;
  if (!isRecord(body) || !only(body, ["usedBy"])) return VALIDATION();
  const foreign = usedByRefusal(body.usedBy, input.callingProduct);
  if (foreign !== null) return foreign;
  const usedBy = body.usedBy as string;
  const consents = (await loadConsentsOf(tx, organisationId, usedBy)).filter(
    (consent) => consent.givenAt !== null && knows(registry, consent.ref.type),
  );
  const entries = await tx.query<{ type: string; id: string; level: StoredLevel }>(
    `SELECT object_type AS type, object_id AS id, level FROM access_entries
      WHERE organisation_id = $1 AND principal = $2`,
    [organisationId, usedBy],
  );
  const levels = new Map(entries.map((entry) => [`${entry.type}\n${entry.id}`, entry.level]));
  const answer: ConsentsUsedAnswer = { items: [] };
  const owners: ItemOwner[] = [];
  for (const type of new Set(consents.map((consent) => consent.ref.type))) {
    const its = consents.filter((consent) => consent.ref.type === type);
    const things = await loadThings(tx, registry, type, organisationId, its.map((consent) => consent.ref.id));
    for (const consent of its) {
      const loaded = things.get(consent.ref.id);
      if (loaded === undefined) continue;
      const isEntry = consent.slotOrKind === ENTRY_CONSENT;
      answer.items.push({
        ref: { product: registry.productKey, type, id: consent.ref.id },
        label: null,
        ownerName: null,
        slot: consent.slotOrKind,
        level: isEntry ? (levels.get(`${type}\n${consent.ref.id}`) ?? "use") : "use",
      });
      owners.push(askedOwner(loaded));
    }
  }
  return { ok: true, answer, owners };
}

/* ------------------------------------------------------------------------ the owner's own */

type Decided = ServiceAnswer<{ consent: AccessConsent; changed: boolean }>;

/** The consent, its used thing locked, and the caller proven to be its owner. */
async function ownedConsent(
  tx: SqlExecutor,
  registry: AccessRegistry,
  caller: Caller,
  consentId: string,
): Promise<AccessConsent | ServiceRefusal> {
  const org = caller.organisationId;
  const found = await loadConsent(tx, org, consentId);
  if (found === null || !knows(registry, found.ref.type) || !isThingId(typeOf(registry, found.ref.type), found.ref.id)) {
    return NOT_FOUND();
  }
  const locked = await lockThing(tx, registry, found.ref);
  if (!locked.found) return locked.reason === "moved" ? refuse(409, "VERSION_CONFLICT") : NOT_FOUND();
  const { thing, parent } = live(locked.loaded);
  const level = levelOf(thing, org, caller, parent);
  // Who uses the thing as well learns nothing about the consents on it.
  if (level !== "owner") return NOT_FOUND();
  return (await loadConsent(tx, org, consentId, true)) ?? NOT_FOUND();
}

const refusedHuman = (caller: Caller): ServiceRefusal | null => {
  try {
    requireHuman(caller);
    return null;
  } catch {
    return refuse(403, "HUMAN_ONLY");
  }
};

/** The consent that lives at the place of this one. The used thing has to be locked. */
async function livingBeside(tx: SqlExecutor, consent: AccessConsent): Promise<AccessConsent | null> {
  const { usedBy, slotOrKind } = consent;
  return (await loadConsents(tx, consent.ref, { usedBy, slotOrKind })).find((one) => one.givenAt !== null) ?? null;
}

/**
 * `POST …/consents/<id>/decision`. A yes adds to the circle and, for an entry, writes it. It gives what
 * `questionOf` says and no more: more people come in within the limits that live, and wider limits that
 * waited behind them are an open question afterwards (24z.22 q).
 *
 * `fingerprint` is the one of the question the person saw (24z.22 p). Another one than that of the locked
 * row, or `null`, refuses the yes with 409 `QUESTION_CHANGED`. Every route has to hand it in. Left out, the
 * yes goes to whatever is asked now: only for a caller that read the question in this transaction.
 */
export async function decideConsent(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { caller: Caller; consentId: string; approve: boolean; fingerprint?: string | null; now?: Date },
): Promise<Decided> {
  const { caller } = input;
  const machine = refusedHuman(caller);
  if (machine !== null) return machine;
  if (typeof input.approve !== "boolean") return VALIDATION();
  const consent = await ownedConsent(tx, registry, caller, input.consentId);
  if ("ok" in consent) return consent;
  if (consent.givenAt !== null || consent.endedAt !== null) return refuse(409, "ALREADY_DECIDED");
  const now = input.now ?? new Date();
  if (!input.approve) {
    await finishConsents(tx, registry, caller, [consent], "declined", now);
    return { ok: true, consent: { ...consent, endedAt: now }, changed: true };
  }
  const beside = await livingBeside(tx, consent);
  const question = questionOf(registry, consent, beside);
  if (input.fingerprint !== undefined && input.fingerprint !== (await questionFingerprint(consent, question))) {
    return refuse(409, "QUESTION_CHANGED");
  }
  if (consent.slotOrKind === ENTRY_CONSENT) {
    const no = await refusedByProduct(
      { tx, ref: consent.ref, registry },
      { operation: "decide-request", wider: true },
      { narrower: false, caller },
    );
    if (no !== null) return no;
  }
  const changes = await giveConsent(tx, consent, {
    circle: question.circle,
    // More people come into a consent as it is.
    scope: beside !== null && question.about === "people" ? undefined : question.scope,
    givenBy: caller.personUserId,
    requestedBy: consent.requestedBy,
    origin: "person",
    now,
    registry,
  });
  await recordConsentChanges(consentSave(tx, registry, caller, now), changes);
  if (consent.slotOrKind === ENTRY_CONSENT) {
    await writeEntry(tx, registry, consent.ref, consent.usedBy, question.level, consent.requestedBy, now);
  }
  return { ok: true, consent: changes[0]?.consent ?? consent, changed: true };
}

/** `DELETE …/consents/<id>`: works at the next use of the thing (12.1 rule 6). */
export async function endConsent(
  tx: SqlExecutor,
  registry: AccessRegistry,
  input: { caller: Caller; consentId: string; now?: Date },
): Promise<Decided> {
  const { caller } = input;
  const machine = refusedHuman(caller);
  if (machine !== null) return machine;
  const consent = await ownedConsent(tx, registry, caller, input.consentId);
  if ("ok" in consent) return consent;
  if (consent.endedAt !== null) return { ok: true, consent, changed: false };
  const now = input.now ?? new Date();
  // A question about its limits is about nothing any more. One for more people is still a question.
  const beside = consent.givenAt === null ? [] : await loadConsents(tx, consent.ref, { usedBy: consent.usedBy, slotOrKind: consent.slotOrKind });
  const limits = beside.filter((one) => one.givenAt === null && questionOf(registry, one, consent).about === "limits");
  await finishConsents(tx, registry, caller, [consent, ...limits], "owner", now);
  return { ok: true, consent: { ...consent, endedAt: now }, changed: true };
}

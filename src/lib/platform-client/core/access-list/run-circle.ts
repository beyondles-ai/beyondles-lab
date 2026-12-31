/**
 * For whom a used thing of ANOTHER product is needed now (SPEC-access-core 12.1 rule 3, 24k.5).
 * Where everybody may use it already, that product asks nobody and keeps the circle instead: a run
 * without a starter lives on it. So it has to hear the circle also when nothing is missing, or
 * there is no such row, or one that names people who are gone.
 *
 * Everything here asks other services: never call it inside a transaction.
 */
import { listedPrincipals, usingPrincipal, worksAlone } from "./consents";
import { loadThing } from "./executor";
import { typeOf } from "./registry";
import type {
  AccessProductClient,
  AccessRegistry,
  ConsentsCheckAnswer,
  Log,
  RunInTransaction,
  ThingRef,
  UsedThing,
} from "./types";
import { loadReleasedPair, usingThings, type UsingThing } from "./write";

export interface CircleQuestion {
  registry: AccessRegistry;
  products: AccessProductClient;
  /** The thing whose list changed. */
  ref: ThingRef;
  title: string | null;
  /** In whose name: he shares, or he took somebody off. */
  userId: string;
  /** The thing itself and what it contains, with what they work with. */
  using: readonly UsingThing[];
  circle: readonly string[];
  log: Log;
}

/** The things of other products behind something that can run without a starter, product by product. */
function* elsewhere({ registry, ref, using, circle }: CircleQuestion) {
  for (const { by, own, used } of using) {
    const { type, id } = by ?? ref;
    const others = used.filter((item) => item.product !== registry.productKey);
    if (others.length === 0) continue;
    const usedBy = usingPrincipal(registry, type, id);
    if (!worksAlone(usedBy)) continue;
    const whole = [...new Set([...circle, ...own])];
    for (const product of new Set(others.map((item) => item.product))) {
      yield { by, type, usedBy, product, whole, items: others.filter((item) => item.product === product) };
    }
  }
}

/** The same code for silence and for a no (24l.3). `error` is a name or a code, never a person's id. */
function notSent(log: Log, ref: ThingRef, error: string, product?: string): void {
  log({
    level: "warn",
    code: "CONSENT_CIRCLE_NOT_SENT",
    message: "A list changes, and another product does not know who is on it now. The next share tells it.",
    detail: { type: ref.type, id: ref.id, ...(product === undefined ? {} : { product }), error },
  });
}

/**
 * Sends the circle for the slots `wanted` picks. Answers whether anything was sent. A refusal is no
 * reason to hold a person back, because none was missing, but it is logged: all slots of that call
 * keep the old circle. Silence throws `AccessUnavailableError`.
 */
export async function sendCircle(
  question: CircleQuestion,
  wanted: (item: UsedThing, by: UsingThing["by"]) => boolean = () => true,
): Promise<boolean> {
  let sent = false;
  for (const { by, type, usedBy, product, whole, items } of elsewhere(question)) {
    const its = items.filter((item) => wanted(item, by));
    if (its.length === 0) continue;
    sent = true;
    const answer = await question.products.registerConsents(product, question.ref.organisationId, question.userId, {
      usedBy,
      usedByLabel: (by === undefined ? question.title : null) ?? typeOf(question.registry, type).labels.en,
      circle: whole,
      // Always with the limits of the slot: the connection service reads none as "all tools".
      items: its.map(({ type: usedType, id, slot, scope }) => ({ type: usedType, id, slot, ...(scope === undefined ? {} : { scope }) })),
    });
    if (!answer.ok) notSent(question.log, question.ref, answer.code, product);
  }
  return sent;
}

/**
 * What `sendCircle` needs to know about a thing as it stands now. `null` = there is nothing to tell:
 * it works with nothing of another product, or it is gone. The list is read only when somebody needs
 * it: it may hold 5,000 entries, and most things work with nothing elsewhere.
 */
export async function loadCircle(
  sources: { transaction: RunInTransaction; registry: AccessRegistry },
  ref: ThingRef,
): Promise<Pick<CircleQuestion, "title" | "using" | "circle"> | null> {
  return sources.transaction(async (tx) => {
    const using = await usingThings(tx, sources.registry, ref);
    if (!using.some(({ used }) => used.some((item) => item.product !== sources.registry.productKey))) return null;
    const found = await loadThing(tx, sources.registry, ref, { title: true });
    if (found === null) return null;
    const { thing, parent } = await loadReleasedPair(tx, found);
    const circle = [...listedPrincipals(thing, parent).keys()];
    return { title: found.title, using, circle };
  });
}

type SlotAnswers = ConsentsCheckAnswer["items"];

/**
 * The send that nobody clicks: a change that lets nobody in, and a waiting entry that comes in later.
 * A register by the owner of a used thing IS his yes (12.1), and the other product cannot tell this
 * call from a click. So a slot with anything of `userId`'s own stays out: only his own act creates,
 * widens or brings back his yes. So does a slot that was not answered. The slots of other owners go
 * with exactly their own limits: somebody else gives nothing by a register, and naming none would ask
 * the owner for everything. Limits wider than his yes stay his to answer. `wanted` picks further, by
 * the answers about one slot and about the used thing in it.
 *
 * Silence throws `AccessUnavailableError`. A refused check is logged and sends nothing to that product.
 */
export async function sendUnclicked(
  question: CircleQuestion,
  wanted: (its: SlotAnswers, itself: SlotAnswers) => boolean = () => true,
): Promise<void> {
  const { products, ref, userId, log } = question;
  const open = new Set<string>();
  const placeOf = (by: UsingThing["by"], { product, type, id, slot }: UsedThing): string =>
    JSON.stringify([by?.type, by?.id, product, type, id, slot]);
  for (const { by, usedBy, product, whole, items } of elsewhere(question)) {
    const refs = items.map(({ type, id, slot }) => ({ type, id, slot }));
    const checked = await products.checkConsents(product, ref.organisationId, { usedBy, circle: whole, actorUserId: userId, refs });
    if (!checked.ok) {
      notSent(log, ref, checked.code, product);
      continue;
    }
    for (const item of items) {
      const its = checked.answer.items.filter((one) => one.slot === item.slot);
      const itself = its.filter((one) => one.ref.type === item.type && one.ref.id === item.id);
      if (its.length > 0 && !its.some((one) => one.actorIsOwner) && wanted(its, itself)) open.add(placeOf(by, item));
    }
  }
  await sendCircle(question, (item, by) => open.has(placeOf(by, item)));
}

/**
 * After a change that let nobody in: the circle as it is now, when somebody of `before` is not in
 * it any more. Taking away never asks anybody (12.2), so a slot where that would happen is left
 * out; its question comes with the next share. A slot that was widened beyond its owner's yes can still
 * put that question (24z.22 q). Nothing of `userId`'s own is sent (`sendUnclicked`). It never throws: the
 * change is saved already.
 */
export async function resendCircle(
  sources: { transaction: RunInTransaction; registry: AccessRegistry; products?: AccessProductClient | null; log: Log },
  input: { ref: ThingRef; /** `null` = nobody who could speak there. */ userId: string | null; /** `null` = send in any case. */ before: (() => Iterable<string>) | null },
): Promise<void> {
  const { registry, products } = sources;
  const { ref, userId, before } = input;
  if (!products || userId === null) return;
  try {
    const now = await loadCircle(sources, ref);
    if (now === null || now.circle.length === 0) return;
    const still = new Set(now.circle);
    if (before !== null && [...before()].every((principal) => still.has(principal))) return;
    // Without a name the thing itself only waits for the new circle. A source waits for its owner.
    await sendUnclicked(
      { registry, products, ref, userId, log: sources.log, ...now },
      (its, itself) =>
        itself.length > 0 &&
        itself.every((one) => one.principals.length === 0) &&
        its.every((one) => one.status === "covered" || itself.includes(one)),
    );
  } catch (error) {
    notSent(sources.log, ref, error instanceof Error ? error.name : "unknown");
  }
}

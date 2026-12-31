/**
 * Waiting entries, looked at again (SPEC-access-core 12.2). An entry on a thing that works with
 * the things of others waits for their owners. Covered by all: it becomes an entry, in the name
 * of the person who asked. One of them said no after it was asked: it goes, and that person is
 * told. No answer, an unknown one, a question still open: nothing changes.
 *
 * Nobody is asked inside a transaction. What was read before is checked again on the locked rows.
 */
import {
  ENTRY_CONSENT,
  askConsent,
  circleOf,
  consentNeeded,
  loadConsents,
  needsEntryConsent,
  sortedCircle,
  usingPrincipal,
} from "./consents";
import { checkConsents } from "./consent-service";
import { isPersonId, loadEntries, loadThing, loadWaiting, lockThing } from "./executor";
import { levelOf } from "./levels";
import { recordAccessEvent } from "./notices";
import { P, parsePrincipal } from "./principals";
import { loadCircle, sendUnclicked } from "./run-circle";
import type {
  AccessPlatformClient,
  AccessRegistry,
  Caller,
  ConsentsCheckAnswer,
  ConsentsCheckBody,
  LocalConsentQuestion,
  Log,
  PendingSources,
  RunInTransaction,
  SqlExecutor,
  StoredLevel,
  ThingRef,
} from "./types";
import { consentSave, containerOf, mayChangeList, noteFreeSlots, recordConsentChanges, refusedByProduct, writeAccess } from "./write";

const PAGE = 100;
const RANK: Readonly<Record<StoredLevel, number>> = { see: 1, use: 2, change: 3 };

export interface RecheckPendingInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  sources: PendingSources;
  /** For the circle of a capability that waits as an entry (12.3). Without it such an entry keeps waiting. */
  platform?: Pick<AccessPlatformClient, "checkPrincipals">;
  /** Only this thing: for the dialog, which looks again when it opens. */
  only?: ThingRef;
  now?: () => Date;
  log: Log;
}
export interface RecheckPendingResult {
  released: number;
  declined: number;
  waiting: number;
}

interface Waiting {
  ref: ThingRef;
  principal: string;
  level: StoredLevel;
  askedBy: string;
  askedAt: Date;
}
type Verdict = "covered" | "declined" | "waiting";

/** The package's own answer for used things of the same product (24b.1). `null` = none. */
export async function checkConsentLocally(
  tx: SqlExecutor,
  registry: AccessRegistry,
  question: LocalConsentQuestion,
): Promise<ConsentsCheckAnswer | null> {
  const checked = await checkConsents(tx, registry, { ...question, callingProduct: registry.productKey });
  return checked.ok ? checked.answer : null;
}

async function page(tx: SqlExecutor, after: readonly string[] | null, only: ThingRef | undefined): Promise<Waiting[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (after !== null) {
    params.push(...after);
    where.push("(organisation_id::text, object_type, object_id, principal) > ($1, $2, $3, $4)");
  }
  if (only !== undefined) {
    const from = params.push(only.organisationId, only.type, only.id) - 2;
    where.push(`organisation_id = $${from} AND object_type = $${from + 1} AND object_id = $${from + 2}`);
  }
  const rows = await tx.query<{
    org: string;
    type: string;
    id: string;
    principal: string;
    level: StoredLevel;
    asked_by: string;
    asked_at: Date | string;
  }>(
    `SELECT organisation_id::text AS org, object_type AS type, object_id AS id, principal, level,
            asked_by::text AS asked_by, asked_at
       FROM access_pending_entries ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
      ORDER BY organisation_id::text, object_type, object_id, principal LIMIT ${PAGE}`,
    params,
  );
  return rows.map((row) => ({
    ref: { type: row.type, id: row.id, organisationId: row.org },
    principal: row.principal,
    level: row.level,
    askedBy: row.asked_by,
    askedAt: new Date(row.asked_at),
  }));
}

/** What the answers say about ONE principal. A single open point keeps it waiting, a new no ends it. */
function judge(answers: readonly ConsentsCheckAnswer[], entry: Waiting): Verdict {
  const open = answers
    .flatMap((answer) => answer.items)
    .filter((item) => item.status !== "covered" && item.principals.includes(entry.principal));
  const no = open.some(
    ({ status, declinedAt }) =>
      status === "declined" && declinedAt !== undefined && Date.parse(declinedAt) >= entry.askedAt.getTime(),
  );
  return no ? "declined" : open.length > 0 ? "waiting" : "covered";
}

/** Does the person who asked still stand behind it? A share in his name needs that he may change the list now. */
async function mayShare(tx: SqlExecutor, registry: AccessRegistry, ref: ThingRef, asker: Caller): Promise<boolean> {
  const found = await loadThing(tx, registry, ref);
  const type = registry.types[ref.type];
  if (found === null || type === undefined) return false;
  return mayChangeList(type, levelOf(found.thing, ref.organisationId, asker, found.parent));
}

async function verdictOf(input: RecheckPendingInput, entry: Waiting, asker: Caller): Promise<Verdict> {
  const { registry, sources } = input;
  const { ref } = entry;
  const type = registry.types[ref.type];
  // Without the hook nobody knows what the thing works with, so nobody can say that all agreed.
  if (type?.usedThings === undefined) return "waiting";
  const hook = type.usedThings;
  const local = await input.transaction(async (tx) => {
    if (!(await mayShare(tx, registry, ref, asker))) return null;
    const used = await hook(tx, ref);
    const body = (product: string): ConsentsCheckBody => ({
      usedBy: usingPrincipal(registry, ref.type, ref.id),
      circle: [entry.principal],
      actorUserId: entry.askedBy,
      refs: used
        .filter((item) => item.product === product)
        .map((item) => ({ type: item.type, id: item.id, slot: item.slot })),
    });
    const others = [...new Set(used.map((item) => item.product))].filter((name) => name !== registry.productKey);
    const mine = body(registry.productKey);
    if ((mine.refs ?? []).length === 0) return { own: null, others: others.map((name) => ({ name, body: body(name) })) };
    const question: LocalConsentQuestion = { organisationId: ref.organisationId, actor: asker, body: mine, builtIn: true };
    const own =
      sources.checkConsentLocally === undefined
        ? await checkConsentLocally(tx, registry, question)
        : await sources.checkConsentLocally(tx, question);
    if (own === null) return null;
    return { own, others: others.map((name) => ({ name, body: body(name) })) };
  });
  if (local === null) return "waiting";
  const answers = local.own === null ? [] : [local.own];
  for (const { name, body } of local.others) {
    const answer = await sources.products?.checkConsents(name, ref.organisationId, body);
    if (answer === undefined || !answer.ok) return "waiting";
    // A slot the other product left out is a slot nobody answered for.
    const answered = (slot: { type: string; id: string; slot: string }): boolean =>
      answer.answer.items.some((item) => item.ref.type === slot.type && item.ref.id === slot.id && item.slot === slot.slot);
    if (!(body.refs ?? []).every(answered)) return "waiting";
    answers.push(answer.answer);
  }
  return judge(answers, entry);
}

/** The row as it was judged, on the locked thing. Somebody may have asked again, or taken it back. */
async function stillThere(tx: SqlExecutor, entry: Waiting): Promise<boolean> {
  return (await loadWaiting(tx, entry.ref)).some(
    (row) =>
      row.principal === entry.principal &&
      row.level === entry.level &&
      row.askedBy === entry.askedBy &&
      row.askedAt.getTime() === entry.askedAt.getTime(),
  );
}

async function forget(tx: SqlExecutor, entry: Waiting): Promise<void> {
  await tx.query(
    `DELETE FROM access_pending_entries
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND principal = $4 RETURNING 1`,
    [entry.ref.organisationId, entry.ref.type, entry.ref.id, entry.principal],
  );
}

async function release(input: RecheckPendingInput, entry: Waiting, asker: Caller, now: Date): Promise<boolean> {
  const { registry } = input;
  const { ref, principal, level } = entry;
  let circle: string[] | null = null;
  // The only `thing:` that can wait is what the thing lies in. Judged below, on the locked rows.
  const container = parsePrincipal(principal)?.kind === "thing";
  if (parsePrincipal(principal)?.kind === "cap") {
    // Everything it works with agreed. Whether the capability may stand on THIS thing is its own question.
    const checked = await input.platform?.checkPrincipals({
      organisationId: ref.organisationId,
      actorUserId: entry.askedBy,
      principals: [principal],
    });
    const answer = checked?.get(principal);
    if (answer?.ok !== true || answer.circle === undefined) return false;
    circle = sortedCircle([...answer.circle, ...(answer.ownerUserId ? [P.user(answer.ownerUserId)] : [])]);
  } else if (needsEntryConsent(principal) && !container) {
    return false;
  }
  // He joins the circle where nobody had to be asked (24k.5). Said before he comes in: when the
  // other product is silent, he waits for the next round.
  const { products } = input.sources;
  const stands = products === undefined ? null : await loadCircle(input, ref);
  if (products !== undefined && stands !== null) {
    // A timer, not a click: nothing of the sharer's own. Other owners' slots go with their own limits.
    await sendUnclicked({ registry, products, ref, userId: entry.askedBy, log: input.log, ...stands, circle: [...stands.circle, principal] });
  }
  return input.transaction(async (tx) => {
    const locked = await lockThing(tx, registry, ref);
    if (!locked.found || !(await stillThere(tx, entry)) || !(await mayShare(tx, registry, ref, asker))) return false;
    const { thing, parent } = locked.loaded;
    if (container) {
      // Whoever asked agreed as the owner. He has to be it still, and it has to lie there still.
      const offered = containerOf(registry, thing, parent);
      const owns = levelOf(thing, ref.organisationId, asker, parent) === "owner";
      if (parent === null || offered?.principal !== principal || !owns || RANK[level] > RANK[offered.level]) return false;
      circle = circleOf({ ...parent, entries: await loadEntries(tx, parent) });
    } else if (circle !== null) {
      const key = { ref, usedBy: principal, slotOrKind: ENTRY_CONSENT };
      const live = (await loadConsents(tx, ref, key)).find((consent) => consent.givenAt !== null) ?? null;
      const need = consentNeeded({ used: thing, usedParent: parent, usedBy: principal, actor: asker, circle, live, min: "see" });
      if (need.needed) {
        const asked = await askConsent(tx, key, { circle, requestedLevel: level, requestedBy: entry.askedBy, now, registry });
        await recordConsentChanges(consentSave(tx, registry, asker, now), asked.changes);
        await forget(tx, entry);
        return false;
      }
    }
    // It was asked about when it was shared. That is a while ago, and now somebody really comes in.
    // Whoever asked then does not ask now: nobody is there.
    const change = { operation: "patch", wider: true } as const;
    if ((await refusedByProduct({ tx, ref, registry }, change, { narrower: false, caller: null })) !== null) return false;
    const written = await writeAccess(tx, registry, {
      ref,
      caller: { system: true, service: "consent", organisationId: ref.organisationId, actorUserId: entry.askedBy },
      now,
      op: "system",
      set: [{ principal, level }],
      reason: "consent",
      ...(circle === null ? {} : { circles: { [principal]: circle } }),
    });
    if (written.ok) await noteFreeSlots(tx, registry, ref, now);
    return written.ok;
  });
}

async function drop(input: RecheckPendingInput, entry: Waiting, now: Date): Promise<boolean> {
  const { registry } = input;
  const { ref } = entry;
  return input.transaction(async (tx) => {
    const locked = await lockThing(tx, registry, ref);
    if (!locked.found || !(await stillThere(tx, entry))) return false;
    await forget(tx, entry);
    // 16.5 has no word for a waiting entry that goes. This one says the same: no consent, and for whom.
    await recordAccessEvent(tx, ref, {
      action: "access.consent_ended",
      actorUserId: null,
      via: { svc: registry.productKey },
      after: {
        usedBy: usingPrincipal(registry, ref.type, ref.id),
        circle: [entry.principal],
        reason: "declined",
        askedBy: entry.askedBy,
      },
      now,
    });
    return true;
  });
}

/** Once over all waiting entries, or over those of one thing. A failure keeps only its own entry waiting. */
export async function recheckPendingEntries(input: RecheckPendingInput): Promise<RecheckPendingResult> {
  const result: RecheckPendingResult = { released: 0, declined: 0, waiting: 0 };
  const askers = new Map<string, Caller | null>();
  let after: readonly string[] | null = null;
  for (;;) {
    const entries: Waiting[] = await input.transaction((tx) => page(tx, after, input.only));
    for (const entry of entries) {
      let done: "released" | "declined" | "waiting" = "waiting";
      try {
        const key = `${entry.ref.organisationId}\n${entry.askedBy}`;
        if (!askers.has(key)) {
          askers.set(key, isPersonId(entry.askedBy) ? await input.sources.callerOf(entry.ref.organisationId, entry.askedBy) : null);
        }
        const asker = askers.get(key) ?? null;
        if (asker !== null) {
          const now = input.now?.() ?? new Date();
          const verdict = await verdictOf(input, entry, asker);
          if (verdict === "covered" && (await release(input, entry, asker, now))) done = "released";
          if (verdict === "declined" && (await drop(input, entry, now))) done = "declined";
        }
      } catch (error) {
        input.log({
          level: "warn",
          code: "ACCESS_PENDING_CHECK_FAILED",
          message: "A waiting entry could not be checked. It keeps waiting.",
          detail: { type: entry.ref.type, id: entry.ref.id, error: error instanceof Error ? error.name : "unknown" },
        });
      }
      result[done] += 1;
    }
    const last = entries[entries.length - 1];
    if (last === undefined || entries.length < PAGE) return result;
    after = [last.ref.organisationId, last.ref.type, last.ref.id, last.principal];
  }
}

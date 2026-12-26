/**
 * The question that is asked a second time (SPEC-access-core 24x.19, 24y.7): somebody may see a thing,
 * a slow or paid call follows, and in between the list, or the person, may have changed.
 *
 * `levelNow` stands in the transaction that saves, before the save. When it refuses, the result is
 * neither saved nor sent nor shown, and `recordWithheld` writes the line of the protocol in a
 * transaction of its own: the one of the save is rolled back, and a line in it would be gone too.
 */
import { assertInTransaction, lockThing } from "./executor";
import { levelOf, reaches } from "./levels";
import { insertAccessEvent, isEventThing } from "./notices";
import { typeOf } from "./registry";
import {
  AccessUsageError,
  type AccessRegistry,
  type Caller,
  type Level,
  type MinLevel,
  type SqlExecutor,
  type ThingRef,
} from "./types";
import { actorOf } from "./write";

export type LevelNow =
  | { ok: true; level: Level; version: number; listChanged: boolean }
  | { ok: false; status: 404 | 403; code: "NOT_FOUND" | "FORBIDDEN" };

function wrongQuestion(message: string): AccessUsageError {
  return new AccessUsageError("OPERATION_NOT_ALLOWED", message);
}

/** Is `now` the one who asked at the start, asked again? Everything else is a mistake of the product. */
function checkAskedAgain(caller: Caller, now: Caller | null | undefined): void {
  const person = caller.personUserId !== null;
  if (now === undefined) {
    if (person || caller.keyId !== null) {
      throw wrongQuestion("A person or a key stands behind this call. Ask again whether they are still there.");
    }
    return;
  }
  if (now === null) return;
  if (
    now.organisationId !== caller.organisationId ||
    now.personUserId !== caller.personUserId ||
    now.keyId !== caller.keyId
  ) {
    throw wrongQuestion("The second caller is not the person or the key of the first one.");
  }
  if (person && now === caller) throw wrongQuestion("The same caller twice: nobody asked for the person again.");
}

/**
 * The level that still holds, with the thing locked until the transaction ends: nobody can take the
 * right away between this answer and the save. Writes nothing.
 *
 * BOTH callers have to reach `min`, and the lower level is the answer. The first one is old: the
 * person may have left the team. The second one never replaces him: built from the person alone it
 * could carry the admin groups a chat must not have.
 *
 * Whoever sees the thing no more gets a 404, whoever sees it but lost the level a 403.
 */
export async function levelNow(
  tx: SqlExecutor,
  registry: AccessRegistry,
  question: {
    ref: ThingRef;
    /** The caller of the start of the work. */
    caller: Caller;
    /**
     * The same person or the same key asked again, outside the transaction. `null` = gone, frozen or
     * revoked. Missing = neither a person nor a key stands behind the call. For the company key of
     * another product, which nobody here can look up, the same object as `caller`.
     */
    now?: Caller | null;
    min: MinLevel;
    /** `accessVersion` of the thing at the start. */
    seenVersion?: number;
  },
): Promise<LevelNow> {
  const { ref, caller, now, min, seenVersion } = question;
  const gone: LevelNow = { ok: false, status: 404, code: "NOT_FOUND" };
  // The question first: a wrong word or a forgotten person throws, whatever the thing says.
  reaches(null, min);
  typeOf(registry, ref.type);
  checkAskedAgain(caller, now);
  if (now === null) return gone;
  // Without one, the lock ends with its own statement and protects nothing.
  await assertInTransaction(tx);

  let locked = await lockThing(tx, registry, ref);
  // Moved between the two locks. Its row is locked by now, so the second look finds it where it lies.
  if (!locked.found && locked.reason === "moved") locked = await lockThing(tx, registry, ref);
  if (!locked.found) return gone;
  const { thing, parent } = locked.loaded;

  let level = levelOf(thing, ref.organisationId, caller, parent);
  if (now !== undefined && level !== null) {
    const second = levelOf(thing, ref.organisationId, now, parent);
    if (second === null || !reaches(second, level === "owner" ? "own" : level)) level = second;
  }
  if (level === null) return gone;
  if (!reaches(level, min)) return { ok: false, status: 403, code: "FORBIDDEN" };
  const version = thing.accessVersion;
  return { ok: true, level, version, listChanged: seenVersion !== undefined && seenVersion !== version };
}

const WORD = /^[a-z_]{2,40}$/;

/**
 * The line of a result nobody got: one event `access.result_withheld`, in a transaction of its own
 * after the refusal. `what` is one word for the kind of the result, like `summary`: never its text,
 * never a title. Who it was comes from the verified caller of the start. Nobody gets a message.
 *
 * When it throws, the refusal stays as it is and the product writes an error into its log.
 */
export async function recordWithheld(
  tx: SqlExecutor,
  registry: AccessRegistry,
  event: { ref: ThingRef; caller: Caller; what: string; now?: Date },
): Promise<string> {
  const { ref, caller, what, now } = event;
  typeOf(registry, ref.type);
  if (typeof what !== "string" || !WORD.test(what)) {
    throw wrongQuestion("What was withheld is one word (^[a-z_]{2,40}$), never a part of the result.");
  }
  if (!isEventThing(ref)) {
    throw wrongQuestion("The platform takes no such id of a thing (^[a-z0-9_-]{1,128}$).");
  }
  if (caller.organisationId !== ref.organisationId) {
    throw wrongQuestion("The line belongs into the protocol of the caller's own organisation.");
  }
  const { personUserId, via, keyId } = actorOf(registry, caller);
  return insertAccessEvent(tx, ref, {
    action: "access.result_withheld",
    actorUserId: personUserId,
    via,
    keyId,
    after: { what },
    ...(now === undefined ? {} : { now }),
  });
}

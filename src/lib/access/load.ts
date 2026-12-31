import "server-only";

import type { Prisma } from "@prisma/client";

import { withAccessTx } from "@/lib/access/executor";
import { accessChanged } from "@/lib/access/loop";
import { assertWritesOpen } from "@/lib/access/maintenance";
import { askedAgain } from "@/lib/access/people";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import type { Actor } from "@/lib/actor";
import {
  can,
  levelNow,
  levelOf,
  loadThing,
  recordWithheld,
  type Caller,
  type Level,
  type LevelNow,
  type LoadedThing,
  type MinLevel,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

/**
 * Loads one thing with the thing it lies in, and says what the caller may do.
 * The only way a service of this Lab comes to a level: the parent cannot be
 * forgotten, and the organisation is the caller's own.
 */
export interface OpenedThing extends LoadedThing {
  level: Level;
}

/**
 * `null` = the caller sees nothing: no such id, another organisation, trash, a
 * lock, or no entry. All of them alike. A page shows its locked page then, and
 * that one asks `GET /api/access/<type>/<id>` whether the way here proves
 * anything; nothing is decided or hinted at here.
 */
export async function openThing(
  sql: SqlExecutor,
  caller: Caller,
  type: AccessType,
  id: string,
): Promise<OpenedThing | null> {
  const loaded = await loadThing(sql, accessRegistry, {
    type,
    id,
    organisationId: caller.organisationId,
  });
  if (loaded === null) return null;
  const level = levelOf(
    loaded.thing,
    caller.organisationId,
    caller,
    loaded.parent,
  );
  return level === null ? null : { ...loaded, level };
}

/** Like `openThing`, for a service: 404 when the caller does not see it, 403 when his level is too low. */
export async function requireThing(
  sql: SqlExecutor,
  caller: Caller,
  type: AccessType,
  id: string,
  min: MinLevel,
): Promise<OpenedThing> {
  const opened = await openThing(sql, caller, type, id);
  if (opened === null) throw new ServiceError("not_found", "Not found.");
  if (!can(opened.thing, caller.organisationId, caller, min, opened.parent)) {
    throw new ServiceError("forbidden", `This needs the level "${min}" on it.`);
  }
  return opened;
}

/* ---------------------------------------------------- after a slow or paid call */

export interface IfStillOptions {
  /** The caller came with a token of the platform: `cameByToken(actor)`. Its key id is not one of this Lab. */
  fromToken?: boolean;
  /** One word for the line of the protocol, like `summary`: never a part of the result. */
  what?: string;
  /** Everything else whose content went into the call. Judged like the first, in the same transaction. */
  also?: readonly { type: AccessType; id: string; min: MinLevel }[];
}

export interface SaveIfStillOptions extends IfStillOptions {
  /** `accessVersion` of the thing at the start; `listChanged` tells whether its list was touched since. */
  seenVersion?: number;
}

type Work<T> = (
  sql: SqlExecutor,
  now: { level: Level; listChanged: boolean },
  tx: Prisma.TransactionClient,
) => Promise<T>;

/** For `fromToken`: a token of another product, or a Beyondles key, which this Lab exchanges for one. */
export function cameByToken(
  actor: Pick<Actor, "door" | "credentialId">,
): boolean {
  return actor.door === "on-behalf" || actor.credentialId.startsWith("bk:");
}

/**
 * After a slow or paid call, before its result is saved or sent (Dev #453,
 * contract 24x.19 and 24y.7). In between somebody may have been taken off the
 * list, or have left. One function, so that no half of it is forgotten:
 *
 * 1. Outside every transaction: is the person still here, is the key still
 *    alive, and are the writes still open?
 * 2. In one transaction, with the things locked: does the caller of the start
 *    still reach `min`, and does he as he is now? Both have to, for the thing
 *    and for everything in `also`.
 * 3. Then `work`, in the same transaction. To send something, take the decision
 *    and write "is being sent" there, and send after this function returned.
 *
 * Who sees the thing no more gets a 404, who lost the level a 403, and the
 * protocol of the thing gets one line without a title. Nobody can tell, or the
 * writes closed meanwhile: 503. In every case `work` did not run.
 */
export function saveIfStill<T>(
  caller: Caller,
  type: AccessType,
  id: string,
  min: MinLevel,
  work: Work<T>,
  options: SaveIfStillOptions = {},
): Promise<T> {
  return ifStill(caller, { type, id, min }, work, options, assertWritesOpen);
}

/**
 * The same before an answer that is stored nowhere is shown. Reading goes on
 * while the writes are closed, so the pause is not asked. It takes the finished
 * answer and no function: nothing can be written here, and the pause check
 * (tests/support/pause-check.ts) does not take it for a guard.
 */
export function showIfStill<T>(
  caller: Caller,
  type: AccessType,
  id: string,
  min: MinLevel,
  answer: T,
  options: IfStillOptions = {},
): Promise<T> {
  return ifStill(caller, { type, id, min }, async () => answer, options);
}

async function ifStill<T>(
  caller: Caller,
  thing: { type: AccessType; id: string; min: MinLevel },
  work: Work<T>,
  options: SaveIfStillOptions,
  writesOpen?: (organisationId: string) => Promise<void>,
): Promise<T> {
  const { organisationId } = caller;
  const now = await askedAgain(caller, options.fromToken === true);
  await writesOpen?.(organisationId);

  const asked = [thing, ...(options.also ?? [])].map((one, index) => ({
    ref: { type: one.type, id: one.id, organisationId },
    min: one.min,
    seenVersion: index === 0 ? options.seenVersion : undefined,
  }));
  let refusal: ServiceError | null = null;
  try {
    return await withAccessTx(async (sql, tx) => {
      const judge = (question: {
        ref: ThingRef;
        min: MinLevel;
        seenVersion?: number;
      }) => levelNow(sql, accessRegistry, { ...question, caller, now });
      const containers = await containersOf(
        sql,
        asked.map((one) => one.ref),
      );
      // Only for the lock. What the answer says about a container alone is not asked here.
      for (const ref of containers) await judge({ ref, min: "see" });

      const answers = new Map<object, LevelNow>();
      for (const one of [...asked].sort((a, b) => lockOrder(a.ref, b.ref)))
        answers.set(one, await judge(one));

      const main = answers.get(asked[0]);
      const refused = [...answers.values()].flatMap((one) =>
        one.ok ? [] : [one.status],
      );
      if (!main?.ok || refused.length > 0) {
        // Which of the things was the reason is said nowhere.
        refusal = refused.includes(404)
          ? new ServiceError("not_found", "Not found.")
          : new ServiceError(
              "forbidden",
              "Your access changed in the meantime and is not enough for this any more.",
            );
        throw refusal;
      }
      return work(
        sql,
        { level: main.level, listChanged: main.listChanged },
        tx,
      );
    });
  } catch (error) {
    if (refusal !== null && error === refusal)
      await noteWithheld(asked[0].ref, caller, options.what ?? "result");
    throw error;
  }
}

const isContained = ({ type }: ThingRef): boolean =>
  accessRegistry.types[type]?.parent !== undefined;

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Containers first, then by type and id: two calls never wait for each other crosswise. */
function lockOrder(a: ThingRef, b: ThingRef): number {
  return (
    Number(isContained(a)) - Number(isContained(b)) ||
    byName(a.type, b.type) ||
    byName(a.id, b.id)
  );
}

/**
 * With several things: the containers of the contained ones, to be locked before
 * the first part of any. One thing alone is locked in the right order anyway.
 */
async function containersOf(
  sql: SqlExecutor,
  refs: readonly ThingRef[],
): Promise<ThingRef[]> {
  if (refs.length < 2) return [];
  const found = new Map<string, ThingRef>();
  for (const ref of refs) {
    if (!isContained(ref)) {
      found.set(`${ref.type}/${ref.id}`, ref);
      continue;
    }
    const parent = (await loadThing(sql, accessRegistry, ref))?.parent;
    if (parent)
      found.set(`${parent.type}/${parent.id}`, {
        type: parent.type,
        id: parent.id,
        organisationId: ref.organisationId,
      });
  }
  return [...found.values()].sort(lockOrder);
}

/** In a transaction of its own: that of the save is rolled back. When it fails, the refusal stays as it is. */
async function noteWithheld(
  ref: ThingRef,
  caller: Caller,
  what: string,
): Promise<void> {
  try {
    await withAccessTx((sql) =>
      recordWithheld(sql, accessRegistry, { ref, caller, what }),
    );
    accessChanged();
  } catch (error) {
    console.error(
      `[access] WITHHELD_NOT_RECORDED A result was withheld, and the protocol has no line about it. type=${ref.type} id=${ref.id}`,
      error,
    );
  }
}

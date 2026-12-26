import "server-only";

import { randomUUID } from "node:crypto";

import { withAccessTx } from "@/lib/access/executor";
import { endedByPause } from "@/lib/access/jobs-wait";
import { assertWritesOpen } from "@/lib/access/maintenance";
import {
  accessRegistry,
  SHARED_BEFORE_THE_LISTS,
  type AccessType,
} from "@/lib/access/registry";
import { db } from "@/lib/db";
import {
  eraseThing,
  fromPrisma,
  hasOutsideErase,
  writeAccess,
  type AccessProductClient,
  type Log,
  type SqlExecutor,
  type SystemCaller,
} from "@/lib/platform-client/core/access-list";

export interface HandOver {
  organisationId: string;
  type: AccessType;
  fromUserId: string;
  toUserId: string;
  /**
   * Only what was ever shared, and what has to stay although nobody else ever saw it (contract
   * 24z.3). Everything else is erased with the person, not handed on.
   */
  everSharedOnly?: boolean;
  /** With `everSharedOnly`: the same as for `eraseNeverShared`. */
  soleUses?: readonly string[];
  /** Only these of them. For `settleInBatches`. */
  only?: readonly string[];
  now?: Date;
}

type Whose = { organisationId: string; type: AccessType; userId: string };

const typesInside = (type: AccessType): AccessType[] =>
  (Object.keys(accessRegistry.types) as AccessType[]).filter(
    (name) => accessRegistry.types[name].parent?.type === type,
  );

/**
 * SQL: did anybody but the person `$2` ever see the row `at` of this type?
 * What lies inside counts: a section that was shared, or that somebody else
 * owns or manages, would be erased together with the thing around it.
 */
function everShared(type: AccessType, at = "t"): string {
  const { firstSharedAt } = accessRegistry.types[type].columns;
  const before = SHARED_BEFORE_THE_LISTS[type];
  const inside = typesInside(type).map((name) => {
    const { table, columns, parent } = accessRegistry.types[name];
    const part = `${at}p`;
    return `EXISTS (SELECT 1 FROM "${table}" ${part} WHERE ${part}."${parent?.column}" = ${at}.id
      AND (${part}."${columns.managedBy}" IS NOT NULL OR lower(${part}."${columns.ownerUserId}") <> $2 OR ${everShared(name, part)}))`;
  });
  return `(${[
    `${at}."${firstSharedAt}" IS NOT NULL`,
    ...(before === undefined ? [] : [`${at}.${before}`]),
    ...inside,
  ].join(" OR ")})`;
}

/**
 * SQL: the same question for a thing on its own, so also about what it lies
 * in. A section that follows its note is seen by whoever sees the note, and its
 * own row says nothing about that: `firstSharedAt` stays empty when the note is
 * shared later. When it leaves the note, or gets a list of its own, the shared
 * package stamps the row if anybody else could see it there (contract 24u.2);
 * migration 0006 did that for the ones that left before the package did.
 */
function seenByOthers(type: AccessType, at = "t"): string {
  return `(${everShared(type, at)} OR ${seenThroughParent(type, at)})`;
}

function seenThroughParent(type: AccessType, at: string): string {
  const { columns, parent } = accessRegistry.types[type];
  if (parent === undefined) return "false";
  const name = parent.type as AccessType;
  const around = accessRegistry.types[name];
  const above = `${at}a`;
  const before = SHARED_BEFORE_THE_LISTS[name];
  // Not what else lies in the parent: a section somebody reads does not open the one beside it.
  const seen = [
    `${above}."${around.columns.firstSharedAt}" IS NOT NULL`,
    ...(before === undefined ? [] : [`${above}.${before}`]),
    `lower(${above}."${around.columns.ownerUserId}") IS DISTINCT FROM $2`,
    seenThroughParent(name, above),
  ].join(" OR ");
  return `(${at}."${columns.inherits}" AND EXISTS (SELECT 1 FROM "${around.table}" ${above}
      WHERE ${above}.id = ${at}."${parent.column}" AND (${seen})))`;
}

/** SQL: the row is one of `$3`. */
const AMONG = `AND t.id::text = ANY($3::text[])`;

/**
 * The things of a person that nobody else ever saw, with nothing in or around it that concerns
 * somebody else. `only`: of these.
 */
export async function neverShared(
  sql: SqlExecutor,
  { organisationId, type, userId }: Whose,
  only?: readonly string[],
): Promise<string[]> {
  const rows = await sql.query<{ id: string }>(
    `SELECT t.id FROM "${accessRegistry.types[type].table}" t
      WHERE lower(t."organisationId") = $1 AND lower(t."ownerUserId") = $2 ${only ? AMONG : ""} AND NOT ${seenByOthers(type)} ORDER BY t.id`,
    [
      organisationId.toLowerCase(),
      userId.toLowerCase(),
      ...(only ? [only] : []),
    ],
  );
  return rows.map((row) => row.id);
}

/** For the package: who else can use them was asked before the transaction, and this is what came back. */
const answering = (soleUses: readonly string[]) =>
  ({
    thingsSummary: async (
      _product: string,
      _organisationId: string,
      { usedBy = [] }: { usedBy?: string[] },
    ) => ({
      items: usedBy.map((one) => ({
        usedBy: one,
        othersCanUse: !soleUses.includes(one),
      })),
    }),
  }) as unknown as AccessProductClient;

const erasing = ({ organisationId, type, userId }: Whose, id: string) => {
  const org = organisationId.toLowerCase();
  return {
    ref: { type, id, organisationId: org },
    caller: {
      system: true,
      organisationId: org,
      service: "person-deletion",
    } satisfies SystemCaller,
    reason: "person-erased" as const,
    userId: userId.toLowerCase(),
  };
};

/** Carries the first answer out of `eraseThing`, before anything outside is touched. */
class Asked extends Error {
  constructor(readonly answer: object) {
    super("asked");
  }
}

/** SQL: a parent's id as a parameter, in the type of its column. */
const idOf = (type: AccessType, at: string): string =>
  accessRegistry.types[type].idType === "uuid" ? `${at}::uuid` : at;

/**
 * Refusals that say something is wrong with the container, not that it stays.
 * Its parts must not go before somebody has looked.
 */
const NOBODY_MAY_GUESS = [
  "FACTS_MISSING",
  "RETENTION_MISSING",
  "WAS_SHARED",
  "NOT_THE_PERSONS",
];

/**
 * Does the package keep this thing, although nobody else ever saw it (contract
 * 18.1, 24z.3)? The law wants it, it holds data of outsiders, something is
 * planned with it, something others can use works with it, or nobody knows its
 * history. The rule stands in the package only, so it is asked to erase, in a
 * savepoint that is always taken back.
 *
 * `forItsParts`: the question is about what follows the list of this thing. A
 * part beside them that others saw hands the thing to the successor before the
 * package looks at any of those reasons, so for the length of the question no
 * part was ever shared.
 */
async function mustStay(
  sql: SqlExecutor,
  whose: Whose,
  id: string,
  soleUses: readonly string[],
  { forItsParts = false } = {},
): Promise<boolean> {
  await sql.query("SAVEPOINT person_erased", []);
  try {
    if (forItsParts)
      for (const name of typesInside(whose.type)) {
        const { table, columns, parent } = accessRegistry.types[name];
        const [owner, manager] = [columns.ownerUserId, columns.managedBy];
        await sql.query(
          `UPDATE "${table}" SET "${columns.firstSharedAt}" = NULL, "${manager}" = NULL,
                  "${owner}" = CASE WHEN "${owner}" IS NULL AND "${manager}" IS NULL THEN NULL ELSE $2 END
            WHERE "${parent?.column}" = ${idOf(whose.type, "$1")}
              AND ("${columns.firstSharedAt}" IS NOT NULL OR "${manager}" IS NOT NULL OR lower("${owner}") <> $2) RETURNING 1`,
          [id, whose.userId.toLowerCase()],
        );
      }
    await eraseThing({
      ...erasing(whose, id),
      registry: accessRegistry,
      products: answering(soleUses),
      transaction: async (work) => {
        const answer = await work(sql);
        if (
          typeof answer === "object" &&
          answer !== null &&
          ("ok" in answer || "outside" in answer)
        )
          throw new Asked(answer);
        return answer;
      },
      log: () => undefined,
    });
    throw new Error("The package erased without asking first.");
  } catch (error) {
    if (!(error instanceof Asked)) throw error;
    const code = "code" in error.answer ? String(error.answer.code) : null;
    if (forItsParts && code !== null && NOBODY_MAY_GUESS.includes(code))
      throw new Error(
        `Erasing what lies in a ${whose.type} was refused: ${code}`,
      );
    return code === "MUST_KEEP";
  } finally {
    await sql.query("ROLLBACK TO SAVEPOINT person_erased", []);
    await sql.query("RELEASE SAVEPOINT person_erased", []);
  }
}

/**
 * Which of these are the person's own outside account (a sign-in, a mailbox)?
 * Never handed over while nobody else could use it (contract 18.1).
 */
async function personalAmong(
  sql: SqlExecutor,
  type: AccessType,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  const facts = await accessRegistry.types[type].offboardingFacts?.(sql, ids);
  return new Set(ids.filter((id) => facts?.get(id)?.personal === true));
}

/**
 * Of these never shared things those that follow the list of a container which
 * has to stay: the text of a kept note is in its sections, also when the note
 * goes to the successor because of another section. Where nothing demands that
 * the container stays, what only the person saw in it goes with the person. So
 * does his own outside account in any case. A part with a list of its own is
 * judged on its own.
 */
async function stayInside(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
  soleUses: readonly string[],
): Promise<ReadonlySet<string>> {
  const { table, columns, parent } = accessRegistry.types[whose.type];
  const staying = new Set<string>();
  if (parent === undefined || ids.length === 0) return staying;
  const rows = await sql.query<{ id: string; container: string }>(
    `SELECT id, "${parent.column}" AS container FROM "${table}"
      WHERE id::text = ANY($1::text[]) AND "${columns.inherits}" AND "${parent.column}" IS NOT NULL`,
    [ids],
  );
  const around = { ...whose, type: parent.type as AccessType };
  const personal = await personalAmong(
    sql,
    whose.type,
    rows.map(({ id }) => id),
  );
  const answers = new Map<string, boolean>();
  for (const { id, container } of rows) {
    if (personal.has(id)) continue;
    const stays =
      answers.get(container) ??
      (await mustStay(sql, around, container, soleUses, { forItsParts: true }));
    answers.set(container, stays);
    if (stays) staying.add(id);
  }
  return staying;
}

/**
 * Erases exactly those through the shared package, inside the caller's
 * transaction, so the hook `onPurge` runs for each and for what lies inside.
 * Answers how many.
 *
 * What has to stay (`mustStay`) is left where it is, and `handOver` with
 * `everSharedOnly` takes it right after. Every other refusal throws: the
 * deletion of a person happens as a whole, or not at all.
 *
 * `soleUses`: from `askSoleUses`, before the transaction. Without it whatever
 * another product works with stays.
 */
export async function eraseNeverShared(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: readonly string[] = [],
): Promise<number> {
  return (await eraseAmong(sql, whose, soleUses)).erased;
}

/** `only`: of these. `kept`: what has to stay of them. */
async function eraseAmong(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: readonly string[],
  only?: readonly string[],
): Promise<{ erased: number; kept: string[] }> {
  const { type } = whose;
  const ids = await neverShared(sql, whose, only);
  const inside = await stayInside(sql, whose, ids, soleUses);
  const kept: string[] = [];
  let erased = 0;
  for (const id of ids) {
    if (inside.has(id)) {
      kept.push(id);
      continue;
    }
    if (hasOutsideErase(accessRegistry, type)) {
      // `eraseOutsideFirst` took everything else. This one came up since.
      if (await mustStay(sql, whose, id, soleUses)) {
        kept.push(id);
        continue;
      }
      throw new Error(`Erasing a ${type} was refused: OUTSIDE_FIRST`);
    }
    const result = await writeAccess(sql, accessRegistry, {
      ...erasing(whose, id),
      op: "purge",
      soleUses,
    });
    if (result.ok) erased += 1;
    else if (result.code === "MUST_KEEP") kept.push(id);
    else throw new Error(`Erasing a ${type} was refused: ${result.code}`);
  }
  return { erased, kept };
}

/** As long as this one thing waits for what lies outside. */
const ONE_OUTSIDE_MS = 20_000;
/** As long as this all of them together, where the caller says nothing else (`until`). */
const ALL_OUTSIDE_MS = 60_000;
/** Things in one transaction, where they do not all go in one. */
const BATCH = 25;

const inBatches = (ids: readonly string[]): string[][] =>
  Array.from({ length: Math.ceil(ids.length / BATCH) }, (_, at) =>
    ids.slice(at * BATCH, (at + 1) * BATCH),
  );

export interface Settled {
  type: AccessType;
  erased: number;
  handedOver: number;
}

/** Sums up what was committed, by type. */
class Tally {
  private readonly byType = new Map<AccessType, Settled>();

  add(lines: readonly Settled[]): void {
    for (const { type, erased, handedOver } of lines) {
      const sum = this.byType.get(type) ?? { type, erased: 0, handedOver: 0 };
      sum.erased += erased;
      sum.handedOver += handedOver;
      this.byType.set(type, sum);
    }
  }

  get lines(): Settled[] {
    return [...this.byType.values()].filter(
      (one) => one.erased + one.handedOver > 0,
    );
  }
}

/**
 * One small transaction of its own. Not `withAccessTx`: The Brain would be waited for after every one.
 * The marks stand all the same, and the deletion asks about them at its end.
 */
async function inOneStep<T>(
  organisationId: string,
  work: (sql: SqlExecutor) => Promise<T>,
): Promise<T> {
  await assertWritesOpen(organisationId);
  return db.$transaction((tx) => work(fromPrisma(tx)), {
    maxWait: 10_000,
    timeout: 30_000,
  });
}

export interface ErasedOutside {
  /** Gone for good, whatever happens to the rest of the deletion. */
  erased: number;
  /** Only with `toUserId`: what went along with it, for good too. */
  settled: Settled[];
  /** Why the others are still there, one code each. Not empty = the deletion of the person is not done. */
  open: string[];
}

/**
 * Only for a type with a step outside (`outsideErase`), or that contains one:
 * its things are erased one by one BEFORE the transaction of the deletion opens
 * (contract 24y.5). The step can only delay. Whoever calls this opens that
 * transaction only when `open` is empty.
 *
 * `until`: the end of the time for ALL types, in milliseconds since 1970. The
 * caller sets it once, or every type gets the whole time again.
 *
 * `toUserId`: for a person with very many things. What has to stay goes to him
 * in small steps as soon as it is found, or every run would ask all of it again
 * and never come to an end. Without it, it waits for the transaction.
 */
export async function eraseOutsideFirst(
  whose: Whose,
  {
    soleUses = [],
    log,
    until = Date.now() + ALL_OUTSIDE_MS,
    toUserId,
  }: {
    soleUses?: readonly string[];
    log: Log;
    until?: number;
    toUserId?: string;
  },
): Promise<ErasedOutside> {
  const tally = new Tally();
  let erased = 0;
  const open: string[] = [];
  const answer = (): ErasedOutside => ({ erased, settled: tally.lines, open });
  if (!hasOutsideErase(accessRegistry, whose.type)) return answer();
  // All that has to stay, and what of it is still to be handed over.
  const stay = new Set<string>();
  let waiting: string[] = [];
  const passOn = async () => {
    if (toUserId === undefined || waiting.length === 0) return;
    const done = await inOneStep(whose.organisationId, (sql) =>
      passOnKept(sql, whose, { toUserId, kept: waiting, soleUses, stay }),
    );
    tally.add(done.settled);
    waiting = done.waiting;
  };
  const all = await withAccessTx(async (sql) =>
    accountsFirst(sql, whose.type, await neverShared(sql, whose)),
  );
  for (const batch of inBatches(all)) {
    let at: string | null = null;
    let late = false;
    try {
      // Which of them stay is asked in portions: a person may have thousands.
      let asked: { his: string[]; inside: ReadonlySet<string> } | null = null;
      for (const id of batch) {
        const left = until - Date.now();
        if (left <= 0) {
          late = true;
          break;
        }
        at = id;
        // Asked anew: what follows a note that went to the successor is not only his any more.
        asked ??= await withAccessTx(async (sql) => {
          const his = await neverShared(sql, whose, batch);
          return { his, inside: await stayInside(sql, whose, his, soleUses) };
        });
        if (!asked.his.includes(id)) continue;
        let kept = asked.inside.has(id);
        if (!kept) {
          const result = await eraseThing({
            ...erasing(whose, id),
            registry: accessRegistry,
            products: answering(soleUses),
            waitMs: Math.min(left, ONE_OUTSIDE_MS),
            transaction: async (work) => {
              await assertWritesOpen(whose.organisationId);
              return withAccessTx((sql) => work(sql));
            },
            log,
          });
          if (result.ok) erased += 1;
          else if (result.code === "MUST_KEEP") kept = true;
          else open.push(result.code);
        }
        if (kept) {
          stay.add(id);
          waiting.push(id);
        }
      }
      // Also when the time is up, or what was asked is lost.
      await passOn();
    } catch (error) {
      // What went before is gone for good, so the caller has to hear the number.
      open.push(endedByPause(error) ? "PAUSED" : "FAILED");
      log({
        level: "error",
        code: "ACCESS_ERASE_FAILED",
        message:
          "A thing of a person who is erased could not be erased. The platform asks again.",
        detail: {
          type: whose.type,
          id: at,
          error: error instanceof Error ? error.name : "unknown",
        },
      });
      return answer();
    }
    if (late) {
      open.push("NOT_ASKED");
      return answer();
    }
  }
  return answer();
}

/** His own outside accounts in front: a container that stays waits until they are gone. */
async function accountsFirst(
  sql: SqlExecutor,
  type: AccessType,
  ids: readonly string[],
): Promise<string[]> {
  if (accessRegistry.types[type].parent === undefined) return [...ids];
  const personal = await personalAmong(sql, type, ids);
  return [
    ...ids.filter((id) => personal.has(id)),
    ...ids.filter((id) => !personal.has(id)),
  ];
}

/**
 * Hands over at once what was just found to have to stay, inside the caller's
 * transaction. If it lies in a container of the same person, that one stays too
 * (the package never erases a container without its parts) and goes first: from
 * then on the other parts follow the successor.
 *
 * The person's private accounts in a container are erased before it moves. Only
 * one that needs its step outside first cannot go here: then the container and
 * its parts come back as `waiting`. `stay`: known to have to stay, so nothing
 * waits for them.
 */
async function passOnKept(
  sql: SqlExecutor,
  whose: Whose,
  {
    toUserId,
    kept,
    soleUses,
    stay,
  }: {
    toUserId: string;
    kept: readonly string[];
    soleUses: readonly string[];
    stay: ReadonlySet<string>;
  },
): Promise<{ settled: Settled[]; waiting: string[] }> {
  const tally = new Tally();
  if (kept.length === 0) return { settled: [], waiting: [] };
  const { table, parent } = accessRegistry.types[whose.type];
  const around =
    parent === undefined ? null : { ...whose, type: parent.type as AccessType };
  const containerOf = new Map<string, string>();
  if (parent !== undefined && around !== null)
    for (const { id, container } of await sql.query<{
      id: string;
      container: string;
    }>(
      `SELECT t.id::text AS id, a.id::text AS container
         FROM "${table}" t JOIN "${accessRegistry.types[around.type].table}" a ON a.id = t."${parent.column}"
        WHERE t.id::text = ANY($1::text[]) AND lower(a."organisationId") = $2 AND lower(a."ownerUserId") = $3`,
      [kept, whose.organisationId.toLowerCase(), whose.userId.toLowerCase()],
    ))
      containerOf.set(id, container);

  const blocked = new Set<string>();
  const makeRoom = async (of: Whose, ids: readonly string[]) => {
    for (const { type, id, container } of await accountsIn(sql, of, ids)) {
      if (stay.has(id)) continue;
      if (hasOutsideErase(accessRegistry, type)) {
        blocked.add(container);
        continue;
      }
      const { erased } = await eraseAmong(sql, { ...whose, type }, soleUses, [
        id,
      ]);
      tally.add([{ type, erased, handedOver: 0 }]);
    }
  };
  if (around !== null)
    await makeRoom(around, [...new Set(containerOf.values())]);
  await makeRoom(whose, kept);

  const held = (id: string) =>
    blocked.has(id) || blocked.has(containerOf.get(id) ?? "");
  const move = {
    organisationId: whose.organisationId,
    fromUserId: whose.userId,
    toUserId,
    everSharedOnly: true,
    soleUses,
  };
  const containers = [...new Set(containerOf.values())].filter(
    (id) => !blocked.has(id),
  );
  if (around !== null && containers.length > 0) {
    const handedOver = await handOver(sql, {
      ...move,
      type: around.type,
      only: containers,
    });
    tally.add([{ type: around.type, erased: 0, handedOver }]);
  }
  const going = kept.filter((id) => !held(id));
  await inOneSpelling(sql, whose);
  const handedOver = await transfer(sql, { ...move, type: whose.type }, going);
  tally.add([{ type: whose.type, erased: 0, handedOver }]);
  return { settled: tally.lines, waiting: kept.filter(held) };
}

/** What `eraseNeverShared` leaves: nobody else ever saw it, and it has to stay all the same. */
async function keptAlthoughPrivate(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: readonly string[],
  only?: readonly string[],
): Promise<string[]> {
  const ids = await neverShared(sql, whose, only);
  const inside = await stayInside(sql, whose, ids, soleUses);
  const kept: string[] = [];
  for (const id of ids)
    if (inside.has(id) || (await mustStay(sql, whose, id, soleUses)))
      kept.push(id);
  return kept;
}

/**
 * Gives everything of one type that a person owns to his successor, inside the
 * caller's transaction, and answers how many. The shared package writes the
 * owner, so the derived keys, the protocol and the hooks follow.
 *
 * The package transfers what stands on the list of a case. The two doors that
 * call this (hand-over and person deletion) come without one, so the things
 * stand on a list of their own for the length of this transaction.
 *
 * WHAT AN OFFBOARDING LOCKED (contract 18.1): it runs before the deletion of a
 * person and locks what looked private, for 30 days. What has to stay is opened
 * here, or the successor would never see it and the night would erase it.
 */
export async function handOver(
  sql: SqlExecutor,
  input: HandOver,
): Promise<number> {
  const { type } = input;
  const { table } = accessRegistry.types[type];
  const organisationId = input.organisationId.toLowerCase();
  const from = input.fromUserId.toLowerCase();

  await inOneSpelling(sql, { organisationId, type, userId: from });
  const things = await sql.query<{ id: string }>(
    `SELECT t.id FROM "${table}" t
      WHERE lower(t."organisationId") = $1 AND t."ownerUserId" = $2 ${input.only ? AMONG : ""} ${input.everSharedOnly ? `AND ${seenByOthers(type)}` : ""} ORDER BY t.id`,
    [organisationId, from, ...(input.only ? [input.only] : [])],
  );
  // Asked before the first one moves: a section in the hands of the successor changes the answer for its note.
  if (input.everSharedOnly)
    things.push(
      ...(
        await keptAlthoughPrivate(
          sql,
          { organisationId, type, userId: from },
          input.soleUses ?? [],
          input.only,
        )
      ).map((id) => ({ id })),
    );
  return transfer(
    sql,
    input,
    things.map((thing) => thing.id),
  );
}

/** Rows from before the lists may hold the id in another spelling. The rule compares exactly. */
async function inOneSpelling(
  sql: SqlExecutor,
  { organisationId, type, userId }: Whose,
): Promise<void> {
  await sql.query(
    `UPDATE "${accessRegistry.types[type].table}" SET "ownerUserId" = $2
      WHERE lower("organisationId") = $1 AND lower("ownerUserId") = $2 AND "ownerUserId" <> $2 RETURNING 1`,
    [organisationId.toLowerCase(), userId.toLowerCase()],
  );
}

/** Exactly these. With `everSharedOnly` somebody judged each of them before. */
async function transfer(
  sql: SqlExecutor,
  input: Omit<HandOver, "only">,
  ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const { type } = input;
  const { table } = accessRegistry.types[type];
  const organisationId = input.organisationId.toLowerCase();
  const from = input.fromUserId.toLowerCase();
  const to = input.toUserId.toLowerCase();
  const now = input.now ?? new Date();
  // Without `everSharedOnly` nobody judged them: what is locked stays unseen.
  const locked = new Set<string>();
  if (input.everSharedOnly) {
    await noAccountInside(
      sql,
      { organisationId, type, userId: from },
      ids,
      input.soleUses ?? [],
    );
    for (const { id } of await sql.query<{ id: string }>(
      `SELECT id FROM "${table}" WHERE id::text = ANY($1::text[]) AND "${accessRegistry.types[type].columns.lockedAt}" IS NOT NULL`,
      [ids],
    ))
      locked.add(id);
  }

  const caseId = randomUUID();
  await sql.query(
    `INSERT INTO access_offboarding_items (case_id, organisation_id, user_id, object_type, object_id, item_group, access_version)
     SELECT $1::uuid, $2, $3, $4, id, 'shared', 1 FROM unnest($5::text[]) AS t(id) RETURNING 1`,
    [caseId, organisationId, from, type, ids],
  );
  const caller: SystemCaller = {
    system: true,
    organisationId,
    service: "offboarding",
  };
  for (const id of ids) {
    const of = {
      ref: { type, id, organisationId },
      caller,
      now,
      op: "offboard" as const,
      caseId,
    };
    // Opened before it moves. A date its owner had set himself, in his trash, stays.
    if (locked.has(id)) {
      const opened = await writeAccess(sql, accessRegistry, {
        ...of,
        action: "unlock",
      });
      if (!opened.ok)
        throw new Error(`Opening a ${type} was refused: ${opened.code}`);
    }
    const result = await writeAccess(sql, accessRegistry, {
      ...of,
      action: "transfer",
      toUserId: to,
    });
    // All or nothing: a thing that stays with somebody who is gone belongs to nobody who can act.
    if (!result.ok)
      throw new Error(`Handing over a ${type} was refused: ${result.code}`);
  }
  // The case that locked them waits for no purge any more, so its rows may go with the person.
  if (locked.size > 0)
    await sql.query(
      `UPDATE access_offboarding_items SET state = 'transferred'
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[]) AND state = 'locked' RETURNING 1`,
      [organisationId, type, [...locked]],
    );
  await sql.query(
    `DELETE FROM access_offboarding_items WHERE case_id = $1::uuid RETURNING 1`,
    [caseId],
  );
  return ids.length;
}

/** The person's own outside accounts that follow the list of one of these containers. */
async function accountsIn(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
): Promise<{ type: AccessType; id: string; container: string }[]> {
  const accounts = [];
  for (const type of typesInside(whose.type)) {
    const { table, columns, parent } = accessRegistry.types[type];
    const rows = await sql.query<{ id: string; container: string }>(
      `SELECT id::text AS id, "${parent?.column}"::text AS container FROM "${table}"
        WHERE "${parent?.column}"::text = ANY($1::text[]) AND "${columns.inherits}" AND lower("${columns.ownerUserId}") = $2`,
      [ids, whose.userId.toLowerCase()],
    );
    if (rows.length === 0) continue;
    const personal = await personalAmong(
      sql,
      type,
      rows.map(({ id }) => id),
    );
    if (personal.size === 0) continue;
    const his = new Set(
      await neverShared(sql, { ...whose, type }, [...personal]),
    );
    for (const { id, container } of rows)
      if (his.has(id)) accounts.push({ type, id, container });
  }
  return accounts;
}

/**
 * Once a container is the successor's, what follows its list counts as seen by
 * him and would be handed over too. So whoever hands over the container first,
 * with a private account of the person still in it, is stopped. That its type is
 * kept (`retention: "keep"`) does not save it: `personal` is asked first. Only one
 * that has to stay for another reason goes with the container.
 */
async function noAccountInside(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
  soleUses: readonly string[],
): Promise<void> {
  for (const { type, id } of await accountsIn(sql, whose, ids))
    if (!(await mustStay(sql, { ...whose, type }, id, soleUses)))
      throw new Error(
        `A ${whose.type} still holds a private account of the person: erase the ${type} first.`,
      );
}

/**
 * For a person with more things than one transaction can take: everything of
 * his goes in small transactions, each with its commit, so a run that ends
 * early is not lost and the next one goes on. First what nobody else ever saw,
 * in all types: it is erased, or handed over in the same step where it has to
 * stay. Nothing is asked twice, so every run comes further. Only when nothing of
 * that is left, what others saw. A container goes before its parts then, because
 * from that moment they follow him; before that, parts go first, because they
 * ask their container.
 *
 * `open`: why something is still there. `null` = nothing is, and the
 * transaction of the deletion finds only what came up since.
 */
export async function settleInBatches(input: {
  organisationId: string;
  userId: string;
  toUserId: string;
  /** What is contained before what contains it. */
  types: readonly AccessType[];
  soleUses?: readonly string[];
  until: number;
  log: Log;
}): Promise<{ settled: Settled[]; open: string | null }> {
  const { organisationId, userId, toUserId, types, soleUses = [] } = input;
  const tally = new Tally();
  const answer = (open: string | null) => ({ settled: tally.lines, open });
  // One batch goes in any case, or a run that starts late would never come any further.
  let first = true;
  const late = () => !first && Date.now() >= input.until;
  try {
    for (const type of types) {
      const whose = { organisationId, type, userId };
      for (const ids of inBatches(await neverShared(fromPrisma(db), whose))) {
        if (late()) return answer("NOT_ASKED");
        tally.add(
          await inOneStep(organisationId, async (sql) => {
            const { erased, kept } = await eraseAmong(
              sql,
              whose,
              soleUses,
              ids,
            );
            const { settled } = await passOnKept(sql, whose, {
              toUserId,
              kept,
              soleUses,
              stay: new Set(kept),
            });
            return [{ type, erased, handedOver: 0 }, ...settled];
          }),
        );
        first = false;
      }
    }
    for (const type of [...types].reverse()) {
      const his = await fromPrisma(db).query<{ id: string }>(
        `SELECT t.id::text AS id FROM "${accessRegistry.types[type].table}" t
          WHERE lower(t."organisationId") = $1 AND lower(t."ownerUserId") = $2 ORDER BY t.id`,
        [organisationId.toLowerCase(), userId.toLowerCase()],
      );
      for (const only of inBatches(his.map(({ id }) => id))) {
        if (late()) return answer("NOT_ASKED");
        const handedOver = await inOneStep(organisationId, (sql) =>
          handOver(sql, {
            organisationId,
            type,
            fromUserId: userId,
            toUserId,
            everSharedOnly: true,
            soleUses,
            only,
          }),
        );
        tally.add([{ type, erased: 0, handedOver }]);
        first = false;
      }
    }
  } catch (error) {
    // What was committed is gone for good, so the caller has to hear the numbers.
    if (endedByPause(error)) return answer("PAUSED");
    input.log({
      level: "error",
      code: "ACCESS_ERASE_FAILED",
      message:
        "The things of a person who is erased could not all be erased or handed over. The platform asks again.",
      detail: { error: error instanceof Error ? error.name : "unknown" },
    });
    return answer("FAILED");
  }
  return answer(null);
}

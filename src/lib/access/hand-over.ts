import "server-only";

import { randomUUID } from "node:crypto";

import { withAccessTx } from "@/lib/access/executor";
import { asksBeforeOutside, endedByPause } from "@/lib/access/jobs-wait";
import { assertWritesOpen } from "@/lib/access/maintenance";
import { ofOrganisation, ownedBy } from "@/lib/access/owned-by";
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
  type AccessRegistry,
  type Log,
  type SqlExecutor,
  type SystemCaller,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
// Not in the barrel. What counts as "somebody else" on a list is said there, once.
import {
  meansOthers,
  namesOf,
  notKnownThere,
  provenOthers,
} from "@/lib/platform-client/core/access-list/using";
import { NOT_ANSWERED } from "@/lib/platform-client/core/access-list/write";

export interface HandOver {
  organisationId: string;
  type: AccessType;
  fromUserId: string;
  toUserId: string;
  /**
   * Only what was ever shared, what something others can use works with, and what the law keeps
   * (contract 24z.39). Everything else is erased with the person, not handed on. What nobody can prove
   * private is not handed on either: it stays with the person until its night.
   */
  everSharedOnly?: boolean;
  /** With `everSharedOnly`: the same as for `eraseNeverShared`. */
  soleUses?: SoleUses;
  /** Only these of them. For `settleInBatches`. */
  only?: readonly string[];
  now?: Date;
}

type Whose = { organisationId: string; type: AccessType; userId: string };

/**
 * The answer of `askSoleUses`, as it came. Only a mark in it proves that others can use something. What
 * is not in the list was not asked about, or came up since, and that is doubt. `undefined` = nobody was
 * asked, which is doubt for everything.
 */
type SoleUses = readonly string[] | undefined;

/**
 * Private things of which nobody can prove that they were private (contract 24z.39): `<type>/<id>`, and
 * the moment from which the nightly job erases each. Neither erased now nor handed over.
 */
export type Waiting = ReadonlyMap<string, Date>;

const typesInside = (type: AccessType): AccessType[] =>
  (Object.keys(accessRegistry.types) as AccessType[]).filter(
    (name) => accessRegistry.types[name].parent?.type === type,
  );

/** SQL: the id of the row `at`, under the name its type gives it. */
const idAt = (type: AccessType, at: string): string =>
  `${at}."${accessRegistry.types[type].columns.id}"`;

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
    return `EXISTS (SELECT 1 FROM "${table}" ${part} WHERE ${part}."${parent?.column}" = ${idAt(type, at)}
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
      WHERE ${idAt(name, above)} = ${at}."${parent.column}" AND (${seen})))`;
}

/** SQL: the row `t` is one of `$3`. */
const among = (type: AccessType): string =>
  `AND ${idAt(type, "t")}::text = ANY($3::text[])`;

/**
 * What goes with the person: his things that nobody else ever saw, with nothing in or around it that
 * concerns somebody else, and his own outside accounts that nobody else can use today (`hisAlone`).
 * `only`: of these.
 */
export async function neverShared(
  sql: SqlExecutor,
  { organisationId, type, userId }: Whose,
  only?: readonly string[],
): Promise<string[]> {
  const rows = await sql.query<{ id: string; seen: boolean }>(
    `SELECT ${idAt(type, "t")}::text AS id, ${seenByOthers(type)} AS seen FROM "${accessRegistry.types[type].table}" t
      WHERE ${ownedBy(type, "t")} ${only ? among(type) : ""} ORDER BY ${idAt(type, "t")}`,
    [
      organisationId.toLowerCase(),
      userId.toLowerCase(),
      ...(only ? [only] : []),
    ],
  );
  const accounts = await hisAlone(
    sql,
    { organisationId, type, userId },
    rows.filter(({ seen }) => seen).map(({ id }) => id),
  );
  return rows
    .filter(({ id, seen }) => !seen || accounts.has(id))
    .map(({ id }) => id);
}

/**
 * Which of these are the person's own outside account (a sign-in, a mailbox) that nobody else can use
 * today? Such an account is never handed over and never opened (contract 18.1, 24z.16). The same
 * question as `groupOf` of the shared package asks: is there an entry for somebody else on it, on the
 * container whose list it follows, or on a part of it that nobody owns, or is that container somebody
 * else's? That it was shared once, what the old column says and what lies in it do not matter here.
 *
 * AT REST NOBODY USES IT, whoever has the container by now. An offboarding that ran before hands the
 * container to the successor, and the account stays behind:
 *  - locked: the inventory found that nobody else could use it, and nobody can have shared it since;
 *  - in the trash: a container that is somebody else's says nothing, nor does who stands on its list,
 *    because the new owner writes that. What the person shared himself still counts.
 */
async function hisAlone(
  sql: SqlExecutor,
  { organisationId, type, userId }: Whose,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const all = [...(await personalAmong(sql, type, ids))];
  if (all.length === 0) return new Set();
  const [org, person] = [organisationId.toLowerCase(), userId.toLowerCase()];
  const { table, columns, parent } = accessRegistry.types[type];
  const locked = new Set(
    (
      await sql.query<{ id: string }>(
        `SELECT "${columns.id}"::text AS id FROM "${table}" WHERE "${columns.id}"::text = ANY($1::text[]) AND "${columns.lockedAt}" IS NOT NULL`,
        [all],
      )
    ).map(({ id }) => id),
  );
  const personal = all.filter((id) => !locked.has(id));
  const used = new Set<string>();
  const look = async (
    of: AccessType,
    rows: readonly { account: string; id: string }[],
  ) => {
    const { entries } = await namesOf(sql, org, of, [
      ...new Set(rows.map(({ id }) => id)),
    ]);
    for (const { account, id } of rows)
      if ((entries.get(id) ?? []).some((name) => meansOthers(name, person)))
        used.add(account);
  };
  await look(
    type,
    personal.map((id) => ({ account: id, id })),
  );
  if (parent !== undefined) {
    const name = parent.type as AccessType;
    const above = accessRegistry.types[name];
    const rows = await sql.query<{
      account: string;
      id: string;
      owner: string | null;
      trashed: boolean;
    }>(
      `SELECT ${idAt(type, "t")}::text AS account, ${idAt(name, "a")}::text AS id, lower(a."${above.columns.ownerUserId}") AS owner,
              t."${columns.deletedAt}" IS NOT NULL AS trashed
         FROM "${table}" t JOIN "${above.table}" a ON ${idAt(name, "a")} = t."${parent.column}"
        WHERE ${idAt(type, "t")}::text = ANY($1::text[]) AND t."${columns.inherits}"`,
      [personal],
    );
    const counting = rows.filter(
      ({ owner, trashed }) => owner === person || !trashed,
    );
    for (const { account, owner } of counting)
      if (owner !== person) used.add(account);
    await look(name, counting);
  }
  for (const name of typesInside(type)) {
    const inside = accessRegistry.types[name];
    await look(
      name,
      await sql.query<{ account: string; id: string }>(
        `SELECT "${inside.parent?.column}"::text AS account, "${inside.columns.id}"::text AS id FROM "${inside.table}"
          WHERE "${inside.parent?.column}"::text = ANY($1::text[])
            AND "${inside.columns.ownerUserId}" IS NULL AND "${inside.columns.managedBy}" IS NULL`,
        [personal],
      ),
    );
  }
  return new Set(all.filter((id) => !used.has(id)));
}

/**
 * The person's own outside account can neither be erased nor handed over, so the deletion of the person
 * is not done. `message` holds the codes, and no id. `platform-delete-member.ts` knows it by its name.
 */
export class PrivateAccountError extends Error {
  override readonly name = "PrivateAccountError";
}

/**
 * Two refusals of the package mean "hand it over" for every other thing. For a private account they
 * mean "not done": it was shared once, or it holds something that has to stay.
 */
const accountCode = (code: string): string =>
  code === "WAS_SHARED" || code === "MUST_KEEP"
    ? `PRIVATE_ACCOUNT_${code}`
    : code;

/**
 * Something of the person has to wait for its night, so the deletion is not done. The date the package
 * wrote is lost with the transaction this ends: `dateWhatWaits` writes it in one that commits.
 * `platform-delete-member.ts` knows it by its name.
 */
export class WaitsForTheNightError extends Error {
  override readonly name = "WaitsForTheNightError";
}

/**
 * The package refuses something for a reason no retry changes by itself. `message` holds the type and the
 * code, and no id, so the answer of the deletion may repeat it. `platform-delete-member.ts` knows it by
 * its name.
 */
export class RefusedError extends Error {
  override readonly name = "RefusedError";
  constructor(
    what: string,
    readonly code: string,
  ) {
    super(`${what} was refused: ${code}`);
  }
}

/** Why a run ended early, for its answer: the reason of the package, or that something failed. */
const whyEnded = (error: unknown): string => {
  if (endedByPause(error)) return "PAUSED";
  return error instanceof RefusedError ? error.code : "FAILED";
};

/**
 * The registry for a mere question: "could this go?". The question is taken back, but what a hook did
 * outside of the database is not, and a step that waits for the commit (`after-commit.ts`) does not know
 * savepoints. So a question calls no `onPurge`, no `onHidden` and no `begin`. With a step outside for
 * every type the package also stops after its checks: not one row is erased, not even for a moment.
 */
export function forQuestions(registry: AccessRegistry): AccessRegistry {
  return {
    ...registry,
    types: Object.fromEntries(
      Object.entries(registry.types).map(([name, type]) => [
        name,
        {
          ...type,
          hooks: { ...type.hooks, onPurge: undefined, onHidden: undefined },
          outsideErase: {
            begin: async () => undefined,
            run: async () => ({ later: "ONLY_A_QUESTION" }),
          },
        },
      ]),
    ),
  };
}

/**
 * For the package: who else can use them was asked before the transaction, and this is what came back.
 * What the other product does not know is left out here, as that product left it out. What is not in the
 * list has no answer yet (`null`): left out as well it would count as "not known there", and its thing
 * would be erased once its date has passed. Neither ever means "others use it".
 */
const answering = (soleUses: SoleUses): AccessProductClient | null =>
  soleUses === undefined
    ? null
    : ({
        thingsSummary: async (
          _product: string,
          _organisationId: string,
          { usedBy = [] }: { usedBy?: string[] },
        ) => ({
          items: usedBy.flatMap<{
            usedBy: string;
            othersCanUse: boolean | null;
          }>((one) => {
            if (soleUses.includes(provenOthers(one)))
              return [{ usedBy: one, othersCanUse: true }];
            if (soleUses.includes(one))
              return [{ usedBy: one, othersCanUse: false }];
            return soleUses.includes(notKnownThere(one))
              ? []
              : [{ usedBy: one, othersCanUse: null }];
          }),
        }),
      } as unknown as AccessProductClient);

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
 * 18.1, 24z.39)? Only for two reasons: the law wants it, or something others can
 * use works with it. A schedule, data of outsiders and doubt keep nothing.
 */
const mustStay = async (
  sql: SqlExecutor,
  whose: Whose,
  id: string,
  soleUses: SoleUses,
  options: { forItsParts?: boolean } = {},
): Promise<boolean> =>
  (await refusalOf(sql, whose, id, soleUses, options)) === "MUST_KEEP";

/**
 * What the package would say to erasing this thing now: its code, or `null` when
 * nothing stands against it. The rule stands in the package only, so it is asked
 * to erase, in a savepoint that is taken back, and with a registry that runs
 * nothing (`forQuestions`).
 *
 * `forItsParts`: the question is about what follows the list of this thing. A
 * part beside them that others saw hands the thing to the successor before the
 * package looks at any of those reasons, so for the length of the question no
 * part was ever shared.
 *
 * `keepDate`: with `ERASE_LATER` the package is asked once more, now with the real
 * registry. That gives the thing its date and calls `onHidden` once, and that
 * alone stays.
 */
async function refusalOf(
  sql: SqlExecutor,
  whose: Whose,
  id: string,
  soleUses: SoleUses,
  { forItsParts = false, keepDate = false } = {},
): Promise<string | null> {
  let dated = false;
  // One moment for both questions: a date that passes between them would make the second one erase.
  const now = new Date();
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
    const code = await answerWith(
      forQuestions(accessRegistry),
      sql,
      whose,
      id,
      soleUses,
      now,
    );
    if (forItsParts && code !== null && NOBODY_MAY_GUESS.includes(code))
      throw new RefusedError(`Erasing what lies in a ${whose.type}`, code);
    if (!keepDate || code !== "ERASE_LATER") return code;
    await sql.query("ROLLBACK TO SAVEPOINT person_erased", []);
    const kept = await answerWith(
      accessRegistry,
      sql,
      whose,
      id,
      soleUses,
      now,
    );
    dated = kept === "ERASE_LATER";
    return kept;
  } finally {
    if (!dated) await sql.query("ROLLBACK TO SAVEPOINT person_erased", []);
    await sql.query("RELEASE SAVEPOINT person_erased", []);
  }
}

/** The first answer of the package to erasing this thing, before anything outside is touched. The caller takes it back. */
async function answerWith(
  registry: AccessRegistry,
  sql: SqlExecutor,
  whose: Whose,
  id: string,
  soleUses: SoleUses,
  now: Date,
): Promise<string | null> {
  try {
    await eraseThing({
      ...erasing(whose, id),
      now,
      registry,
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
  } catch (error) {
    if (!(error instanceof Asked)) throw error;
    return "code" in error.answer ? String(error.answer.code) : null;
  }
  throw new Error("The package erased without asking first.");
}

const waitingKey = (type: AccessType, id: string): string => `${type}/${id}`;

/** The moment from which the nightly job erases this thing. */
async function nightOf(
  sql: SqlExecutor,
  type: AccessType,
  id: string,
): Promise<Date | null> {
  const { table, columns } = accessRegistry.types[type];
  const [row] = await sql.query<{ night: Date | string | null }>(
    `SELECT "${columns.purgeAfter}" AS night FROM "${table}" WHERE "${columns.id}"::text = $1`,
    [id],
  );
  return row?.night ? new Date(row.night) : null;
}

/** For a thing the package just answered `ERASE_LATER` for because of doubt. */
async function dateGiven(
  sql: SqlExecutor,
  type: AccessType,
  id: string,
): Promise<[string, Date]> {
  const night = await nightOf(sql, type, id);
  if (night === null) throw new Error(`A ${type} has to wait and got no date.`);
  return [waitingKey(type, id), night];
}

/**
 * What an earlier run gave its date comes last. Otherwise a run for somebody with
 * very many things would ask about the same ones again and never reach the others. A date that has passed
 * comes between: such a thing may go now, or a product still has to answer.
 */
async function datedLast(
  sql: SqlExecutor,
  type: AccessType,
  ids: readonly string[],
): Promise<string[]> {
  const { table, columns } = accessRegistry.types[type];
  const coming = new Map(
    (
      await sql.query<{ id: string; coming: boolean }>(
        `SELECT "${columns.id}"::text AS id, "${columns.purgeAfter}" > now() AS coming FROM "${table}" WHERE "${columns.id}"::text = ANY($1::text[]) AND "${columns.purgeAfter}" IS NOT NULL`,
        [ids],
      )
    ).map((row) => [row.id, row.coming]),
  );
  return [undefined, false, true].flatMap((when) =>
    ids.filter((id) => coming.get(id) === when),
  );
}

/** Which of these are the person's own outside account (a sign-in, a mailbox)? */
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
 * Which of these follow the list of what they lie in, and what that is. Whether such a part stays is asked
 * of its container with everything in it, so whoever asks other products has to ask about that as well.
 */
export async function containersOf(
  sql: SqlExecutor,
  type: AccessType,
  ids: readonly string[],
): Promise<{ id: string; container: string }[]> {
  const { table, columns, parent } = accessRegistry.types[type];
  if (parent === undefined || ids.length === 0) return [];
  return sql.query<{ id: string; container: string }>(
    `SELECT "${columns.id}"::text AS id, "${parent.column}"::text AS container FROM "${table}"
      WHERE "${columns.id}"::text = ANY($1::text[]) AND "${columns.inherits}" AND "${parent.column}" IS NOT NULL`,
    [ids],
  );
}

/**
 * Of these never shared things those that follow the list of a container which
 * has to stay (`mustStay`): the text of a kept note is in its sections, also when
 * the note goes to the successor because of another section. Where nothing demands
 * that the container stays, what only the person saw in it goes with the person.
 * So does his own outside account in any case. A part with a list of its own is
 * judged on its own.
 */
async function stayInside(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
  soleUses: SoleUses,
): Promise<ReadonlySet<string>> {
  const { parent } = accessRegistry.types[whose.type];
  const staying = new Set<string>();
  if (parent === undefined) return staying;
  const rows = await containersOf(sql, whose.type, ids);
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
 * `everSharedOnly` takes it right after. Every other refusal throws, and so does
 * every refusal for his own outside account: the deletion of a person happens as
 * a whole, or not at all.
 *
 * One that has to wait for its night throws `WaitsForTheNightError`: call
 * `dateWhatWaits` before this transaction opens, and open it only when nothing waits.
 *
 * `soleUses`: from `askSoleUses`, before the transaction, unchanged. Without it
 * whatever another product works with has to wait.
 */
export async function eraseNeverShared(
  sql: SqlExecutor,
  whose: Whose,
  soleUses?: SoleUses,
): Promise<number> {
  const { erased, refused, waits } = await eraseAmong(sql, whose, soleUses);
  if (waits.size > 0)
    throw new WaitsForTheNightError(
      `Erasing a ${whose.type} has to wait for the nightly job.`,
    );
  if (refused.length > 0)
    throw new PrivateAccountError([...new Set(refused)].join(", "));
  return erased;
}

/** What is known of a person's private things before the first of them is touched. */
export interface Judged {
  waits: Waiting;
  /** What the package would erase now. Not what waits, and not what stays for others or by law. */
  going: ThingRef[];
}

/** One batch of `dateWhatWaits`, in a transaction of its own that commits. */
const judge = (
  whose: Whose,
  ids: readonly string[],
  soleUses: SoleUses,
): Promise<{ dated: [string, Date][]; goes: ThingRef[] }> =>
  inOneStep(whose.organisationId, async (sql) => {
    const { organisationId, type } = whose;
    const his = await neverShared(sql, whose, ids);
    const inside = await stayInside(sql, whose, his, soleUses);
    const dated: [string, Date][] = [];
    const goes: ThingRef[] = [];
    for (const id of his) {
      if (inside.has(id)) continue;
      const code = await refusalOf(sql, whose, id, soleUses, {
        keepDate: true,
      });
      if (code === "ERASE_LATER") dated.push(await dateGiven(sql, type, id));
      else if (code === null) goes.push({ type, id, organisationId });
    }
    return { dated, goes };
  });

/**
 * Before the transaction of the deletion: gives every private thing of which nobody can prove that it
 * was private its date for the nightly job, 30 days from now, and answers all that wait. The package puts
 * it into the trash with that (`onHidden`). Every step commits, or the date would be lost and the deletion
 * would never end (contract 24z.39). Nothing is erased and nothing is handed over here.
 *
 * `going`: for whoever has to erase something outside of this database first, such as the memory in The
 * Brain. Only these are certain to go.
 *
 * While something waits, the deletion of the person is not done. A thing whose date has passed does not
 * wait any more: the next deletion erases it, or the night did. Only one that another product has not
 * answered about waits on, in both.
 *
 * `types`: all of them, what is contained first. Throws when the writes close. When a type says too little
 * about itself, the others get their dates first, and then it throws `RefusedError`.
 *
 * `until`: for a person with very many things, in milliseconds since 1970. When it has passed no further
 * batch begins, so the answer may be incomplete and the deletion must not go on from it. What has its date
 * comes last, so the next run reaches others.
 */
export async function dateWhatWaits(
  { organisationId, userId }: Omit<Whose, "type">,
  types: readonly AccessType[],
  soleUses: SoleUses,
  until = Number.POSITIVE_INFINITY,
): Promise<Judged> {
  const waits = new Map<string, Date>();
  const going: ThingRef[] = [];
  let refused: RefusedError | null = null;
  let first = true;
  for (const type of types) {
    const whose = { organisationId, type, userId };
    const sql = fromPrisma(db);
    const his = await datedLast(sql, type, await neverShared(sql, whose));
    for (const ids of inBatches(his)) {
      if (!first && Date.now() >= until) break;
      first = false;
      try {
        const { dated, goes } = await judge(whose, ids, soleUses);
        for (const [key, night] of dated) waits.set(key, night);
        going.push(...goes);
      } catch (error) {
        if (!(error instanceof RefusedError)) throw error;
        refused ??= error;
      }
    }
  }
  if (refused !== null) throw refused;
  return { waits, going };
}

/**
 * For a person with very many things, before a batch of them is erased and outside of every transaction:
 * erases what lies elsewhere of exactly those that go, such as the memory in The Brain. Asked for all of
 * them at once it would forget things that are erased only runs later, and that may be proven shared by
 * then. `null` = go on. A code = nothing of this batch is erased, and the run ends with it.
 */
export type ForgetFirst = (
  going: readonly ThingRef[],
) => Promise<string | null>;

/**
 * `only`: of these. `kept`: what has to stay of them. `refused`: a code for each private account that
 * could not be erased. It stays his, and whoever calls says "not done". `waits`: what got its date for
 * the night in the caller's transaction, which has to commit.
 */
async function eraseAmong(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: SoleUses,
  only?: readonly string[],
): Promise<{
  erased: number;
  kept: string[];
  refused: string[];
  waits: Waiting;
}> {
  const { type } = whose;
  const ids = await neverShared(sql, whose, only);
  const accounts = await hisAlone(sql, whose, ids);
  const inside = await stayInside(sql, whose, ids, soleUses);
  const kept: string[] = [];
  const refused: string[] = [];
  const waits = new Map<string, Date>();
  let erased = 0;
  for (const id of ids) {
    if (inside.has(id)) {
      kept.push(id);
      continue;
    }
    if (hasOutsideErase(accessRegistry, type)) {
      // `eraseOutsideFirst` took everything else. Any other one came up since.
      const code = await refusalOf(sql, whose, id, soleUses, {
        keepDate: true,
      });
      if (code === "ERASE_LATER") {
        waits.set(...(await dateGiven(sql, type, id)));
        continue;
      }
      if (code === "MUST_KEEP" && !accounts.has(id)) {
        kept.push(id);
        continue;
      }
      throw new RefusedError(`Erasing a ${type}`, "OUTSIDE_FIRST");
    }
    const result = await writeAccess(sql, accessRegistry, {
      ...erasing(whose, id),
      op: "purge",
      soleUses,
    });
    if (result.ok) erased += 1;
    else if (result.code === "ERASE_LATER")
      waits.set(...(await dateGiven(sql, type, id)));
    else if (accounts.has(id)) refused.push(accountCode(result.code));
    else if (result.code === "MUST_KEEP") kept.push(id);
    else throw new RefusedError(`Erasing a ${type}`, result.code);
  }
  return { erased, kept, refused, waits };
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
  /**
   * Why the others are still there, one code each. Not empty = the deletion of the person is not done.
   * What waits for its night is among them, with `ERASE_LATER`.
   */
  open: string[];
  /** Those that wait for their night. As many as in `open` = nothing else is in the way. */
  waits: Waiting;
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
    soleUses,
    log,
    until = Date.now() + ALL_OUTSIDE_MS,
    toUserId,
    forgetFirst,
  }: {
    soleUses?: SoleUses;
    log: Log;
    until?: number;
    toUserId?: string;
    forgetFirst?: ForgetFirst;
  },
): Promise<ErasedOutside> {
  const tally = new Tally();
  let erased = 0;
  const open: string[] = [];
  const waits = new Map<string, Date>();
  const answer = (): ErasedOutside => ({
    erased,
    settled: tally.lines,
    open,
    waits,
  });
  if (!hasOutsideErase(accessRegistry, whose.type)) return answer();
  // What has to stay and is still to be handed over.
  let waiting: string[] = [];
  const passOn = async () => {
    if (toUserId === undefined || waiting.length === 0) return;
    const done = await inOneStep(whose.organisationId, (sql) =>
      passOnKept(sql, whose, { toUserId, kept: waiting, soleUses }),
    );
    tally.add(done.settled);
    waiting = done.waiting;
  };
  const all = await withAccessTx(async (sql) =>
    accountsFirst(
      sql,
      whose.type,
      await datedLast(sql, whose.type, await neverShared(sql, whose)),
    ),
  );
  for (const batch of inBatches(all)) {
    let at: string | null = null;
    let late = false;
    try {
      if (forgetFirst !== undefined && Date.now() < until) {
        const { goes } = await judge(whose, batch, soleUses);
        const why = goes.length === 0 ? null : await forgetFirst(goes);
        if (why !== null) {
          open.push(why);
          return answer();
        }
      }
      // Which of them stay is asked in portions: a person may have thousands.
      let asked: {
        his: string[];
        inside: ReadonlySet<string>;
        accounts: ReadonlySet<string>;
      } | null = null;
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
          return {
            his,
            inside: await stayInside(sql, whose, his, soleUses),
            accounts: await hisAlone(sql, whose, his),
          };
        });
        if (!asked.his.includes(id)) continue;
        let kept = asked.inside.has(id);
        if (!kept) {
          const result = await eraseThing({
            ...erasing(whose, id),
            registry: asksBeforeOutside(accessRegistry),
            products: answering(soleUses),
            waitMs: Math.min(left, ONE_OUTSIDE_MS),
            transaction: async (work) => {
              await assertWritesOpen(whose.organisationId);
              return withAccessTx((sql) => work(sql));
            },
            log,
          });
          if (result.ok) erased += 1;
          else if (result.code === "ERASE_LATER") {
            open.push(result.code);
            // Two answers in one word. Doubt has a date to come, or a product still has to answer. A step
            // outside that is not done is due.
            const { why } = (result.details ?? {}) as { why?: unknown };
            const night = await withAccessTx((sql) =>
              nightOf(sql, whose.type, id),
            );
            if (
              night !== null &&
              (why === NOT_ANSWERED || night.getTime() > Date.now())
            )
              waits.set(waitingKey(whose.type, id), night);
          } else if (asked.accounts.has(id))
            open.push(accountCode(result.code));
          else if (result.code === "MUST_KEEP") kept = true;
          else open.push(result.code);
        }
        if (kept) waiting.push(id);
      }
      // Also when the time is up, or what was asked is lost.
      await passOn();
    } catch (error) {
      // What went before is gone for good, so the caller has to hear the number.
      open.push(whyEnded(error));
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
 * The person's private accounts in a container are erased before it moves. One
 * that needs its step outside first, that the package refuses, or that has to wait
 * for its night, cannot go here: then the container and its parts come back as
 * `waiting`. So do the parts of a container that is such an account itself.
 */
async function passOnKept(
  sql: SqlExecutor,
  whose: Whose,
  {
    toUserId,
    kept,
    soleUses,
  }: {
    toUserId: string;
    kept: readonly string[];
    soleUses: SoleUses;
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
      `SELECT ${idAt(whose.type, "t")}::text AS id, ${idAt(around.type, "a")}::text AS container
         FROM "${table}" t JOIN "${accessRegistry.types[around.type].table}" a ON ${idAt(around.type, "a")} = t."${parent.column}"
        WHERE ${idAt(whose.type, "t")}::text = ANY($1::text[]) AND ${ofOrganisation(around.type, "a", "$2")}
          AND lower(a."${accessRegistry.types[around.type].columns.ownerUserId}") = $3`,
      [kept, whose.organisationId.toLowerCase(), whose.userId.toLowerCase()],
    ))
      containerOf.set(id, container);

  const blocked = new Set<string>();
  const makeRoom = async (of: Whose, ids: readonly string[]) => {
    for (const { type, id, container } of await accountsIn(sql, of, ids)) {
      if (hasOutsideErase(accessRegistry, type)) {
        blocked.add(container);
        continue;
      }
      const { erased, refused, waits } = await eraseAmong(
        sql,
        { ...whose, type },
        soleUses,
        [id],
      );
      if (refused.length + waits.size > 0) blocked.add(container);
      tally.add([{ type, erased, handedOver: 0 }]);
    }
  };
  if (around !== null) {
    const all = [...new Set(containerOf.values())];
    for (const id of await hisAlone(sql, around, all)) blocked.add(id);
    await makeRoom(around, all);
  }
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

/**
 * What `eraseNeverShared` leaves: nobody else ever saw it, and it has to stay all the same. His own
 * outside account is never among it: while one is there, nothing is handed over. Nor is what waits for
 * its night.
 */
async function keptAlthoughPrivate(
  sql: SqlExecutor,
  whose: Whose,
  soleUses: SoleUses,
  only?: readonly string[],
): Promise<string[]> {
  const ids = await neverShared(sql, whose, only);
  await noAccountAmong(sql, whose, ids);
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
 *
 * WITHOUT `everSharedOnly` it is the older hand-over of everything, which judges nothing. It gives away
 * no private outside account either (24z.18 f). So it asks for one in every type before the first thing
 * moves, and throws: left behind alone, the account would lie in a container of the successor, who then
 * reaches it through the list there.
 */
export async function handOver(
  sql: SqlExecutor,
  input: HandOver,
): Promise<number> {
  const { type } = input;
  const { table } = accessRegistry.types[type];
  const organisationId = input.organisationId.toLowerCase();
  const from = input.fromUserId.toLowerCase();

  if (!input.everSharedOnly) {
    const accounts = await privateAccountsOf(sql, {
      organisationId,
      userId: from,
    });
    if (accounts.length > 0)
      throw new PrivateAccountError("PRIVATE_ACCOUNT_NOT_ERASED");
  }
  await inOneSpelling(sql, { organisationId, type, userId: from });
  const things = await sql.query<{ id: string }>(
    `SELECT ${idAt(type, "t")}::text AS id FROM "${table}" t
      WHERE ${ownedBy(type, "t")} ${input.only ? among(type) : ""} ${input.everSharedOnly ? `AND ${seenByOthers(type)}` : ""} ORDER BY ${idAt(type, "t")}`,
    [organisationId, from, ...(input.only ? [input.only] : [])],
  );
  // Asked before the first one moves: a section in the hands of the successor changes the answer for its note.
  // It throws while a private account is among them, so what was found above holds none.
  if (input.everSharedOnly)
    things.push(
      ...(
        await keptAlthoughPrivate(
          sql,
          { organisationId, type, userId: from },
          input.soleUses,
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
  const { table, columns } = accessRegistry.types[type];
  await sql.query(
    `UPDATE "${table}" AS t SET "${columns.ownerUserId}" = $2
      WHERE ${ownedBy(type, "t")} AND t."${columns.ownerUserId}" <> $2 RETURNING 1`,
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
  const { table, columns } = accessRegistry.types[type];
  const organisationId = input.organisationId.toLowerCase();
  const from = input.fromUserId.toLowerCase();
  const to = input.toUserId.toLowerCase();
  const now = input.now ?? new Date();
  // Without `everSharedOnly` nobody judged them: what is locked stays unseen.
  const locked = new Set<string>();
  if (input.everSharedOnly) {
    const whose = { organisationId, type, userId: from };
    await noAccountAmong(sql, whose, ids);
    await noAccountInside(sql, whose, ids);
    for (const { id } of await sql.query<{ id: string }>(
      `SELECT "${columns.id}"::text AS id FROM "${table}" WHERE "${columns.id}"::text = ANY($1::text[]) AND "${columns.lockedAt}" IS NOT NULL`,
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
    // Opened before it moves. The package takes back a date the departure had set in doubt, and calls
    // `onShown`. With `everSharedOnly` it is proven shared by now. Without it nobody judged anything: that
    // door hands over everything on purpose, so what waited in doubt goes to the successor as well.
    // A date its owner had set himself, in his trash, stays.
    if (locked.has(id)) {
      const opened = await writeAccess(sql, accessRegistry, {
        ...of,
        action: "unlock",
      });
      if (!opened.ok) throw new RefusedError(`Opening a ${type}`, opened.code);
    }
    const result = await writeAccess(sql, accessRegistry, {
      ...of,
      action: "transfer",
      toUserId: to,
    });
    // All or nothing: a thing that stays with somebody who is gone belongs to nobody who can act.
    if (!result.ok)
      throw new RefusedError(`Handing over a ${type}`, result.code);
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
      `SELECT "${columns.id}"::text AS id, "${parent?.column}"::text AS container FROM "${table}"
        WHERE "${parent?.column}"::text = ANY($1::text[]) AND "${columns.inherits}" AND lower("${columns.ownerUserId}") = $2`,
      [ids, whose.userId.toLowerCase()],
    );
    if (rows.length === 0) continue;
    const his = await hisAlone(
      sql,
      { ...whose, type },
      rows.map(({ id }) => id),
    );
    for (const { id, container } of rows)
      if (his.has(id)) accounts.push({ type, id, container });
  }
  return accounts;
}

/**
 * All outside accounts of the person that nobody else can use today, of every type, also those that lie
 * in something. It names things of a person and asks nobody whether he may know them, so it is for the
 * hand-over and the deletion alone, never for a page or a route (tests/support/people-check.ts).
 */
export async function privateAccountsOf(
  sql: SqlExecutor,
  { organisationId, userId }: { organisationId: string; userId: string },
): Promise<ThingRef[]> {
  const org = organisationId.toLowerCase();
  const person = userId.toLowerCase();
  const accounts: ThingRef[] = [];
  for (const type of Object.keys(accessRegistry.types) as AccessType[]) {
    const his = await sql.query<{ id: string }>(
      `SELECT ${idAt(type, "t")}::text AS id FROM "${accessRegistry.types[type].table}" t
        WHERE ${ownedBy(type, "t")} ORDER BY ${idAt(type, "t")}`,
      [org, person],
    );
    const alone = await hisAlone(
      sql,
      { organisationId, type, userId },
      his.map(({ id }) => id),
    );
    for (const id of alone) accounts.push({ type, id, organisationId: org });
  }
  return accounts;
}

/** The last guard: nobody gets a working sign-in of somebody who left, whoever put it on the list. */
export async function noAccountAmong(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
): Promise<void> {
  if ((await hisAlone(sql, whose, ids)).size > 0)
    throw new PrivateAccountError("PRIVATE_ACCOUNT_NOT_ERASED");
}

/**
 * Once a container is the successor's, what follows its list counts as seen by
 * him and would be handed over too. So whoever hands over the container first,
 * with a private account of the person still in it, is stopped. No reason to keep
 * something changes that: `personal` is asked first.
 */
async function noAccountInside(
  sql: SqlExecutor,
  whose: Whose,
  ids: readonly string[],
): Promise<void> {
  for (const { type } of await accountsIn(sql, whose, ids))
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
 * transaction of the deletion finds only what came up since. A private account
 * that the package does not erase, and what has to wait for its night (`waits`,
 * with the code `ERASE_LATER`), stop nothing else that is his alone, and nothing
 * that others saw is handed over then.
 */
export async function settleInBatches(input: {
  organisationId: string;
  userId: string;
  toUserId: string;
  /** What is contained before what contains it. */
  types: readonly AccessType[];
  soleUses?: SoleUses;
  until: number;
  log: Log;
  forgetFirst?: ForgetFirst;
}): Promise<{ settled: Settled[]; open: string | null; waits: Waiting }> {
  const { organisationId, userId, toUserId, types, soleUses, forgetFirst } =
    input;
  const tally = new Tally();
  const waits = new Map<string, Date>();
  const answer = (open: string | null) => ({
    settled: tally.lines,
    open,
    waits,
  });
  // One batch goes in any case, or a run that starts late would never come any further.
  let first = true;
  const late = () => !first && Date.now() >= input.until;
  const stuck = new Set<string>();
  try {
    for (const type of types) {
      const whose = { organisationId, type, userId };
      const sql = fromPrisma(db);
      const his = await datedLast(sql, type, await neverShared(sql, whose));
      for (const ids of inBatches(his)) {
        if (late()) return answer("NOT_ASKED");
        if (forgetFirst !== undefined) {
          const { dated, goes } = await judge(whose, ids, soleUses);
          for (const [key, night] of dated) waits.set(key, night);
          const why = goes.length === 0 ? null : await forgetFirst(goes);
          if (why !== null) return answer(why);
        }
        const step = await inOneStep(organisationId, async (tx) => {
          const { erased, kept, refused, waits } = await eraseAmong(
            tx,
            whose,
            soleUses,
            ids,
          );
          const { settled } = await passOnKept(tx, whose, {
            toUserId,
            kept,
            soleUses,
          });
          return {
            lines: [{ type, erased, handedOver: 0 }, ...settled],
            refused,
            waits,
          };
        });
        // Only now it is committed, the dates as well.
        tally.add(step.lines);
        for (const code of step.refused) stuck.add(code);
        for (const [key, night] of step.waits) waits.set(key, night);
        first = false;
      }
    }
    if (waits.size > 0) stuck.add("ERASE_LATER");
    if (stuck.size > 0) return answer([...stuck].join(", "));
    for (const type of [...types].reverse()) {
      const his = await fromPrisma(db).query<{ id: string }>(
        `SELECT ${idAt(type, "t")}::text AS id FROM "${accessRegistry.types[type].table}" t
          WHERE ${ownedBy(type, "t")} ORDER BY ${idAt(type, "t")}`,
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
    return answer(whyEnded(error));
  }
  return answer(null);
}

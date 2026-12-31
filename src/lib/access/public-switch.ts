import "server-only";

import type { OpenedThing } from "@/lib/access/load";
import {
  publicEntryStands,
  type PublicRule,
  type PublicSwitch,
} from "@/lib/access/public-follows";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import { writeThing } from "@/lib/access/write";
import {
  assertInTransaction,
  isPublic,
  levelOf,
  loadEntries,
  loadThing,
  quoteIdentifier,
  type AccessThing,
  type Caller,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { ServiceError } from "@/lib/service-errors";

export type { PublicRule, PublicSwitch } from "@/lib/access/public-follows";

/**
 * Is this open to people without an account, right now (Dev #453, contract 5.5
 * and 24y.8)? Two things have to say yes, and they belong to different people:
 *
 *   the entry   "everybody with the link" on the list. The owner's alone, at
 *               the screen: how wide the audience is.
 *   the column  the Lab's own switch (active, published). Whoever may change
 *               the thing pauses it and starts it again while the entry stands.
 *
 * The third part, `publicFollows`, hangs on the registry: when the entry goes,
 * the column goes off (public-follows.ts).
 */

/**
 * 409, and its own class so that a screen can say it in its own words: the thing
 * is not open to everybody with the link, and this person cannot open it.
 */
export class NotPublicError extends ServiceError {
  constructor() {
    super(
      "conflict",
      "It is not open to everybody with the link. Only its owner can open it, in the pages of this Lab.",
    );
    this.name = "NotPublicError";
  }
}

/** The thing as if nothing hid it: who may learn that it cannot be opened right now is a question of its list. */
const withoutMarks = (thing: AccessThing): AccessThing => ({
  ...thing,
  deletedAt: null,
  lockedAt: null,
});

const isHidden = (thing: AccessThing): boolean =>
  thing.deletedAt !== null || thing.lockedAt !== null || thing.held === true;

const conflict = (message: string): ServiceError =>
  new ServiceError("conflict", message);

async function lockRow(
  sql: SqlExecutor,
  type: string,
  id: string,
  mode: "SHARE" | "UPDATE",
): Promise<void> {
  const { table, columns, idType } = accessRegistry.types[type as AccessType];
  await sql.query(
    `SELECT 1 FROM ${quoteIdentifier(table)}
      WHERE ${quoteIdentifier(columns.id)} = $1::text${idType === "uuid" ? "::uuid" : ""} FOR ${mode}`,
    [id],
  );
}

/**
 * Switches the thing on or off for everybody with the link. Inside `withAccessTx`,
 * after `requireThing`; the service asks `assertWritesOpen` before it and calls
 * `accessChanged` after it, as with every write.
 *
 * `on`  While the entry stands, `change` is enough, for a chat as well. Without
 *       it only the owner at the screen gets through, and the entry and the
 *       column are written together: 403 for a program, `NotPublicError` for
 *       everybody else. 409 in the trash, under a lock, at rest and for a thing
 *       made from others.
 * `off` Needs `change` and touches the column alone. The entry stays; taking it
 *       away is done in the dialog.
 *
 * `waiting`: somebody whose thing this one works with was asked and has not
 * agreed. Nothing is open. Commit all the same, or nobody was asked. A thing
 * that works with one of ANOTHER product is refused here without an entry: only
 * the dialog can ask there. Once it stands, this switch does the rest.
 *
 * `on` speaks of the switch. A date ahead still keeps the page closed.
 */
export async function switchPublic<Row>(
  sql: SqlExecutor,
  caller: Caller,
  opened: OpenedThing,
  sw: PublicSwitch<Row>,
  on: boolean,
): Promise<{ state: "on" | "off" | "waiting" }> {
  const { type, id, parentId, organisationId } = opened.thing;
  if (type !== sw.type)
    throw new TypeError(`The switch of "${sw.type}" got a "${type}".`);
  const notFound = () => new ServiceError("not_found", "Not found.");
  if (organisationId !== caller.organisationId) throw notFound();
  // Without one the lock ends with its own statement, and the entry could stand without the column.
  await assertInTransaction(sql);

  // What was opened may be old. First what it lies in, then the thing: the order of every write of a list.
  const container = accessRegistry.types[sw.type].parent;
  if (container !== undefined && parentId !== null)
    await lockRow(sql, container.type, parentId, "SHARE");
  await lockRow(sql, type, id, "UPDATE");
  const ref = { type, id, organisationId };
  const now = await loadThing(sql, accessRegistry, ref);
  if (now === null) throw notFound();
  const { thing, parent } = now;
  if (thing.parentId !== parentId)
    throw conflict("Somebody changed it in the meantime. Load it again.");

  const level = levelOf(
    withoutMarks(thing),
    organisationId,
    caller,
    parent && withoutMarks(parent),
  );
  if (level === null) throw notFound();
  if (level !== "change" && level !== "owner")
    throw new ServiceError("forbidden", 'This needs the level "change" on it.');

  if (!on) {
    await sw.setColumn(sql, id, false);
    return { state: "off" };
  }
  const hidden = isHidden(thing) || (parent !== null && isHidden(parent));
  if (hidden || thing.sources !== undefined)
    throw conflict("This is not possible in its current state.");

  if (!(await publicEntryStands(sql, ref, sw.level))) {
    if (caller.humanPresent !== true)
      throw new ServiceError(
        "forbidden",
        "Only the owner opens it to everybody with the link, in the pages of this Lab.",
      );
    if (level !== "owner") throw new NotPublicError();
    await writeThing(sql, {
      ref,
      caller,
      op: "patch",
      patch: {
        expectedVersion: opened.thing.accessVersion,
        public: sw.level,
      },
      checked: new Map(),
    });
    // Asked again, not concluded: an entry that waits for somebody's yes is not on the list.
    if (!(await publicEntryStands(sql, ref, sw.level)))
      return { state: "waiting" };
  }
  await sw.setColumn(sql, id, true);
  return { state: "on" };
}

/**
 * May the public page show this row? Entry, trash, lock and what it lies in,
 * then the Lab's `ready`. The one question of every public page, asked at every
 * visit: the column alone never opens anything.
 *
 * `organisationId` is that of the ROW, never one from the request. The thing is
 * read again from the database, so the row needs no more than its id and what
 * `ready` reads.
 *
 * `public` is never inherited: a part needs an entry of its own. Whether the
 * thing around it has to be public as well is a second call with that one.
 */
export async function openToPublic<Row extends object>(
  sql: SqlExecutor,
  organisationId: string,
  row: Row,
  sw: PublicRule<Row>,
  now: Date = new Date(),
): Promise<boolean> {
  const column = accessRegistry.types[sw.type].columns.id;
  const id = (row as Record<string, unknown>)[column];
  if (typeof id !== "string" && typeof id !== "number")
    throw new TypeError(
      `The row of type "${sw.type}" came without "${column}".`,
    );
  const ref = { type: sw.type, id: String(id), organisationId };
  const found = await loadThing(sql, accessRegistry, ref);
  if (found === null) return false;
  const entries = await loadEntries(sql, ref);
  if (!isPublic(found.thing, entries, sw.level, found.parent)) return false;
  // Not "truthy": a condition that answers with a promise would open everything.
  return sw.ready(row, now) === true;
}

/**
 * What leaves with a public page: the named fields and nothing else. A field not
 * named does not exist for the reader. A named field goes out whole, so name no
 * relation: build its parts with a call of their own.
 */
export function publicParts<Row extends object, Name extends keyof Row>(
  row: Row,
  names: readonly Name[],
): Pick<Row, Name> {
  return Object.fromEntries(
    names
      .filter((name) => Object.hasOwn(row, name))
      .map((name) => [name, row[name]]),
  ) as Pick<Row, Name>;
}

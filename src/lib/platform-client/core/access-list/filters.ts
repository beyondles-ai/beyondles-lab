/**
 * The rule as a filter, for lists, search in the database, counts and exports
 * (SPEC-access-core 9.2 to 9.4): `whereAccess` for Prisma, `sqlAccess` for plain SQL.
 *
 * Both are the same truth as `levelOf` and `inTrashView`; a property test compares them. They
 * differ in one thing only: a filter cannot throw for a parent nobody loaded, so the parent's
 * conditions are always part of the statement as soon as the type has a parent.
 *
 * They judge the list of the thing and of its parent, never what the thing is made from (5.4). A
 * list of a type that declares `sources` therefore needs the ids of `ids.ts` beside them.
 */
import { levelThroughOwn } from "./levels";
import { countingPrincipals } from "./principals";
import {
  AccessUsageError,
  type AccessFieldName,
  type AccessFieldNames,
  type Caller,
  type ColumnMap,
  type MinLevel,
  type SqlAccessOptions,
  type SqlFragment,
  type StoredLevel,
  type WhereAccessOptions,
} from "./types";

/** No stored key equals it, because every stored key contains `=`. */
const NOTHING: readonly string[] = ["none"];

const LEVELS_FROM: Readonly<Record<MinLevel, readonly StoredLevel[]>> = {
  see: ["see", "use", "change"],
  use: ["use", "change"],
  change: ["change"],
  own: [],
};

/**
 * Every stored key that gives this caller at least `min` (9.2). Never empty: an empty list is
 * where a careless query turns "nothing" into "no filter", so "nothing" is `["none"]`.
 *
 * With `organisationId`, principals of another organisation are left out; the filters below
 * always pass the whole caller. For a run pass `reach` and `personUserId` as well: without them it
 * gets nothing through what a group of the product owns.
 */
export function matchKeys(
  caller: Pick<Caller, "principals" | "callerKind"> &
    Partial<Pick<Caller, "organisationId" | "emergency" | "reach" | "personUserId">>,
  min: MinLevel,
): string[] {
  if (!Object.prototype.hasOwnProperty.call(LEVELS_FROM, min)) {
    throw new AccessUsageError("LEVEL_INVALID", `"${String(min)}" is no minimum level.`);
  }
  const keys: string[] = [];
  for (const { principal, kind } of countingPrincipals(caller)) {
    for (const level of LEVELS_FROM[min]) keys.push(`${principal}=${level}`);
    // An own thing is `owner` for a human and `change` for an agent, so it fits every minimum but
    // `own` for the second.
    const own = levelThroughOwn(caller, kind);
    if (own === "owner" || (own === "change" && min !== "own")) keys.push(`${principal}=own`);
  }
  return keys.length === 0 ? [...NOTHING] : keys.sort();
}

interface Keys {
  /** At least the wanted level. */
  wanted: string[];
  /** Trash view: mine, and what I may still change. */
  own: string[];
  change: string[];
  trashedBy: string | null;
}

/** One place that decides who matches nothing at all, for both forms of the filter. */
function keysFor(orgId: string, caller: Caller, min: MinLevel, trash: "only" | undefined): Keys {
  const wanted = matchKeys(caller, min);
  const nothing: Keys = {
    wanted: [...NOTHING],
    own: [...NOTHING],
    change: [...NOTHING],
    trashedBy: null,
  };
  if (caller.organisationId !== orgId) return nothing;
  if (trash === undefined) return { ...nothing, wanted };
  // The trash view belongs to a person. An agent, a run or a key has none.
  if (caller.callerKind !== "human" || countingPrincipals(caller).length === 0) return nothing;
  return {
    wanted,
    own: matchKeys(caller, "own"),
    change: matchKeys(caller, "change"),
    trashedBy: caller.personUserId,
  };
}

function assertTrash(trash: unknown): asserts trash is "only" | undefined {
  if (trash !== undefined && trash !== "only") {
    throw new AccessUsageError("FILTER_INVALID", 'The option trash is "only" or absent.');
  }
}

/* ------------------------------------------------------------------------------ Prisma */

type Where = Record<string, unknown>;

function fieldName(fields: AccessFieldNames | undefined, field: AccessFieldName): string {
  const name = fields?.[field];
  if (name === undefined) return field;
  // Leaving out any other condition would open trashed, locked or foreign things.
  if (name === null || name === "") {
    throw new AccessUsageError("FILTER_INVALID", `The field ${field} cannot be left out.`);
  }
  return name;
}

function organisation(fields: AccessFieldNames | undefined, orgId: string): Where {
  return fields?.organisationId === null ? {} : { [fieldName(fields, "organisationId")]: orgId };
}

/**
 * The filter for Prisma (9.3), always of the form `{ AND: [ … ] }`.
 *
 * Combine it as `AND: [whereAccess(…), ownFilter]` and never spread it: a spread `OR` or `AND`
 * is overwritten by the next one, and then the access condition is gone without an error.
 */
export function whereAccess(
  orgId: string,
  caller: Caller,
  min: MinLevel,
  options: WhereAccessOptions = {},
): Record<string, unknown> {
  assertTrash(options.trash);
  const { parent, fields } = options;
  if (parent !== undefined && (typeof parent.relation !== "string" || parent.relation === "")) {
    throw new AccessUsageError("FILTER_INVALID", "A contained thing needs the name of the relation.");
  }
  const keys = keysFor(orgId, caller, min, options.trash);
  const accessKeys = fieldName(fields, "accessKeys");
  const parentFields = parent?.fields ?? fields;

  /** The key on the thing itself, or on the parent while the thing inherits. */
  const matching = (wanted: string[]): Where[] => {
    const own = { [accessKeys]: { hasSome: wanted } };
    if (parent === undefined) return [own];
    const above = { [fieldName(parentFields, "accessKeys")]: { hasSome: wanted } };
    return [own, { [fieldName(fields, "inherits")]: true, [parent.relation]: above }];
  };
  const around = (condition: Where): Where[] => {
    if (parent === undefined) return [];
    if (parent.required) return [{ [parent.relation]: condition }];
    return [{ OR: [{ [parent.relation]: { is: null } }, { [parent.relation]: { is: condition } }] }];
  };

  if (options.trash === "only") {
    const branches = matching(keys.own);
    if (keys.trashedBy !== null) {
      branches.push({
        [fieldName(fields, "deletedBy")]: keys.trashedBy,
        OR: matching(keys.change),
      });
    }
    return {
      AND: [
        {
          ...organisation(fields, orgId),
          [fieldName(fields, "lockedAt")]: null,
          [fieldName(fields, "deletedAt")]: { not: null },
        },
        ...around({
          ...organisation(parentFields, orgId),
          [fieldName(parentFields, "lockedAt")]: null,
        }),
        { OR: branches },
      ],
    };
  }

  const live = (names: AccessFieldNames | undefined): Where => ({
    ...organisation(names, orgId),
    [fieldName(names, "deletedAt")]: null,
    [fieldName(names, "lockedAt")]: null,
  });
  const found = matching(keys.wanted);
  return {
    AND: [
      live(fields),
      ...around(live(parentFields)),
      found.length === 1 ? (found[0] as Where) : { OR: found },
    ],
  };
}

/* --------------------------------------------------------------------------------- SQL */

/** A name from the registry, quoted. Input never gets here, and a wrong name still cannot end it. */
export function quoteIdentifier(name: string): string {
  if (typeof name !== "string" || name === "" || name.includes("\u0000")) {
    throw new AccessUsageError("FILTER_INVALID", "This is no column name.");
  }
  return `"${name.replace(/"/g, '""')}"`;
}

const ALIAS = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The same filter as SQL (9.4), in parentheses, with its own parameters. `nextParam` is the
 * number the query goes on with.
 *
 * Parameters: `[orgId, keys]`, in the trash view `[orgId, ownKeys, changeKeys, personUserId]`.
 * `orgId` is left out, and the numbers close up, when no column needs it.
 */
export function sqlAccess(
  orgId: string,
  caller: Caller,
  min: MinLevel,
  options: SqlAccessOptions,
): SqlFragment {
  assertTrash(options.trash);
  const { alias, columns, parent } = options;
  for (const name of parent === undefined ? [alias] : [alias, parent.alias]) {
    // Lower case only: a quoted alias must be the one the query wrote without quotes.
    if (typeof name !== "string" || !ALIAS.test(name)) {
      throw new AccessUsageError("FILTER_INVALID", "An alias is a lower-case SQL name.");
    }
  }
  if (parent !== undefined && parent.alias === alias) {
    throw new AccessUsageError("FILTER_INVALID", "The thing and its parent need two aliases.");
  }
  if (!Number.isInteger(options.firstParam) || options.firstParam < 1) {
    throw new AccessUsageError("FILTER_INVALID", "firstParam is a whole number from 1 on.");
  }
  const keys = keysFor(orgId, caller, min, options.trash);

  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${options.firstParam + params.length - 1}`;
  };
  const column = (owner: { alias: string; columns: ColumnMap }, name: keyof ColumnMap): string =>
    `"${owner.alias}".${quoteIdentifier(owner.columns[name] as string)}`;
  const thing = { alias, columns };

  const needsOrg =
    columns.organisationId !== null || (parent !== undefined && parent.columns.organisationId !== null);
  const org = needsOrg ? bind(orgId) : "";
  const inOrganisation = (owner: { alias: string; columns: ColumnMap }): string[] =>
    owner.columns.organisationId === null ? [] : [`${column(owner, "organisationId")} = ${org}`];

  const matching = (placeholder: string): string => {
    const own = `${column(thing, "accessKeys")} && ${placeholder}::text[]`;
    if (parent === undefined) return own;
    const above = `${column(parent, "accessKeys")} && ${placeholder}::text[]`;
    return `(${own} OR (${column(thing, "inherits")} AND ${above}))`;
  };
  const around = (marks: ReadonlyArray<"deletedAt" | "lockedAt">): string[] => {
    if (parent === undefined) return [];
    const condition = [
      ...inOrganisation(parent),
      ...marks.map((mark) => `${column(parent, mark)} IS NULL`),
    ].join(" AND ");
    // Required: said out loud, so a LEFT JOIN written by mistake cannot let a row without its
    // parent through.
    const id = column(parent, "id");
    return parent.required
      ? [`${id} IS NOT NULL AND ${condition}`]
      : [`(${id} IS NULL OR (${condition}))`];
  };

  let conditions: string[];
  if (options.trash === "only") {
    const own = bind(keys.own);
    const change = bind(keys.change);
    const person = bind(keys.trashedBy);
    conditions = [
      ...inOrganisation(thing),
      `${column(thing, "lockedAt")} IS NULL`,
      `${column(thing, "deletedAt")} IS NOT NULL`,
      ...around(["lockedAt"]),
      // Without a person the comparison with NULL is never true: that branch finds nothing.
      `(${matching(own)} OR (${column(thing, "deletedBy")} = ${person} AND ${matching(change)}))`,
    ];
  } else {
    const wanted = bind(keys.wanted);
    conditions = [
      ...inOrganisation(thing),
      `${column(thing, "deletedAt")} IS NULL`,
      `${column(thing, "lockedAt")} IS NULL`,
      ...around(["deletedAt", "lockedAt"]),
      matching(wanted),
    ];
  }
  return {
    text: `(${conditions.join(" AND ")})`,
    params,
    nextParam: options.firstParam + params.length,
  };
}

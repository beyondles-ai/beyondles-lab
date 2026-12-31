import ts from "typescript";

import {
  ACCESS_REASON_MIN_LENGTH,
  type ReasonList,
} from "@/lib/doors/access-checks";
import type { AccessRegistry } from "@/lib/platform-client/core/access-list";

/**
 * Does a query without the access rule leave out what lies in the trash or is
 * locked (Dev #453)? Else a job mails, imports or pays for a thing its owner has
 * thrown away. A frame file: the same in every Lab, read by
 * `tests/unit/hidden-rows.test.ts`. The Lab's reasons stand in
 * `src/server/access/sees-hidden.ts`.
 *
 * It starts from `src/server/access-unfiltered.ts`, which names every function
 * with such a query, also in a service a job calls. Each query of that function
 * on a table of the registry has to say both:
 *
 *   Prisma  `deletedAt: null` and `lockedAt: null` in its `where`, or in an `AND`
 *           of it, or `NOT_HIDDEN` of src/lib/access/jobs-wait.ts
 *   SQL     the two columns with `IS NULL`, joined with `AND`
 *
 * A thing inside another one is hidden with it: such a query asks for the parent
 * too, through the relation, a join or `EXISTS`.
 *
 * What it is not: it reads text, and it errs on the side of being red. A condition
 * that comes from another function, a parameter or a variable that changes is not
 * seen, and neither is one a thing WITHOUT a parent has to pass (`parent is empty
 * or …`). Such a function goes into the list with its reason. A Prisma `include`
 * of a listed table is not looked at. That closed organisations are left out is
 * the matter of `openOrganisationsOnly`, not of this check.
 */
export interface HiddenTable {
  /** SQL name: `notes`. */
  table: string;
  /** Prisma client member: `note`. `null` when the Lab reaches the table through SQL only. */
  model: string | null;
  /** The names in the database. */
  columns: { deletedAt: string; lockedAt: string };
  /** For a type that lies in another one of the same list. */
  parent?: { table: string; relation: string | null };
}

export interface HiddenCheckOptions {
  /** `ACCESS_UNFILTERED`. */
  unfiltered: ReasonList;
  /** `SEES_HIDDEN`. */
  seesHidden: ReasonList;
  read(file: string): string;
  tables: readonly HiddenTable[];
}

/** The tables of the registry. `schema` is the text of `prisma/schema.prisma`: there stands how a model is called. */
export function hiddenTables(
  registry: Pick<AccessRegistry, "types">,
  schema: string,
): HiddenTable[] {
  const models = new Map<string, string>();
  for (const [, name, body] of schema.matchAll(
    /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm,
  ))
    models.set(
      /^\s*@@map\("([^"]+)"\)/m.exec(body)?.[1] ?? name,
      name.charAt(0).toLowerCase() + name.slice(1),
    );
  return Object.values(registry.types).map(({ table, columns, parent }) => ({
    table,
    model: models.get(table) ?? null,
    columns: { deletedAt: columns.deletedAt, lockedAt: columns.lockedAt },
    ...(parent === undefined
      ? {}
      : {
          parent: {
            table: registry.types[parent.type].table,
            relation: parent.relation ?? null,
          },
        }),
  }));
}

type State = "deletedAt" | "lockedAt";
const STATES: readonly State[] = ["deletedAt", "lockedAt"];

/* ------------------------------------------------------------------- Prisma */

/** The same methods as in the check "guard unfiltered" of `src/lib/doors/access-checks.ts`. */
const QUERY_METHODS = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "findUnique",
  "findUniqueOrThrow",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

const CONDITION = "NOT_HIDDEN";
const CONDITION_FROM =
  /^(?:@\/lib\/access|(?:\.{1,2}\/)+(?:[\w-]+\/)*)\/?jobs-wait(?:\.[cm]?[jt]s)?$/;

/** What stands under a key: an expression, the `null` of `NOT_HIDDEN`, or nothing. */
type Found =
  { known: true; value: ts.Expression | "null" | undefined } | { known: false };
const NOTHING: Found = { known: true, value: undefined };
const UNKNOWN: Found = { known: false };

function unwrap(node: ts.Expression): ts.Expression {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isNonNullExpression(inner)
  )
    inner = inner.expression;
  return inner;
}

const nameOf = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;

function namesIn(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((one) =>
    ts.isBindingElement(one) ? namesIn(one.name) : [],
  );
}

/** What a name means where it is used: the value of a `const`, the shared condition, or nobody can tell. */
type Meaning = { init: ts.Expression } | "condition" | null;

function meaningIn(scope: ts.Node, name: string): Meaning | undefined {
  if (ts.isFunctionLike(scope))
    return scope.parameters.some((one) => namesIn(one.name).includes(name))
      ? null
      : undefined;
  if (ts.isCatchClause(scope))
    return scope.variableDeclaration &&
      namesIn(scope.variableDeclaration.name).includes(name)
      ? null
      : undefined;
  const lists: ts.VariableDeclarationList[] = [];
  if (
    (ts.isForStatement(scope) ||
      ts.isForOfStatement(scope) ||
      ts.isForInStatement(scope)) &&
    scope.initializer &&
    ts.isVariableDeclarationList(scope.initializer)
  )
    return scope.initializer.declarations.some((one) =>
      namesIn(one.name).includes(name),
    )
      ? null
      : undefined;
  const statements =
    ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)
      ? scope.statements
      : ts.isCaseBlock(scope)
        ? scope.clauses.flatMap((clause) => [...clause.statements])
        : [];
  for (const statement of statements) {
    if (ts.isVariableStatement(statement))
      lists.push(statement.declarationList);
    else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    )
      return null;
    else if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const one = bindings.elements.find(({ name: own }) => own.text === name);
      if (one === undefined) continue;
      return (one.propertyName ?? one.name).text === CONDITION &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        CONDITION_FROM.test(statement.moduleSpecifier.text)
        ? "condition"
        : null;
    }
  }
  for (const list of lists)
    for (const one of list.declarations) {
      if (!namesIn(one.name).includes(name)) continue;
      return list.flags & ts.NodeFlags.Const &&
        ts.isIdentifier(one.name) &&
        one.initializer
        ? { init: one.initializer }
        : null;
    }
  return undefined;
}

/** Names whose content is changed somewhere in the file: what a constant of that name holds is not known. */
function changedNames(source: ts.SourceFile): ReadonlySet<string> {
  const changed = new Set<string>();
  const root = (node: ts.Expression): void => {
    let inner = unwrap(node);
    if (
      !ts.isPropertyAccessExpression(inner) &&
      !ts.isElementAccessExpression(inner)
    )
      return;
    while (
      ts.isPropertyAccessExpression(inner) ||
      ts.isElementAccessExpression(inner)
    )
      inner = unwrap(inner.expression);
    if (ts.isIdentifier(inner)) changed.add(inner.text);
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      root(node.left);
    else if (ts.isDeleteExpression(node)) root(node.expression);
    else if (
      ts.isCallExpression(node) &&
      /^(?:Object|Reflect)\./.test(node.expression.getText(source))
    ) {
      const [first] = node.arguments;
      if (
        first &&
        ts.isIdentifier(first) &&
        /\.(?:assign|set|defineProperty|deleteProperty)$/.test(
          node.expression.getText(source),
        )
      )
        changed.add(first.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return changed;
}

/** Reads the conditions of one file. */
function conditionsOf(source: ts.SourceFile) {
  const changed = changedNames(source);

  function meaning(use: ts.Identifier): Meaning {
    for (let scope: ts.Node = use.parent; scope; scope = scope.parent) {
      const found = meaningIn(scope, use.text);
      if (found === undefined) continue;
      return found !== null && changed.has(use.text) ? null : found;
    }
    return null;
  }

  /** What an object holds under a key in the end. The last one wins, as it does when the code runs. */
  function under(node: ts.Expression, key: string, depth = 0): Found {
    const value = unwrap(node);
    if (depth > 8) return UNKNOWN;
    if (ts.isIdentifier(value)) {
      const found = meaning(value);
      if (found === null) return UNKNOWN;
      if (found === "condition")
        return STATES.includes(key as State)
          ? { known: true, value: "null" }
          : NOTHING;
      return under(found.init, key, depth + 1);
    }
    // `...(due ? { due } : {})` is known only as far as it says nothing about the key.
    const ways = ts.isConditionalExpression(value)
      ? [value.whenTrue, value.whenFalse]
      : ts.isBinaryExpression(value) &&
          value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        ? [value.right]
        : null;
    if (ways !== null)
      return ways.every((way) => {
        const found = under(way, key, depth + 1);
        return found.known && found.value === undefined;
      })
        ? NOTHING
        : UNKNOWN;
    if (!ts.isObjectLiteralExpression(value)) return UNKNOWN;
    let state: Found = NOTHING;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = under(property.expression, key, depth + 1);
        if (!spread.known || spread.value !== undefined) state = spread;
        continue;
      }
      const name = nameOf(property.name);
      if (name === null) state = UNKNOWN;
      else if (name === key)
        state = ts.isPropertyAssignment(property)
          ? { known: true, value: property.initializer }
          : ts.isShorthandPropertyAssignment(property)
            ? { known: true, value: property.name }
            : UNKNOWN;
    }
    return state;
  }

  /** Is there, for every row of this `where`, a condition under one of the keys that passes? `OR` and `NOT` never count. */
  function holds(
    node: ts.Expression,
    keys: readonly string[],
    passes: (value: ts.Expression | "null") => boolean,
    depth = 0,
  ): boolean {
    const where = unwrap(node);
    if (depth > 8) return false;
    if (ts.isConditionalExpression(where))
      return [where.whenTrue, where.whenFalse].every((way) =>
        holds(way, keys, passes, depth + 1),
      );
    if (ts.isIdentifier(where)) {
      const found = meaning(where);
      if (found !== null && found !== "condition")
        return holds(found.init, keys, passes, depth + 1);
    }
    for (const key of keys) {
      const found = under(where, key);
      if (found.known && found.value !== undefined && passes(found.value))
        return true;
    }
    const and = under(where, "AND");
    if (!and.known || and.value === undefined || and.value === "null")
      return false;
    let list = unwrap(and.value);
    if (ts.isIdentifier(list)) {
      const found = meaning(list);
      if (found !== null && found !== "condition") list = unwrap(found.init);
    }
    return (ts.isArrayLiteralExpression(list) ? [...list.elements] : [list])
      .filter((one) => !ts.isSpreadElement(one))
      .some((one) => holds(one, keys, passes, depth + 1));
  }

  const isNull = (value: ts.Expression | "null"): boolean => {
    if (value === "null") return true;
    const inner = unwrap(value);
    if (inner.kind === ts.SyntaxKind.NullKeyword) return true;
    if (!ts.isObjectLiteralExpression(inner) || inner.properties.length !== 1)
      return false;
    const equals = under(inner, "equals");
    return (
      equals.known &&
      equals.value !== undefined &&
      equals.value !== "null" &&
      unwrap(equals.value).kind === ts.SyntaxKind.NullKeyword
    );
  };

  const missing = (where: ts.Expression, { columns }: HiddenTable): State[] =>
    STATES.filter((state) => !holds(where, [state, columns[state]], isNull));

  return {
    meaning,
    missing(args: ts.Expression | undefined, table: HiddenTable): State[] {
      const where = args === undefined ? NOTHING : under(args, "where");
      return where.known && where.value !== undefined && where.value !== "null"
        ? missing(where.value, table)
        : [...STATES];
    },
    parentAsked(
      args: ts.Expression | undefined,
      relation: string,
      parent: HiddenTable,
    ): boolean {
      const where = args === undefined ? NOTHING : under(args, "where");
      if (!where.known || where.value === undefined || where.value === "null")
        return false;
      return holds(where.value, [relation], (value) => {
        if (value === "null") return false;
        const is = under(value, "is");
        const inner =
          is.known && is.value !== undefined && is.value !== "null"
            ? is.value
            : value;
        return missing(inner, parent).length === 0;
      });
    },
  };
}
type Conditions = ReturnType<typeof conditionsOf>;

/* ---------------------------------------------------------------------- SQL */

/** Stands in a text where a value comes in that is not known before it runs. */
const OPEN = "\u00a7";

interface Group {
  /** The text of this level. A bracket inside is `(<number of the child>#)`. */
  text: string;
  kids: Group[];
}

/** Without comments, texts in quotes and `CASE`, and with every bracket in a group of its own. */
function groupsOf(sql: string): Group {
  const clean = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--.*$/gm, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
  const root: Group = { text: "", kids: [] };
  const open = [root];
  for (const sign of clean) {
    const now = open[open.length - 1] as Group;
    if (sign === "(") {
      const kid: Group = { text: "", kids: [] };
      now.text += `(${now.kids.length}#`;
      now.kids.push(kid);
      open.push(kid);
    } else if (sign === ")") {
      if (open.length > 1) open.pop();
      (open[open.length - 1] as Group).text += ")";
    } else now.text += sign;
  }
  const withoutCase = (group: Group): void => {
    group.text = group.text.replace(/\bCASE\b[\s\S]*?\bEND\b/gi, OPEN);
    group.kids.forEach(withoutCase);
  };
  withoutCase(root);
  return root;
}

interface Reference {
  table: string;
  /** Under which name its columns may be asked for. */
  name: string;
  join: string | null;
  /** The text of its `ON`. */
  on: string;
}

const NO_ALIAS =
  /^(?:WHERE|SET|ON|USING|JOIN|LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|ORDER|GROUP|HAVING|LIMIT|OFFSET|FOR|RETURNING|WINDOW|FETCH|VALUES|DEFAULT|TABLESAMPLE)$/i;
const AFTER_FROM =
  /\b(?:WHERE|GROUP|ORDER|HAVING|LIMIT|RETURNING|WINDOW|SET)\b/i;

/** The tables one part of a statement reads or changes. Prose is told apart: capitals, or a complete statement. */
function referencesIn(part: string, statement: boolean): Reference[] {
  const flags = statement ? "gi" : "g";
  const table = String.raw`(?:ONLY\s+)?(?:"?[\w${OPEN}]+"?\s*\.\s*)?"?([\w${OPEN}]+)"?(?:\s+(?:AS\s+)?"?([a-z_]\w*)"?)?`;
  const found: Reference[] = [];
  const add = (hit: RegExpExecArray, join: string | null, on: string) => {
    const [, name = "", alias] = hit;
    found.push({
      table: name,
      name: alias === undefined || NO_ALIAS.test(alias) ? name : alias,
      join,
      on,
    });
  };
  const all = (lead: string) =>
    part.matchAll(new RegExp(`${lead}\\s+${table}`, flags));
  for (const hit of all(String.raw`(?<!\bDISTINCT\s+)\bFROM`)) {
    // `extract(year FROM x)` and `trim(x FROM y)` read no table.
    if (!/\b(?:SELECT|DELETE|UPDATE)\b/i.test(part.slice(0, hit.index)))
      continue;
    add(hit, null, "");
    const rest = part.slice(hit.index);
    const list = rest.slice(0, AFTER_FROM.exec(rest)?.index ?? rest.length);
    for (const next of list.matchAll(new RegExp(`,\\s*${table}`, flags)))
      add(next, null, "");
  }
  for (const hit of all(String.raw`(?<!\b(?:FOR|DO|KEY)\s+)\bUPDATE`))
    add(hit, null, "");
  for (const hit of all(
    String.raw`(?:\b(?:LEFT|RIGHT|FULL)(?:\s+OUTER)?\s+)?\bJOIN(?:\s+LATERAL)?`,
  )) {
    const rest = part.slice(hit.index + hit[0].length);
    const own = rest.slice(
      0,
      /\b(?:LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|JOIN|WHERE|GROUP|ORDER|HAVING|LIMIT|RETURNING)\b/i.exec(
        rest,
      )?.index ?? rest.length,
    );
    // An alias that was read as `ON` belongs to the condition.
    const on = /\bON\b/i.exec(`${hit[0].slice(-3)}${own}`);
    add(
      hit,
      /\b(LEFT|RIGHT|FULL)\b/i.exec(hit[0])?.[1]?.toUpperCase() ?? "INNER",
      on ? `${hit[0].slice(-3)}${own}`.slice(on.index + 2) : "",
    );
  }
  return found;
}

/** The conditions every row has to pass: this text and the brackets that hang on it with `AND`. Empty with an `OR`. */
function passedBy(
  text: string,
  group: Group,
): { text: string; group: Group }[] {
  if (/\bOR\b/i.test(text)) return [];
  const all = [{ text, group }];
  for (const hit of text.matchAll(/\((\d+)#\)/g)) {
    const kid = group.kids[Number(hit[1])];
    if (kid && /(?:^|\bAND)\s*$/i.test(text.slice(0, hit.index)))
      all.push(...passedBy(kid.text, kid));
  }
  return all;
}

const wherePart = (part: string): string => {
  const at = /\bWHERE\b/i.exec(part);
  if (at === null) return "";
  const rest = part.slice(at.index + at[0].length);
  return rest.slice(
    0,
    /\b(?:GROUP|ORDER|HAVING|LIMIT|OFFSET|FOR|RETURNING|WINDOW|FETCH)\b/i.exec(
      rest,
    )?.index ?? rest.length,
  );
};

const partsOf = (group: Group): string[] =>
  group.text.split(/\b(?:UNION|INTERSECT|EXCEPT)\b|;/i);

/** Every condition that holds for the rows of this reference. */
function conditionsOn(
  one: Reference,
  part: string,
  group: Group,
  asParent: boolean,
) {
  // The `ON` of an outer join takes away the partner, not the row itself.
  const byJoin =
    one.join === "INNER" || (one.join === "LEFT" && !asParent)
      ? passedBy(one.on, group)
      : [];
  return [...passedBy(wherePart(part), group), ...byJoin];
}

const escaped = (name: string): string =>
  name.replace(/[^\w]/g, (sign) => `\\${sign}`);

function missingInSql(
  one: Reference,
  part: string,
  group: Group,
  { columns }: HiddenTable,
  asParent = false,
): State[] {
  const conditions = conditionsOn(one, part, group, asParent);
  return STATES.filter((state) => {
    const says = new RegExp(
      String.raw`(?:^|\bAND)\s*(?:"?(\w+)"?\s*\.\s*)?"?${escaped(columns[state])}"?\s+IS\s+NULL\b(?!\s*(?:=|<|>|IS\b|::|\|))`,
      "gi",
    );
    return !conditions.some(({ text }) =>
      [...text.matchAll(says)].some(
        ([, name]) =>
          name === undefined || name.toLowerCase() === one.name.toLowerCase(),
      ),
    );
  });
}

const sameTable = (one: Reference, { table }: HiddenTable): boolean =>
  one.table.toLowerCase() === table.toLowerCase();

function parentAskedInSql(
  one: Reference,
  part: string,
  group: Group,
  parent: HiddenTable,
): boolean {
  const asked = (text: string, inside: Group): boolean =>
    referencesIn(text, true).some(
      (other) =>
        sameTable(other, parent) &&
        missingInSql(other, text, inside, parent, true).length === 0,
    );
  if (asked(part, group)) return true;
  return conditionsOn(one, part, group, false).some(({ text, group: inside }) =>
    [...text.matchAll(/\((\d+)#\)/g)].some((hit) => {
      const before = text.slice(0, hit.index);
      const kid = inside.kids[Number(hit[1])];
      return (
        kid !== undefined &&
        /\b(?:EXISTS|IN)\s*$/i.test(before) &&
        !/\bNOT\s+(?:EXISTS|IN)\s*$/i.test(before) &&
        partsOf(kid).every((other) => asked(other, kid))
      );
    }),
  );
}

/* --------------------------------------------------------------- the check */

/** The functions of a file by the names `access-unfiltered.ts` uses: what is declared at the top, and the rest as `(module)`. */
function functionsOf(source: ts.SourceFile): Map<string, ts.Node[]> {
  const found = new Map<string, ts.Node[]>([["(module)", []]]);
  for (const statement of source.statements) {
    let name = "(module)";
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
      name = statement.name?.text ?? "default";
    else if (ts.isVariableStatement(statement)) {
      const [first] = statement.declarationList.declarations;
      if (first && ts.isIdentifier(first.name)) name = first.name.text;
    }
    found.set(name, [...(found.get(name) ?? []), statement]);
  }
  return found;
}

/** The text of a string that is put together from parts, `null` for anything else. */
function textOf(
  node: ts.Expression,
  conditions: Conditions,
  depth = 0,
): string | null {
  const value = unwrap(node);
  if (depth > 8) return null;
  const part = (one: ts.Expression) =>
    textOf(one, conditions, depth + 1) ?? OPEN;
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isTaggedTemplateExpression(value)) return part(value.template);
  if (ts.isTemplateExpression(value))
    return (
      value.head.text +
      value.templateSpans
        .map((span) => part(span.expression) + span.literal.text)
        .join("")
    );
  if (
    ts.isBinaryExpression(value) &&
    value.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const [left, right] = [value.left, value.right].map((one) =>
      textOf(one, conditions, depth + 1),
    );
    return left === null && right === null
      ? null
      : `${left ?? OPEN}${right ?? OPEN}`;
  }
  if (ts.isIdentifier(value) && depth > 0) {
    const found = conditions.meaning(value);
    return found !== null && found !== "condition"
      ? textOf(found.init, conditions, depth + 1)
      : null;
  }
  return null;
}

/** What is wrong, in words. Empty = every query leaves hidden rows out, or says why not. */
export function hiddenRowProblems({
  unfiltered,
  seesHidden,
  read,
  tables,
}: HiddenCheckOptions): string[] {
  const problems: string[] = [];
  const say = (text: string) => void problems.push(`(hidden) ${text}`);
  const listed = (key: string) => Object.hasOwn(seesHidden, key);
  const parentOf = ({ parent }: HiddenTable) =>
    parent && tables.find(({ table }) => table === parent.table);

  /** What one function does wrong, and how many queries it has. `null` = there is no such function. */
  function look(key: string): { wrong: string[]; queries: number } | null {
    const at = key.lastIndexOf("#");
    const [file, name] = [key.slice(0, at), key.slice(at + 1)];
    let source: ts.SourceFile;
    try {
      source = ts.createSourceFile(
        file,
        read(file),
        ts.ScriptTarget.Latest,
        true,
      );
    } catch {
      return null;
    }
    const nodes = functionsOf(source).get(name);
    if (nodes === undefined || nodes.length === 0) return null;
    const conditions = conditionsOf(source);
    const wrong: string[] = [];
    let queries = 0;

    const judge = (
      node: ts.Node,
      table: HiddenTable,
      missing: readonly State[],
      parentAsked: (parent: HiddenTable) => boolean,
    ) => {
      queries += 1;
      const place = `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
      const list = `leave them out (NOT_HIDDEN), or list "${key}" in src/server/access/sees-hidden.ts with a reason`;
      if (missing.length > 0)
        wrong.push(
          `${place}: ${name} reads ${table.table} also when ${missing
            .map((one) => (one === "deletedAt" ? "in the trash" : "locked"))
            .join(" or ")}; ${list}`,
        );
      const parent = parentOf(table);
      if (parent && !parentAsked(parent))
        wrong.push(
          `${place}: ${name} reads ${table.table} and does not ask whether the row of ${parent.table} it lies in is in the trash or locked; ${list}`,
        );
    };

    const modelOf = (
      node: ts.Expression,
      depth = 0,
    ): HiddenTable | undefined => {
      const value = unwrap(node);
      const member = ts.isPropertyAccessExpression(value)
        ? value.name.text
        : ts.isElementAccessExpression(value) &&
            ts.isStringLiteralLike(value.argumentExpression)
          ? value.argumentExpression.text
          : null;
      if (member !== null)
        return tables.find(({ model }) => model !== null && model === member);
      if (!ts.isIdentifier(value) || depth > 4) return undefined;
      const found = conditions.meaning(value);
      if (found !== null && found !== "condition")
        return modelOf(found.init, depth + 1);
      // `const { note } = db`
      return tables.find(({ model }) => model !== null && model === value.text);
    };

    const readSql = (node: ts.Node, text: string) => {
      const statement =
        /(?:^|\()\s*(?:select|with|insert|delete|update|explain)\b/i.test(text);
      const walk = (group: Group): void => {
        for (const part of partsOf(group))
          for (const one of referencesIn(part, statement)) {
            if (one.table.includes(OPEN)) {
              queries += 1;
              wrong.push(
                `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${name} names its table only when it runs, so nobody can check it; list "${key}" in src/server/access/sees-hidden.ts with a reason`,
              );
            }
            const table = tables.find((own) => sameTable(one, own));
            if (table)
              judge(node, table, missingInSql(one, part, group, table), (up) =>
                parentAskedInSql(one, part, group, up),
              );
          }
        group.kids.forEach(walk);
      };
      walk(groupsOf(text));
    };

    /** `inText`: a part of a text that was read as a whole already. */
    const visit = (node: ts.Node, inText: boolean): void => {
      let within = false;
      if (ts.isExpression(node)) {
        const text = textOf(node, conditions);
        if (text !== null) {
          if (!inText) readSql(node, text);
          within = true;
          if (ts.isTemplateExpression(node)) {
            // What stands in `${…}` may ask on its own.
            node.templateSpans.forEach((span) => visit(span.expression, false));
            return;
          }
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        QUERY_METHODS.has(node.expression.name.text)
      ) {
        const table = modelOf(node.expression.expression);
        if (table) {
          const [args] = node.arguments;
          judge(node, table, conditions.missing(args, table), (parent) =>
            table.parent?.relation
              ? conditions.parentAsked(args, table.parent.relation, parent)
              : false,
          );
        }
      }
      ts.forEachChild(node, (child) => visit(child, within));
    };
    nodes.forEach((node) => visit(node, false));
    return { wrong, queries };
  }

  for (const key of Object.keys(unfiltered)) {
    const found = look(key);
    if (found === null) {
      say(`"${key}" names no function of the code; remove or correct it`);
      continue;
    }
    if (found.queries === 0)
      found.wrong.push(
        `${key} has no query this check can read; list it in src/server/access/sees-hidden.ts with a reason`,
      );
    if (!listed(key)) found.wrong.forEach(say);
    else if (found.wrong.length === 0)
      say(`the line "${key}" is not needed (any more); remove it`);
  }
  for (const [key, reason] of Object.entries(seesHidden)) {
    if (!Object.hasOwn(unfiltered, key))
      say(
        `the line "${key}" names no function of src/server/access-unfiltered.ts`,
      );
    else if (
      typeof reason !== "string" ||
      reason.trim().length < ACCESS_REASON_MIN_LENGTH
    )
      say(
        `the line "${key}": the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`,
      );
  }
  return problems;
}

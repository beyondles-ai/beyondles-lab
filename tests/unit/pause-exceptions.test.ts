import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));

import { PAUSE_EXCEPTIONS } from "@/lib/access/maintenance";

/**
 * The two writes that do not ask whether the writes are open (Dev #453, contract
 * 24x.4): both happen while a request is let in, before anybody knows whether it
 * writes. The list is closed, and the two files write nothing beside it. Every
 * other door: tests/unit/pause-doors.test.ts.
 */
const WRITE =
  /^(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)$/;
const RAW = /^\$(executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe|transaction)$/;

/** Every single write of the two files, in the order of the code. */
const KNOWN: Readonly<Record<string, readonly string[]>> = {
  "src/lib/rbac.ts": [
    "ensureOrganisation organisation.upsert",
    "ensureOrganisation organisation.update",
    "ensureOrganisationById organisation.update",
    "ensureOrganisationById organisation.upsert",
  ],
  "src/lib/api-auth.ts": ["rememberUse apiKey.update"],
};

interface Write {
  inside: string;
  model: string;
  method: string;
  fields: string[];
}

const read = (file: string): string =>
  readFileSync(path.resolve(__dirname, "..", "..", file), "utf8");

/** The name behind the last dot, also written as `x["name"]`. */
function lastName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression)
  )
    return node.argumentExpression.text;
  return undefined;
}

/**
 * Every write in a file, whatever the client is called (`db`, `tx`, `prisma`):
 * the function it stands in, the model, and the fields it names.
 */
function writesOf(file: string, text = read(file)): Write[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Write[] = [];
  const walk = (node: ts.Node, inside: string): void => {
    const here =
      ts.isFunctionDeclaration(node) && node.name ? node.name.text : inside;
    const method = lastName(node);
    if (
      method !== undefined &&
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node))
    ) {
      const owner = node.expression;
      const called =
        ts.isCallExpression(node.parent) && node.parent.expression === node;
      // `note.update(…)` with a model taken out of the client before; without a call it is any word.
      const model =
        lastName(owner) ??
        (ts.isIdentifier(owner) && called ? owner.text : undefined);
      if (RAW.test(method))
        found.push({ inside: here, model: "raw", method, fields: [] });
      else if (model !== undefined && WRITE.test(method))
        found.push({
          inside: here,
          model,
          method,
          fields: called ? fieldsOf(node.parent as ts.CallExpression) : [UNKNOWN],
        });
    }
    ts.forEachChild(node, (child) => walk(child, here));
  };
  walk(source, "");
  return found;
}

/** What this check cannot read is no known field, so it is red. */
const UNKNOWN = "(not written out)";

/** The names in `create`, `update` and `data`. */
function fieldsOf(call: ts.CallExpression): string[] {
  const [input] = call.arguments;
  if (input === undefined || !ts.isObjectLiteralExpression(input))
    return [UNKNOWN];
  return input.properties.flatMap((part) => {
    if (part.name === undefined) return [UNKNOWN];
    if (!/^(create|update|data)$/.test(part.name.getText())) return [];
    if (ts.isShorthandPropertyAssignment(part)) return namesBehind(part.name);
    return ts.isPropertyAssignment(part)
      ? namesIn(part.initializer)
      : [UNKNOWN];
  });
}

function namesIn(value: ts.Expression): string[] {
  if (ts.isIdentifier(value)) return namesBehind(value);
  return ts.isObjectLiteralExpression(value)
    ? value.properties.map((one) => one.name?.getText() ?? UNKNOWN)
    : [UNKNOWN];
}

/** The fields of a constant of the same function: its type, its first value, and every `x.field`. */
function namesBehind(used: ts.Identifier): string[] {
  let scope: ts.Node = used;
  while (!ts.isFunctionDeclaration(scope) && !ts.isSourceFile(scope))
    scope = scope.parent;
  const names: string[] = [];
  let declared = false;
  const walk = (node: ts.Node): void => {
    ts.forEachChild(node, walk);
    if (!ts.isIdentifier(node) || node.text !== used.text || node === used)
      return;
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent)) {
      // `x.data` is a word of something else, `data.x` is a field.
      if (parent.expression === node) names.push(parent.name.text);
    } else if (ts.isVariableDeclaration(parent) && parent.name === node) {
      declared = true;
      const { type, initializer } = parent;
      if (type !== undefined)
        names.push(
          ...(ts.isTypeLiteralNode(type)
            ? type.members.map((one) => one.name?.getText() ?? UNKNOWN)
            : [UNKNOWN]),
        );
      if (initializer !== undefined) names.push(...namesIn(initializer));
    } else if (
      !(ts.isPropertyAssignment(parent) && parent.name === node) &&
      !(
        ts.isCallExpression(parent) &&
        parent.expression.getText() === "Object.keys"
      )
    ) {
      // Handed on, spread or replaced: somebody else may add a field.
      names.push(UNKNOWN);
    }
  };
  walk(scope);
  return declared ? names : [UNKNOWN];
}

/** What a file writes beyond its line: a write that is not known, or a field that is not named. */
function strays(file: string, text?: string): string[] {
  const left = [...(KNOWN[file] ?? [])];
  const fields =
    PAUSE_EXCEPTIONS.find((one) => one.file === file)?.fields ?? [];
  return writesOf(file, text).flatMap((one) => {
    const name = `${one.inside} ${one.model}.${one.method}`;
    const at = left.indexOf(name);
    if (at === -1) return [name];
    left.splice(at, 1);
    return one.fields
      .filter((field) => !fields.includes(field))
      .map((field) => `${name}: ${field}`);
  });
}

describe("what is written although the writes are closed", () => {
  it("is exactly the mirror row of the organisation and the last use of a key", () => {
    expect(
      PAUSE_EXCEPTIONS.map(({ file, functions, model, fields }) => ({
        file,
        functions,
        model,
        fields,
      })),
    ).toEqual([
      {
        file: "src/lib/rbac.ts",
        functions: ["ensureOrganisation", "ensureOrganisationById"],
        model: "organisation",
        fields: ["id", "slug", "name"],
      },
      {
        file: "src/lib/api-auth.ts",
        functions: ["rememberUse"],
        model: "apiKey",
        fields: ["lastUsedAt"],
      },
    ]);
    for (const { file, functions, model, fields } of PAUSE_EXCEPTIONS) {
      const writes = writesOf(file);
      // Each of them is still there, and nothing else in the file writes.
      expect(new Set(writes.map(({ inside }) => inside))).toEqual(
        new Set(functions),
      );
      expect(new Set(writes.map((one) => one.model))).toEqual(new Set([model]));
      for (const one of writes)
        for (const field of one.fields) expect(fields).toContain(field);
      expect(writes).toHaveLength(KNOWN[file]?.length ?? 0);
      expect(strays(file)).toEqual([]);
    }
  });

  const RBAC = "src/lib/rbac.ts";
  const SAVE = "await db.organisation.update({ where: { id }, data });";
  const FIELD = "data.name = name;";
  const inUpdate = (field: string) =>
    `ensureOrganisation organisation.update: ${field}`;

  it.each([
    [
      "a field set on the constant",
      FIELD,
      `${FIELD}\n  data.plan = "x";`,
      [inUpdate("plan")],
    ],
    [
      "a field in the type of the constant",
      "const data: { slug?: string;",
      "const data: { plan?: string; slug?: string;",
      [inUpdate("plan")],
    ],
    [
      "a constant somebody else fills",
      FIELD,
      `${FIELD}\n  Object.assign(data, more);`,
      [inUpdate(UNKNOWN)],
    ],
    [
      "a field beside the spread constant",
      SAVE,
      "await db.organisation.update({ where: { id }, data: { ...data, plan } });",
      [inUpdate(UNKNOWN), inUpdate("plan")],
    ],
    [
      "a write through tx",
      SAVE,
      `${SAVE}\n  await tx.note.updateMany({ data: { title } });`,
      ["ensureOrganisation note.updateMany"],
    ],
    [
      "a write through prisma, written with brackets",
      SAVE,
      `${SAVE}\n  await prisma["note"].delete({ where: { id } });`,
      ["ensureOrganisation note.delete"],
    ],
    [
      "a write through a model taken out of the client",
      SAVE,
      `${SAVE}\n  await note.create({ data: { title } });`,
      ["ensureOrganisation note.create"],
    ],
    [
      "raw SQL through tx",
      SAVE,
      `${SAVE}\n  await tx.$executeRaw\`DELETE FROM notes\`;`,
      ["ensureOrganisation raw.$executeRaw"],
    ],
    [
      "one more write of the same row",
      SAVE,
      `${SAVE}\n  await db.organisation.updateMany({ data: { name } });`,
      ["ensureOrganisation organisation.updateMany"],
    ],
  ])("the check finds %s", (_what, from, to, found) => {
    const text = read(RBAC);
    expect(text).toContain(from);
    expect(strays(RBAC, text.replace(from, () => to))).toEqual(found);
  });
});

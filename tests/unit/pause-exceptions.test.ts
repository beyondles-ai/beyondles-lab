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

interface Write {
  inside: string;
  model: string;
  fields: string[];
}

/** Every write through `db` in a file: the function it stands in, the model, and the fields it names. */
function writesOf(file: string): Write[] {
  const text = readFileSync(
    path.resolve(__dirname, "..", "..", file),
    "utf8",
  );
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Write[] = [];
  const walk = (node: ts.Node, inside: string): void => {
    const here =
      ts.isFunctionDeclaration(node) && node.name ? node.name.text : inside;
    if (ts.isPropertyAccessExpression(node)) {
      const { expression: owner, name } = node;
      if (owner.getText(source) === "db" && RAW.test(name.text))
        found.push({ inside: here, model: name.text, fields: [] });
      if (
        ts.isPropertyAccessExpression(owner) &&
        owner.expression.getText(source) === "db" &&
        WRITE.test(name.text)
      )
        found.push({
          inside: here,
          model: owner.name.text,
          fields: fieldsOf(node.parent),
        });
    }
    ts.forEachChild(node, (child) => walk(child, here));
  };
  walk(source, "");
  return found;
}

/** The names in `create`, `update` and `data`, as far as they are written out there. */
function fieldsOf(call: ts.Node): string[] {
  const input = ts.isCallExpression(call) ? call.arguments[0] : undefined;
  if (input === undefined || !ts.isObjectLiteralExpression(input)) return [];
  return input.properties.flatMap((part) =>
    ts.isPropertyAssignment(part) &&
    /^(create|update|data)$/.test(part.name.getText()) &&
    ts.isObjectLiteralExpression(part.initializer)
      ? part.initializer.properties.map((one) => one.name?.getText() ?? "...")
      : [],
  );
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
    }
  });
});

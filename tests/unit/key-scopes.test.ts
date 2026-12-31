import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { ALL_SCOPES, FULL_ACCESS } from "@/lib/scopes";

import { leakCast } from "../access-kit/actors";
import { KEY_SCOPES } from "../leak/key-form";

/**
 * The key form offers more words than the functions of the manifest name, and a
 * door of the Lab's own may open for one of them (contract 24z.14 c). The leak
 * suite only finds that when its keys carry every word of the form. The kit
 * cannot know the form, so this compares what the suite is given with
 * `src/lib/scopes.ts`, and reads every call of the suite for the hand-over.
 */

/** What a key can carry: the boxes of the form, and the old mark of full access on keys from before. */
const FORM = [...ALL_SCOPES, FULL_ACCESS];

const missingFrom = (given: readonly string[]): string[] =>
  FORM.filter((word) => !given.includes(word));

/** The functions of the kit that make keys. */
const SUITE_CALLS = [
  "leakCast",
  "leakActors",
  "runLeakSuite",
  "defineLeakSuite",
];

/** `true`: hands over KEY_SCOPES. `false`: another list. `undefined`: says nothing about it. */
function handsOver(
  node: ts.Expression,
  values: ReadonlyMap<string, ts.Expression>,
): boolean | undefined {
  if (ts.isIdentifier(node)) {
    const value = values.get(node.text);
    return value === undefined ? undefined : handsOver(value, values);
  }
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  // Backwards: what is written last is what counts.
  for (const member of [...node.properties].reverse()) {
    if (ts.isSpreadAssignment(member)) {
      const answer = handsOver(member.expression, values);
      if (answer !== undefined) return answer;
    } else if (member.name?.getText() === "keyScopes") {
      return (
        ts.isPropertyAssignment(member) &&
        member.initializer.getText() === "KEY_SCOPES"
      );
    }
  }
  return undefined;
}

/** The calls of the suite in one file, and those of them that do not get the list of the form. */
function suiteCalls(source: string): { found: string[]; without: string[] } {
  const file = ts.createSourceFile(
    "file.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const values = new Map<string, ts.Expression>();
  const calls: ts.CallExpression[] = [];
  let imported = false;
  const walk = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      /\/key-form"$/.test(node.moduleSpecifier.getText().replace(/'/g, '"'))
    ) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named))
        imported ||= named.elements.some(
          (one) => one.getText() === "KEY_SCOPES",
        );
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    )
      values.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, walk);
  };
  walk(file);

  const found: string[] = [];
  const without: string[] = [];
  for (const call of calls) {
    const callee = call.expression;
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : callee.getText();
    if (!SUITE_CALLS.includes(name)) continue;
    found.push(name);
    const [options] = call.arguments;
    if (!imported || !options || handsOver(options, values) !== true)
      without.push(name);
  }
  return { found, without };
}

const root = path.resolve(__dirname, "..");

/** Every test file of this Lab; the kit itself is the shared package's. */
const files = (readdirSync(root, { recursive: true }) as string[])
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("access-kit/"));

describe("the leak suite carries every scope of the key form", () => {
  it("the list the suite is given holds every word a key can carry", () => {
    expect(missingFrom(KEY_SCOPES)).toEqual([]);
  });

  it("a leak suite that leaves out one scope of the form is red", () => {
    const [left, ...rest] = [...KEY_SCOPES].reverse();
    expect(missingFrom(rest)).toEqual([left]);
  });

  it("the kit puts the list on the personal and the company key that may do everything", () => {
    const cast = leakCast({
      allScopes: ["read"],
      readScopes: ["read"],
      keyScopes: KEY_SCOPES,
    });
    for (const keys of [cast.personalKeys, cast.companyKeys])
      expect(keys.some(({ scopes }) => missingFrom(scopes).length === 0)).toBe(
        true,
      );
  });

  it("every call of the suite in this Lab hands that list over", () => {
    const found: string[] = [];
    const without: string[] = [];
    for (const file of files) {
      const calls = suiteCalls(readFileSync(path.join(root, file), "utf8"));
      found.push(...calls.found);
      without.push(...calls.without.map((name) => `${file}: ${name}`));
    }
    expect(without).toEqual([]);
    // Not green because nothing was read.
    expect(found.some((name) => name.endsWith("LeakSuite"))).toBe(true);
  });

  it("a call with another list, or with none, is found", () => {
    const head = `import { KEY_SCOPES } from "./key-form";\n`;
    const without = (body: string, first = head) =>
      suiteCalls(first + body).without;

    expect(without(`leakCast({ allScopes: words });`)).toEqual(["leakCast"]);
    expect(
      without(`kit.runLeakSuite({ keyScopes: ["read"], manifest });`),
    ).toEqual(["runLeakSuite"]);
    expect(
      without(
        `const base = { keyScopes: KEY_SCOPES };
         leakActors({ ...base, keyScopes: words });`,
      ),
    ).toEqual(["leakActors"]);
    // A list of the same name from anywhere else is no list of the form.
    expect(without(`defineLeakSuite({ keyScopes: KEY_SCOPES });`, "")).toEqual([
      "defineLeakSuite",
    ]);

    expect(
      without(
        `const scopes = { allScopes: words, keyScopes: KEY_SCOPES };
         leakCast(scopes);
         leakActors({ ...scopes, thingType: "note" });
         kit.runLeakSuite({ manifest, keyScopes: KEY_SCOPES });`,
      ),
    ).toEqual([]);
  });
});

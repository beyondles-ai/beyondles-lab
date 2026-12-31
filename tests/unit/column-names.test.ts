import { readFileSync } from "node:fs";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import frame from "../../scripts/support/frame-manifest.json";
import {
  CAMEL_COLUMNS,
  SNAKE_COLUMNS,
} from "@/lib/platform-client/core/access-list/registry";

/**
 * A Lab gives the columns of its types the names it likes (Dev #453), so what is
 * the same in every Lab asks the registry for them and writes none by hand. Read
 * as text here; on real rows: tests/db/other-columns.db.test.ts.
 *
 * It reads the SQL in template strings only. The `where` of a Prisma query holds
 * field names of a model, and the compiler checks those.
 */
const NAMES = [
  ...new Set([
    ...Object.values(CAMEL_COLUMNS),
    ...Object.values(SNAKE_COLUMNS),
  ]),
] as string[];
/** `id` is everybody's word: `AS id` in an answer is right, a column of that name is not. */
const QUOTED = new RegExp(
  `(?<!\\bAS )"(${NAMES.filter((name) => name !== "id").join("|")})"`,
  "g",
);
/** Where a value of the code stood. */
const VALUE = "§";
/** A table out of the registry stands in quotes: `FROM "${table}"`. */
const OF_THE_REGISTRY = new RegExp(`\\b(?:FROM|JOIN|UPDATE)\\s+"${VALUE}"`);
const BARE_ID = /(?<!\bAS )(?<![\w"$.])"?\bid\b"?(?!\s*[:=]\s*§)(?!\))/g;
const ID_OF_A_ROW = new RegExp(`(?:${VALUE}|\\b[a-z_]+)\\."?id\\b"?`, "g");

/** Every template string of a file, with `§` for each value in it. */
function templatesOf(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNoSubstitutionTemplateLiteral(node)) found.push(node.text);
    if (ts.isTemplateExpression(node))
      found.push(
        [
          node.head.text,
          ...node.templateSpans.map((span) => `${VALUE}${span.literal.text}`),
        ].join(""),
      );
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true));
  return found;
}

/** Columns this text writes by hand. */
function byHand(text: string): string[] {
  return templatesOf(text).flatMap((template) => [
    ...(template.match(QUOTED) ?? []),
    ...(template.match(ID_OF_A_ROW) ?? []),
    ...(OF_THE_REGISTRY.test(template)
      ? (template.match(BARE_ID) ?? []).map(() => "id")
      : []),
  ]);
}

/** The frame files that write SQL about things of a Lab, and the two services of a deletion and a hand-over. */
const FILES = [
  ...Object.keys(frame.files).filter((file) =>
    file.startsWith("src/lib/access/"),
  ),
  "src/server/services/platform-delete-member.ts",
  "src/server/services/platform-reassign.ts",
];

describe("the columns of a type have the names its Lab gave them", () => {
  it("no frame file writes the names of these columns by hand", () => {
    expect(FILES).toContain("src/lib/access/hand-over.ts");
    expect(FILES).toContain("src/lib/access/owned-by.ts");
    const found = FILES.flatMap((file) =>
      byHand(readFileSync(file, "utf8")).map((name) => `${file}: ${name}`),
    );
    expect(found).toEqual([]);
  });

  it.each([
    ['sql`SELECT 1 FROM "${table}" WHERE lower("organisationId") = $1`'],
    ['sql`${at}."ownerUserId" IS NULL`'],
    ['sql`UPDATE "${table}" SET "owner_user_id" = $2`'],
    ['sql`AND "lockedAt" IS NOT NULL`'],
    ["sql`WHERE ${part}.note = ${at}.id`"],
    ['sql`SELECT t.id FROM "${table}" t`'],
    ['sql`SELECT id::text AS id FROM "${table}"`'],
    ['sql`SELECT 1 FROM "${table}" WHERE id = ANY($1)`'],
    ['sql`SELECT 1 FROM "${table}" WHERE "id" = $1`'],
  ])("%s is red", (text) => {
    expect(byHand(text)).not.toEqual([]);
  });

  it.each([
    [
      'sql`SELECT "${columns.id}"::text AS id FROM "${table}" ORDER BY "${columns.id}"`',
    ],
    [
      'sql`SELECT "${columns.organisationId}" AS "organisationId" FROM "${table}"`',
    ],
    ["sql`SELECT object_id FROM access_entries WHERE organisation_id = $1`"],
    [
      "sql`INSERT INTO access_offboarding_items (object_id) SELECT id FROM unnest($1::text[]) AS t(id)`",
    ],
    ['const plan = { column: "ownerUserId" };'],
    ["log(`failed type=${ref.type} id=${ref.id}`);"],
  ])("%s is right", (text) => {
    expect(byHand(text)).toEqual([]);
  });
});

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Client } from "pg";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Caller } from "@/lib/platform-client/core/access-list";

import { actorOf, companyKeyActor, seedThing, type ThingSeed } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * A number per group tells about hidden rows when the filter stands in the wrong
 * place (Dev #453, N40). What runs here is the example of docs/ACCESS-LISTS.md
 * itself, taken out of the text, so that the document cannot say something else.
 */
vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { accessRegistry } = await import("@/lib/access/registry");
const { fromPg, sqlAccess, whereAccess } =
  await import("@/lib/platform-client/core/access-list");

type Months = Record<string, number>;

/** The first code block under the heading. */
function exampleOf(heading: string): string {
  const text = readFileSync(
    path.resolve(__dirname, "..", "..", "docs", "ACCESS-LISTS.md"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const section = text.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
  const code = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
  if (code === undefined) throw new Error(`No example under "${heading}".`);
  return code;
}

describe.skipIf(!url)("a count per group", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;

  const callerOf = async (userId: string) =>
    (await actorOf(org.id, { userId })).caller;
  const month = (number: number) => new Date(Date.UTC(2026, number - 1, 15));
  const add = (seed: ThingSeed, where = org) =>
    seedThing(client, where, { ownerUserId: anna, ...seed });

  const asWritten = async (
    caller: Caller,
    change: (code: string) => string = (code) => code,
  ): Promise<Months> => {
    const code = exampleOf("A number per group");
    const { outputText } = ts.transpileModule(
      `export const run = async (sql, orgId, caller, sqlAccess, accessRegistry) => {${change(code)}\nreturn perMonth; };`,
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      },
    );
    const exports: { run?: (...all: unknown[]) => Promise<unknown> } = {};
    new Function("exports", outputText)(exports);
    const rows = (await exports.run?.(
      sql,
      org.id,
      caller,
      sqlAccess,
      accessRegistry,
    )) as { month: string; number: number }[];
    return Object.fromEntries(rows.map((row) => [row.month, row.number]));
  };

  /** The list he gets, by the other filter, sorted into months here. */
  const listOf = async (caller: Caller): Promise<Months> => {
    const rows = await db.note.findMany({
      where: { AND: [whereAccess(org.id, caller, "see")] },
    });
    const months: Months = {};
    for (const { createdAt } of rows) {
      const name = createdAt.toISOString().slice(0, 7);
      months[name] = (months[name] ?? 0) + 1;
    }
    return months;
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
    const forBen: ThingSeed["entries"] = [[`user:${ben}`, "see"]];
    await add({ createdAt: month(3) });
    await add({ createdAt: month(3), entries: forBen });
    await add({ createdAt: month(4), entries: [[`org:${org.id}`, "see"]] });
    // Only Anna has anything in May. Ben must not even hear of the month.
    await add({ createdAt: month(5) });
    // Hidden from both, although both stand on the list.
    await add({
      createdAt: month(3),
      entries: forBen,
      deletedAt: new Date(),
      deletedBy: anna,
    });
    await add({ createdAt: month(4), entries: forBen, lockedAt: new Date() });
    await add({ createdAt: month(3), entries: forBen }, other);
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  it("two people get two answers, each as long as his own list", async () => {
    const answers = [];
    for (const [userId, expected] of [
      [anna, { "2026-03": 2, "2026-04": 1, "2026-05": 1 }],
      [ben, { "2026-03": 1, "2026-04": 1 }],
    ] as const) {
      const caller = await callerOf(userId);
      const counted = await asWritten(caller);
      expect(counted).toEqual(expected);
      expect(counted).toEqual(await listOf(caller));
      answers.push(counted);
    }
    expect(answers[0]).not.toEqual(answers[1]);
  });

  it("who sees nothing gets no group at all, and a company key what the company sees", async () => {
    expect(await asWritten(companyKeyActor(org.id).caller)).toEqual({
      "2026-04": 1,
    });
    const elsewhere = (await actorOf(other.id, { userId: randomUUID() }))
      .caller;
    expect(await asWritten(elsewhere)).toEqual({});
  });

  it("the same condition in a HAVING counts what is hidden from him", async () => {
    const caller = await callerOf(ben);
    const wrong = await asWritten(caller, (code) => {
      const moved = code
        .replace(/WHERE \$\{text\}\n/, "\n")
        .replace(
          /GROUP BY month\n/,
          "GROUP BY month HAVING bool_or(${text})\n",
        );
      expect(moved).toContain("HAVING bool_or");
      expect(moved).not.toContain("WHERE");
      return moved;
    });
    expect(wrong["2026-03"]).toBeGreaterThan(
      (await listOf(caller))["2026-03"] ?? 0,
    );
  });
});

import path from "node:path";

import { describe, expect, it } from "vitest";

import { NOT_HIDDEN } from "@/lib/access/jobs-wait";
import { accessRegistry } from "@/lib/access/registry";
import type { ReasonList } from "@/lib/doors/access-checks";
import { nodeSourceFiles } from "@/lib/doors/readers/node-fs";
import { ACCESS_UNFILTERED } from "@/server/access-unfiltered";
import { SEES_HIDDEN } from "@/server/access/sees-hidden";

import {
  hiddenRowProblems,
  hiddenTables,
  type HiddenTable,
} from "../support/hidden-check";

/**
 * Jobs and the trash (Dev #453): a query without the rule leaves out what is in
 * the trash or locked, or `src/server/access/sees-hidden.ts` says why not.
 */
const files = nodeSourceFiles(path.resolve(__dirname, "..", ".."));
const real = {
  unfiltered: ACCESS_UNFILTERED,
  seesHidden: SEES_HIDDEN,
  read: (file: string) => files.read(file),
  tables: hiddenTables(accessRegistry, files.read("prisma/schema.prisma")),
};

describe("this Lab", () => {
  it("every query without the rule leaves out trash and lock, or says why not", () => {
    expect(hiddenRowProblems(real)).toEqual([]);
  });

  it("each line is needed, the export and the two deletions among them", () => {
    for (const key of Object.keys(SEES_HIDDEN)) {
      const { [key]: dropped, ...rest } = SEES_HIDDEN;
      expect(dropped).toBeTruthy();
      expect(hiddenRowProblems({ ...real, seesHidden: rest })).toEqual(
        expect.arrayContaining([expect.stringContaining(key)]),
      );
    }
    for (const [service, name] of [
      ["platform-export", "exportOrganisation"],
      ["platform-delete", "EXECUTORS"],
      ["platform-delete-member", "PERSON_EXECUTORS"],
    ])
      expect(Object.keys(SEES_HIDDEN)).toContain(
        `src/server/services/${service}.ts#${name}`,
      );
  });

  it("knows the tables of the registry as the database client calls them", () => {
    expect(real.tables.map(({ table, model }) => [table, model])).toEqual(
      Object.values(accessRegistry.types).map(({ table }) => [
        table,
        expect.any(String),
      ]),
    );
  });

  it("the condition for a query names both columns", () => {
    expect(NOT_HIDDEN).toEqual({ deletedAt: null, lockedAt: null });
  });
});

const FILE = "src/server/jobs/mail.ts";
const REASON = "A reason that is long enough";
const advisors: HiddenTable = {
  table: "advisors",
  model: "advisor",
  columns: { deletedAt: "deleted_at", lockedAt: "locked_at" },
};
const sources: HiddenTable = {
  table: "sources",
  model: "source",
  columns: { deletedAt: "deletedAt", lockedAt: "lockedAt" },
  parent: { table: "advisors", relation: "advisor" },
};

/** The problems of one function `job` with this body, in a file that starts with `head`. */
function check(
  body: string,
  {
    head = "",
    seesHidden = {},
    unfiltered = { [`${FILE}#job`]: REASON },
  }: {
    head?: string;
    seesHidden?: ReasonList;
    unfiltered?: ReasonList;
  } = {},
): string[] {
  return hiddenRowProblems({
    unfiltered,
    seesHidden,
    tables: [advisors, sources],
    read: (file) => {
      if (file !== FILE) throw new Error("no such file");
      return `${head}\nexport async function job(sql, now, x) {\n${body}\n}\n`;
    },
  });
}
const both = "deletedAt: null, lockedAt: null";
const IMPORT = `import { NOT_HIDDEN } from "@/lib/access/jobs-wait";`;

describe("a Prisma query", () => {
  it.each([
    ["both in the where", `db.advisor.findMany({ where: { ${both} } })`],
    [
      "both in a nested AND",
      `db.advisor.count({ where: { AND: [{ due: x }, { AND: { ${both} } }] } })`,
    ],
    [
      "one here and one there",
      `db.advisor.updateMany({ where: { deletedAt: null, AND: [{ lockedAt: { equals: null } }] }, data: {} })`,
    ],
    [
      "a constant of the function",
      `const live = { ${both} } as const; const where = { ...live, due: x }; await db.advisor.findMany({ where })`,
    ],
    [
      "the whole argument in a constant",
      `const args = { where: { ${both} } }; await db.advisor.findMany({ ...args, take: 5 })`,
    ],
    [
      "both ways of a choice",
      `db.advisor.findMany({ where: x ? { ${both} } : { ${both}, due: x } })`,
    ],
  ])("is right with %s", (_, body) => {
    expect(check(body)).toEqual([]);
  });

  it("is right with NOT_HIDDEN, also under another name", () => {
    expect(
      check(`db.advisor.findMany({ where: { due: x, ...NOT_HIDDEN } })`, {
        head: IMPORT,
      }),
    ).toEqual([]);
    expect(
      check(`db.advisor.findMany({ where: { AND: [live, { due: x }] } })`, {
        head: IMPORT.replace("NOT_HIDDEN", "NOT_HIDDEN as live"),
      }),
    ).toEqual([]);
  });

  it.each([
    ["no where", `db.advisor.findMany()`],
    ["only the trash", `db.advisor.findMany({ where: { deletedAt: null } })`],
    ["only the lock", `db.advisor.findMany({ where: { lockedAt: null } })`],
    [
      "both only inside an OR",
      `db.advisor.findMany({ where: { OR: [{ ${both} }, { due: x }] } })`,
    ],
    [
      "both only inside a NOT",
      `db.advisor.findMany({ where: { NOT: { ${both} } } })`,
    ],
    [
      "both turned round",
      `db.advisor.findMany({ where: { deletedAt: { not: null }, lockedAt: null } })`,
    ],
    [
      "undefined, which Prisma leaves out",
      `db.advisor.findMany({ where: { deletedAt: undefined, lockedAt: null } })`,
    ],
    [
      "both in the data and not in the where",
      `db.advisor.updateMany({ where: { id: x }, data: { ${both} } })`,
    ],
    [
      "a later value over it",
      `db.advisor.findMany({ where: { ${both}, ...{ deletedAt: x } } })`,
    ],
    [
      "a later AND over it",
      `db.advisor.findMany({ where: { AND: [{ ${both} }], ...{ AND: [] } } })`,
    ],
    [
      "something unknown spread over it",
      `db.advisor.findMany({ where: { ${both}, ...x } })`,
    ],
    [
      "one way of a choice",
      `db.advisor.findMany({ where: x ? { ${both} } : {} })`,
    ],
    ["a condition from elsewhere", `db.advisor.findMany({ where: live(x) })`],
    [
      "a variable that may change",
      `let where = { ${both} }; where = {}; await db.advisor.findMany({ where })`,
    ],
    [
      "a constant whose content changes",
      `const where = { ${both} }; where.deletedAt = undefined; await db.advisor.findMany({ where })`,
    ],
    [
      "a local NOT_HIDDEN that is none",
      `const NOT_HIDDEN = {}; await db.advisor.findMany({ where: NOT_HIDDEN })`,
    ],
    [
      "a parameter that hides the constant",
      `await db.advisor.findMany({ where: { ${both} } }); return list.map((NOT_HIDDEN) => db.advisor.count({ where: NOT_HIDDEN }))`,
    ],
    [
      "a table in a variable",
      `const table = db.advisor; await table.findMany({ where: { due: x } })`,
    ],
  ])("is red with %s", (_, body) => {
    expect(check(body, { head: IMPORT })).toEqual([
      expect.stringMatching(/mail\.ts:\d+: job reads advisors/),
    ]);
  });

  it("a NOT_HIDDEN from another file is not the one", () => {
    expect(
      check(`db.advisor.findMany({ where: NOT_HIDDEN })`, {
        head: `import { NOT_HIDDEN } from "./mine";`,
      }),
    ).toHaveLength(1);
  });

  it("creating a row is no query", () => {
    expect(
      check(
        `await db.advisor.create({ data: {} }); await db.advisor.findMany({ where: { ${both} } })`,
      ),
    ).toEqual([]);
  });
});

describe("raw SQL", () => {
  const live = `a.deleted_at IS NULL AND a."locked_at" is null`;
  it.each([
    [
      "both",
      `sql.query("SELECT id FROM advisors a WHERE a.due < $1 AND ${live.replaceAll('"', '\\"')}")`,
    ],
    [
      "both in brackets",
      `sql.query(\`SELECT id FROM advisors AS a WHERE (a.x OR a.y) AND (${live})\`)`,
    ],
    [
      "a tagged text",
      `db.$queryRaw\`UPDATE advisors a SET x = \${x} WHERE ${live}\``,
    ],
    [
      "texts put together",
      `sql.query("SELECT id FROM advisors a " + \`WHERE ${live}\`)`,
    ],
    [
      "a constant inside",
      `const live = \`${live}\`; await sql.query(\`SELECT id FROM advisors a WHERE \${live}\`)`,
    ],
    [
      "a joined table",
      `sql.query(\`SELECT 1 FROM contacts c JOIN advisors a ON a.id = c.x AND ${live}\`)`,
    ],
  ])("is right with %s", (_, body) => {
    expect(check(body)).toEqual([]);
  });

  it.each([
    ["the lock missing", "SELECT id FROM advisors WHERE deleted_at IS NULL"],
    ["the trash missing", "DELETE FROM advisors WHERE locked_at IS NULL"],
    ["nothing", "SELECT id FROM advisors"],
    [
      "another spelling than the table has",
      `SELECT id FROM advisors WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL`,
    ],
    [
      "both beside an OR",
      `SELECT id FROM advisors a WHERE ${live} OR a.due < $1`,
    ],
    [
      "both inside an OR",
      `SELECT id FROM advisors a WHERE a.due < $1 AND (a.x OR (${live}))`,
    ],
    ["both turned round", `SELECT id FROM advisors a WHERE NOT (${live})`],
    [
      "both only in what is read",
      `SELECT (a.deleted_at IS NULL) AS d, (a.locked_at IS NULL) AS l FROM advisors a`,
    ],
    [
      "both of another table",
      `SELECT 1 FROM advisors b JOIN contacts a ON a.id = b.id WHERE ${live}`,
    ],
    ["both in a comment", `SELECT id FROM advisors a -- WHERE ${live}`],
    [
      "both on the other side of a UNION",
      `SELECT id FROM advisors a WHERE ${live} UNION SELECT id FROM advisors`,
    ],
    [
      "both only in a query inside",
      `SELECT id FROM advisors WHERE id IN (SELECT id FROM advisors a WHERE ${live})`,
    ],
    [
      "both only on the joined side",
      `SELECT 1 FROM advisors a LEFT JOIN contacts c ON c.x = a.id AND ${live}`,
    ],
  ])("is red with %s", (_, text) => {
    expect(check(`sql.query(\`${text}\`)`)).toEqual([
      expect.stringMatching(/job reads advisors/),
    ]);
  });

  it("is red when the table has no name before it runs", () => {
    expect(check("sql.query(`SELECT id FROM ${x} WHERE due < 1`)")).toEqual([
      expect.stringContaining("names its table only when it runs"),
    ]);
  });
});

describe("a thing inside another one", () => {
  it.each([
    `db.source.findMany({ where: { ${both}, advisor: { ${both} } } })`,
    `db.source.findMany({ where: { AND: [{ ${both} }, { advisor: { is: { ${both} } } }] } })`,
    `sql.query(\`SELECT s.id FROM sources s JOIN advisors a ON a.id = s.x WHERE s."deletedAt" IS NULL AND s."lockedAt" IS NULL AND a.deleted_at IS NULL AND a.locked_at IS NULL\`)`,
    `sql.query(\`SELECT id FROM sources s WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL AND EXISTS (SELECT 1 FROM advisors a WHERE a.id = s.x AND a.deleted_at IS NULL AND a.locked_at IS NULL)\`)`,
  ])("is right when the query asks for the parent too: %#", (body) => {
    expect(check(body)).toEqual([]);
  });

  it.each([
    `db.source.findMany({ where: { ${both} } })`,
    `db.source.findMany({ where: { ${both}, advisor: { deletedAt: null } } })`,
    `db.source.findMany({ where: { ${both}, OR: [{ advisor: { ${both} } }, {}] } })`,
    `sql.query(\`SELECT id FROM sources WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL\`)`,
    `sql.query(\`SELECT id FROM sources s WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM advisors a WHERE a.id = s.x AND a.deleted_at IS NULL AND a.locked_at IS NULL)\`)`,
    `sql.query(\`SELECT s.id FROM sources s LEFT JOIN advisors a ON a.id = s.x AND a.deleted_at IS NULL AND a.locked_at IS NULL WHERE s."deletedAt" IS NULL AND s."lockedAt" IS NULL\`)`,
  ])("is red without: %#", (body) => {
    expect(check(body)).toContainEqual(
      expect.stringMatching(/advisors.*it lies in/),
    );
  });
});

describe("the list", () => {
  const open = `db.advisor.findMany({ where: { due: x } })`;

  it("a line with a reason lets the function see hidden rows", () => {
    expect(check(open, { seesHidden: { [`${FILE}#job`]: REASON } })).toEqual(
      [],
    );
  });

  it("is red for a short reason, a line nothing needs and a line that names no function", () => {
    expect(check(open, { seesHidden: { [`${FILE}#job`]: "because" } })).toEqual(
      [expect.stringContaining("at least 10 characters")],
    );
    expect(
      check(`db.advisor.findMany({ where: { ${both} } })`, {
        seesHidden: { [`${FILE}#job`]: REASON },
      }),
    ).toEqual([expect.stringContaining("is not needed")]);
    expect(
      check(`db.advisor.findMany({ where: { ${both} } })`, {
        seesHidden: { [`${FILE}#gone`]: REASON },
      }),
    ).toEqual([expect.stringContaining("names no function")]);
  });

  it("is red when a line of the first list leads nowhere, with a reason here or not", () => {
    for (const key of [`${FILE}#gone`, "src/server/jobs/away.ts#job"])
      for (const seesHidden of [{}, { [key]: REASON }])
        expect(
          check(open, { unfiltered: { [key]: REASON }, seesHidden }),
        ).toEqual([expect.stringContaining("names no function")]);
  });

  it("is red when no query can be found in the function", () => {
    expect(check(`return load(x)`)).toEqual([
      expect.stringContaining("no query this check can read"),
    ]);
  });

  it("reads code outside every function as (module)", () => {
    const head = `await db.advisor.findMany({ where: { due: 1 } });`;
    expect(
      check("", { head, unfiltered: { [`${FILE}#(module)`]: REASON } }),
    ).toEqual([expect.stringContaining("(module) reads advisors")]);
  });

  it("a Lab without any listed type has nothing to say", () => {
    expect(
      hiddenRowProblems({
        unfiltered: {},
        seesHidden: {},
        tables: hiddenTables({ types: {} }, ""),
        read: () => "",
      }),
    ).toEqual([]);
  });
});

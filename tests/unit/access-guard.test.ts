import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Who may write the access lists: the shared package, nobody else (contract
 * 6.6, 10.4). A write past it leaves derived keys that say something other
 * than the list, and then a thing is open to people nobody named. This test
 * reads every source file of the Lab outside the synced package.
 */
const SRC = path.resolve(__dirname, "../../src");
const PACKAGE = "lib/platform-client/";

/** Files that may name an access table or field in a write, each with its reason. */
const ALLOWED: Record<string, string> = {
  "lib/access/hand-over.ts":
    "lists what a leaver owns for one transaction, so that the package may transfer it",
  "lib/access/maintenance.ts":
    "closes the writes of an organisation in access_migration, a table without rights",
  "server/services/platform-delete.ts":
    "erases a whole organisation, rows and lists together",
  "server/services/platform-delete-member.ts":
    "erases a person: what the shared personDeletion leaves to the Lab",
};

const TABLES =
  "access_entries|access_events|access_consents|access_blocked|access_pending_entries|access_offboarding_items|access_migration";
const MODELS =
  "accessEntry|accessEvent|accessConsent|accessBlocked|accessPendingEntry|accessOffboardingItem|accessMigration";
const FIELDS =
  "accessKeys|accessVersion|managedBy|inherits|firstSharedAt|lockedAt|purgeAfter";

const FORBIDDEN: { what: string; pattern: RegExp }[] = [
  {
    what: "SQL that writes an access table",
    pattern: new RegExp(
      `(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+"?(?:${TABLES})\\b`,
      "i",
    ),
  },
  {
    what: "a Prisma write to an access table",
    pattern: new RegExp(
      `\\.(?:${MODELS})\\s*\\.\\s*(?:create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\\b`,
    ),
  },
  {
    what: "a Prisma write of an access field",
    pattern: new RegExp(
      `\\bdata\\s*:\\s*\\{[^{}]*\\b(?:${FIELDS})\\b\\s*[:,}]`,
    ),
  },
  {
    what: "SQL that sets an access field",
    pattern: new RegExp(`\\bSET\\b[^;\`]*"?(?:${FIELDS})"?\\s*=`),
  },
];

function findings(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  return FORBIDDEN.filter(({ pattern }) => pattern.test(code)).map(
    ({ what }) => what,
  );
}

const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /\.tsx?$/.test(file) && !file.startsWith(PACKAGE));
const read = (file: string) => readFileSync(path.join(SRC, file), "utf8");

describe("writes to the access lists", () => {
  it("happen in the shared package only", () => {
    expect(files.length).toBeGreaterThan(100);
    const found = files
      .filter((file) => !(file in ALLOWED))
      .flatMap((file) =>
        findings(read(file)).map((what) => `${file}: ${what}`),
      );
    expect(found).toEqual([]);
  });

  it("names no exception that is not needed any more", () => {
    expect(
      Object.keys(ALLOWED).filter((file) => findings(read(file)).length === 0),
    ).toEqual([]);
  });

  it("are recognised in every spelling a Lab could use", () => {
    for (const write of [
      `await sql.query(\`INSERT INTO access_entries (principal) VALUES ($1)\`)`,
      `await sql.query("delete from access_blocked where 1 = 1")`,
      `await tx.accessEntry.create({ data: entry })`,
      `await db.accessConsent\n  .updateMany({ where })`,
      `await db.note.update({ where: { id }, data: { title, accessKeys: keys } })`,
      `await db.note.create({ data: { title, managedBy } })`,
      `await sql.query(\`UPDATE notes SET title = $1, "lockedAt" = now()\`)`,
    ]) {
      expect(findings(write), write).toHaveLength(1);
    }
  });

  it("are not confused with reading", () => {
    for (const read of [
      `await db.note.findMany({ select: { accessKeys: true }, where: { lockedAt: null } })`,
      `await db.accessEntry.findMany({ where })`,
      `await sql.query(\`SELECT 1 FROM access_entries\`)`,
      `// never INSERT INTO access_entries here`,
    ]) {
      expect(findings(read), read).toEqual([]);
    }
  });
});

describe("callers", () => {
  it("are built by the package, never put together by hand", () => {
    const byHand = files.filter(
      (file) =>
        /\bcallerKind\s*:\s*["']/.test(read(file)) ||
        /\bhumanPresent\s*:\s*true/.test(read(file)),
    );
    expect(byHand).toEqual([]);
  });

  it("are a present person in the entry of the pages only", () => {
    const session = files.filter((file) =>
      /mode\s*:\s*["']session["']/.test(read(file)),
    );
    // The caller helper writes every mode out; who hands it "session" is the entry of the pages.
    expect(session).toEqual(["lib/platform/access.ts"]);
    expect(read("lib/rbac.ts")).toContain('"token" : "session"');
  });
});

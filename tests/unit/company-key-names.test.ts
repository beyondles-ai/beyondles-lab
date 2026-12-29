import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SqlExecutor } from "@/lib/platform-client/core/access-list";
import {
  countingKeysWithoutMaker,
  revokeCompanyKeysMadeBy,
} from "@/server/access/keys-without-maker";

/**
 * The SQL about company keys takes the names of the table and its columns from
 * `src/lib/access/company-keys.ts`, which a Lab writes itself (Dev #453). Here
 * with names unlike the template's.
 */
vi.mock("server-only", () => ({}));

const { OWN, names } = vi.hoisted(() => {
  const OWN = {
    table: "ApiKey",
    idColumn: "keyId",
    nameColumn: "label",
    organisationColumn: "tenantId",
    creatorColumn: "madeBy",
    kindColumn: "keyKind",
    revokedAtColumn: "endedAt",
    frozenAtColumn: "stoppedAt",
  };
  // Filled from the start: the registry reads the names while it loads.
  return { OWN, names: { ...OWN } as Record<string, string | undefined> };
});
vi.mock("@/lib/access/company-keys", () => ({ COMPANY_KEYS: names }));
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ANNA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const who = {
  caseId: "1",
  organisationId: ORG,
  userId: ANNA,
  adminUserId: "2",
};

const use = (over: Record<string, string | undefined> = {}) =>
  Object.assign(names, OWN, over);
afterEach(() => {
  vi.restoreAllMocks();
});

const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim();

async function counted() {
  const asked: { sql: string; params: readonly unknown[] }[] = [];
  const tx: SqlExecutor = {
    query: async <Row>(sql: string, params: readonly unknown[]) => {
      asked.push({ sql: oneLine(sql), params });
      return [] as Row[];
    },
  };
  await countingKeysWithoutMaker(undefined).inventory?.(tx, who);
  return asked;
}

async function revoked() {
  const asked: Prisma.Sql[] = [];
  const run = vi.fn(
    async (text: TemplateStringsArray, ...values: unknown[]) => {
      asked.push(Prisma.sql(text, ...(values as Prisma.Sql[])));
      return 2;
    },
  );
  const count = await revokeCompanyKeysMadeBy(
    { $executeRaw: run as never },
    { organisationId: ORG, userId: ANNA.toUpperCase() },
  );
  return {
    count,
    asked: asked.map(({ sql, values }) => ({ sql: oneLine(sql), values })),
  };
}

describe("the SQL about company keys uses the names of the Lab", () => {
  it("to count the keys without a maker", async () => {
    use();
    expect(await counted()).toEqual([
      {
        sql:
          'SELECT "keyId" AS id, "label" AS name FROM "ApiKey" ' +
          'WHERE lower("tenantId") = $1 AND "keyKind" = \'WORKER\' AND "madeBy" IS NULL ' +
          'AND "endedAt" IS NULL AND "stoppedAt" IS NULL ORDER BY "keyId"',
        params: [ORG],
      },
    ]);
  });

  it("to revoke the keys of a person who is deleted", async () => {
    use();
    expect(await revoked()).toEqual({
      count: 2,
      asked: [
        {
          sql:
            'UPDATE "ApiKey" SET "endedAt" = now() AT TIME ZONE \'UTC\' ' +
            'WHERE lower("madeBy") = ? AND "tenantId" = ? ' +
            'AND "keyKind" = \'WORKER\' AND "endedAt" IS NULL',
          values: [ANNA, ORG],
        },
      ],
    });
  });

  it("and asks for no organisation where the table holds only one", async () => {
    use({ organisationColumn: undefined });
    const [count] = await counted();
    expect(count?.params).toEqual([]);
    expect(count?.sql).toContain('FROM "ApiKey" WHERE "keyKind"');
    const [revoke] = (await revoked()).asked;
    expect(revoke?.values).toEqual([ANNA]);
    expect(revoke?.sql).not.toContain("tenantId");
  });

  it.each(Object.keys(OWN))(
    "attack: a %s that is no plain name reaches no database",
    async (field) => {
      use({ [field]: 'x" OR true --' });
      // Not every field stands in both statements.
      const results = await Promise.allSettled([counted(), revoked()]);
      expect(results.some(({ status }) => status === "rejected")).toBe(true);
      for (const result of results)
        if (result.status === "fulfilled")
          expect(JSON.stringify(result.value)).not.toContain("OR true");
    },
  );
});

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import { createContext, runBlocks } from "../../scripts/support/driver.mjs";
import {
  apiKeyAccessors,
  personalKeyFindings,
} from "../../scripts/support/personal-keys.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * Block 34 of check-frame (card #495, part 2, owner decision 1 Dec 2026):
 * keys for a person's programs are created in the Beyondles Suite only. A Lab
 * may still create WORKER keys for its own jobs, but no service, action or
 * page creates a key of a personal kind. These cases hold the rule in both
 * directions: the template passes, every way back to a personal key fails.
 */

afterEach(cleanLabs);

const SCHEMA = [
  "enum ApiKeyKind {",
  "  USER",
  "  WORKER",
  "}",
  "model ApiKey {",
  "  id   String @id",
  "  kind ApiKeyKind @default(USER)",
  '  @@map("api_keys")',
  "}",
].join("\n");

const run = (files: Record<string, string>, schema = SCHEMA) =>
  personalKeyFindings({
    files: Object.entries(files).map(([rel, text]) => ({ rel, text })),
    schema,
  });

const WORKER_CREATE = [
  "export async function createApiKey(input) {",
  "  const row = await db.apiKey.create({",
  "    data: {",
  "      organisationId: input.organisationId,",
  '      kind: "WORKER",',
  "      createdByUserId: null,",
  "    },",
  "    select: { id: true },",
  "  });",
  "  return row;",
  "}",
].join("\n");

describe("apiKeyAccessors", () => {
  it("finds the client accessor of every key model in the schema", () => {
    expect(apiKeyAccessors(SCHEMA)).toEqual(["apiKey"]);
    expect(
      apiKeyAccessors(
        'model LabKey {\n  id String @id\n  @@map("api_keys")\n}\nmodel Note {\n  id String @id\n}\n',
      ),
    ).toEqual(["labKey"]);
  });

  it("falls back to apiKey when the schema names no key model", () => {
    expect(apiKeyAccessors("")).toEqual(["apiKey"]);
  });
});

describe("personal key rule (check-frame block 34)", () => {
  it("passes a service that creates worker keys only", () => {
    expect(run({ "src/server/services/api-keys.ts": WORKER_CREATE })).toEqual(
      [],
    );
  });

  it("passes a Lab without any key creation", () => {
    expect(
      run({
        "src/server/services/notes.ts": "await db.note.create({ data: {} });",
      }),
    ).toEqual([]);
  });

  it("fails a create that picks a personal kind", () => {
    const text = WORKER_CREATE.replace(
      'kind: "WORKER",',
      'kind: input.kind === "worker" ? "WORKER" : "USER",',
    );
    const out = run({ "src/server/services/api-keys.ts": text });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^src\/server\/services\/api-keys\.ts:2: /);
    expect(out[0]).toMatch(/personal kind/);
    expect(out[0]).toMatch(/Beyondles Suite/);
  });

  it("fails a create of the kind PERSON as well", () => {
    const text = WORKER_CREATE.replace('kind: "WORKER",', 'kind: "PERSON",');
    expect(run({ "src/server/services/keys.ts": text })[0]).toMatch(
      /personal kind/,
    );
  });

  it("fails a create without the kind WORKER (the schema default is a personal key)", () => {
    const text = WORKER_CREATE.replace('      kind: "WORKER",\n', "");
    const out = run({ "src/server/services/api-keys.ts": text });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/does not set kind "WORKER"/);
  });

  it("fails a kind taken from the caller", () => {
    const text = WORKER_CREATE.replace('kind: "WORKER",', "kind: input.kind,");
    expect(run({ "src/server/services/api-keys.ts": text })[0]).toMatch(
      /does not set kind "WORKER"/,
    );
  });

  it("checks createMany and upsert too, and the Lab's own model name", () => {
    const schema = 'model LabKey {\n  id String @id\n  @@map("api_keys")\n}\n';
    const out = run(
      {
        "src/server/services/a.ts":
          'await db.labKey.createMany({ data: [{ kind: "USER" }] });',
        "src/server/services/b.ts":
          "await tx.labKey.upsert({ where: { id }, create: { name }, update: {} });",
      },
      schema,
    );
    expect(out).toHaveLength(2);
    expect(out.join("\n")).toMatch(/a\.ts:1: .*personal kind/);
    expect(out.join("\n")).toMatch(/b\.ts:1: .*does not set kind "WORKER"/);
  });

  it("fails raw SQL that inserts a key without the kind WORKER", () => {
    const out = run({
      "src/server/services/keys.ts":
        "await db.$executeRaw`INSERT INTO api_keys (id, key_hash) VALUES (${id}, ${hash})`;",
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/keys\.ts:1: /);
  });

  it("fails a page that offers a personal kind", () => {
    const page = [
      '<select name="kind">',
      '  <option value="user">{t("keyKindUser")}</option>',
      '  <option value="worker">{t("keyKindWorker")}</option>',
      "</select>",
    ].join("\n");
    const out = run({ "src/app/(app)/settings/page.tsx": page });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^src\/app\/\(app\)\/settings\/page\.tsx:2: /);
    expect(out[0]).toMatch(/offers a personal key kind/);
  });

  it("lets a comment name the rule", () => {
    const text = `// never: kind: "USER" in db.apiKey.create(...)\n/* <option value="user"> */\n${WORKER_CREATE}`;
    expect(run({ "src/server/services/api-keys.ts": text })).toEqual([]);
  });

  it("does not mix up other models that have a kind", () => {
    expect(
      run({
        "src/server/services/notes.ts":
          'await db.note.create({ data: { kind: "USER" } });',
      }),
    ).toEqual([]);
  });
});

function block(id: string, ctx: ReturnType<typeof ctxOf>) {
  const [result] = runBlocks(
    ctx,
    labBlocks(null).filter((b: { id: string }) => b.id === id),
  );
  return result;
}

describe("block 34: no personal key in the Lab", () => {
  it("passes the template", () => {
    const result = block(
      "34",
      createContext(repoRoot, { template: true, release: false }),
    );
    expect(result.findings).toEqual([]);
    expect(result.status).toBe("ok");
  });

  it("fails a Lab whose key service and settings page still make personal keys", () => {
    const result = block(
      "34",
      ctxOf({
        "prisma/schema.prisma": SCHEMA,
        "src/server/services/api-keys.ts": WORKER_CREATE.replace(
          'kind: "WORKER",',
          'kind: input.kind === "worker" ? "WORKER" : "USER",',
        ),
        "src/app/(app)/settings/page.tsx":
          '<select name="kind"><option value="user">Me</option></select>\n',
      }),
    );
    expect(result.status).toBe("fail");
    const text = result.findings.join("\n");
    expect(text).toMatch(/src\/server\/services\/api-keys\.ts:2: /);
    expect(text).toMatch(/src\/app\/\(app\)\/settings\/page\.tsx:1: /);
  });

  it("fails a key creation in scripts too (a seed is a second way to mint a personal key)", () => {
    const result = block(
      "34",
      ctxOf({
        "prisma/schema.prisma": SCHEMA,
        "scripts/seed.ts": 'await db.apiKey.create({ data: { name: "x" } });\n',
      }),
    );
    expect(result.status).toBe("fail");
    expect(result.findings.join("\n")).toMatch(/scripts\/seed\.ts:1: /);
  });
});

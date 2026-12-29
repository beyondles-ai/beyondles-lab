import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { AccessType } from "@/lib/access/registry";
import {
  accessKeysOf,
  type ColumnMap,
  type SqlExecutor,
  type StoredLevel,
} from "@/lib/platform-client/core/access-list";

import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import {
  dropOrg,
  seedEntry,
  seedOrg,
  seedUse,
  type SeededOrg,
} from "./seed";

/**
 * A Lab may call the columns of a type as it likes (Dev #453): the hand-over and
 * the deletion of a person ask the registry for every name. The file of this
 * world keeps its owner in `managed_by`, its organisation in
 * `suite_organisation_id` and its id in `file_key`; its page has no organisation
 * at all and is found through its file. On real rows, with the real rule.
 *
 * And the older hand-over of everything (`reassign-owner`) never gives away a
 * private outside account (contract 24z.18 f).
 */
const h = vi.hoisted(() => ({
  about: (() => ({})) as (id: string) => {
    personal?: boolean;
  },
  file: {
    id: "file_key",
    organisationId: "suite_organisation_id",
    ownerUserId: "managed_by",
    managedBy: "place_group",
    createdBy: "made_by",
    inherits: "follows_list",
    accessVersion: "list_version",
    firstSharedAt: "shared_since",
    privateHistory: "history",
    deletedAt: "trashed_at",
    deletedBy: "trashed_by",
    lockedAt: "closed_at",
    purgeAfter: "erase_after",
    accessKeys: "list_keys",
    createdAt: "made_at",
  } satisfies ColumnMap,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const facts = async (_tx: SqlExecutor, ids: readonly string[]) =>
    new Map(
      ids.map((id) => [
        id,
        { holdsOutsiderData: false, hasScheduled: false, ...h.about(id) },
      ]),
    );
  const common = {
    titleColumn: "title",
    usable: false,
    allowed: { user: "change", team: "change", org: "change" },
    retention: "deletable",
    offboardingFacts: facts,
  } as const;
  const { note, note_section } = real.accessRegistry.types;
  const registry = defineAccessRegistry({
    productKey: real.accessRegistry.productKey,
    adminLikeGroups: real.accessRegistry.adminLikeGroups,
    groupsWithoutPerson: real.accessRegistry.groupsWithoutPerson,
    companyKeys: real.accessRegistry.companyKeys,
    types: {
      note: { ...note!, offboardingFacts: facts },
      note_section: { ...note_section!, offboardingFacts: facts },
      case_file: {
        ...common,
        table: "fixture_files",
        columns: h.file,
        link: (id) => `/files/${id}`,
        labels: { en: "File", de: "Akte" },
      },
      case_page: {
        ...common,
        table: "fixture_pages",
        columns: { ...h.file, id: "page_key", organisationId: null },
        parent: {
          type: "case_file",
          column: "of_file",
          relation: "file",
          required: true,
        },
        link: (id) => `/pages/${id}`,
        labels: { en: "Page", de: "Seite" },
      },
    },
  });
  return {
    ...real,
    // Open for the tests that change a declaration.
    accessRegistry: {
      ...registry,
      types: Object.fromEntries(
        Object.entries(registry.types).map(([name, type]) => [
          name,
          { ...type },
        ]),
      ),
    },
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { eraseNeverShared, handOver, neverShared, privateAccountsOf } =
  await import("@/lib/access/hand-over");
const { accessRegistry } = await import("@/lib/access/registry");
const { fromPrisma } = await import("@/lib/platform-client/core/access-list");
const { deletePerson, PERSON_EXECUTORS, PERSON_PLAN } =
  await import("@/server/services/platform-delete-member");
const { reassignOwner } = await import("@/server/services/platform-reassign");
const { POST } = await import("@/app/api/platform/reassign-owner/route");

const FILE = "case_file" as AccessType;
const PAGE = "case_page" as AccessType;
/** What is contained first, as in the plan of the person deletion. */
const TABLES = [
  [PAGE, "fixture_pages", "page_key"],
  [FILE, "fixture_files", "file_key"],
] as const;

const types = accessRegistry.types as unknown as Record<
  string,
  Record<string, unknown>
>;
const asDeclared = Object.fromEntries(
  Object.entries(types).map(([name, type]) => [name, { ...type }]),
);

const accessColumns = `
  managed_by text, place_group text, made_by text, follows_list boolean NOT NULL DEFAULT false,
  list_version integer NOT NULL DEFAULT 1, shared_since timestamptz, history text NOT NULL DEFAULT 'known',
  trashed_at timestamptz, trashed_by text, closed_at timestamptz, erase_after timestamptz,
  list_keys text[] NOT NULL DEFAULT '{}', made_at timestamptz NOT NULL DEFAULT now(), title text`;
const DROP = `DROP TABLE IF EXISTS fixture_pages; DROP TABLE IF EXISTS fixture_files;`;

interface Seed {
  organisationId?: string;
  owner?: string;
  /** Only a page. */
  file?: string;
  /** Only a page: it takes the list of its file. */
  follows?: boolean;
  entries?: [principal: string, level: StoredLevel][];
  locked?: boolean;
}

describe.skipIf(!url)("types whose columns have names of their own", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let other: SeededOrg;
  let leaver: string;
  let successor: string;
  const colleague = randomUUID();

  const seed = async (one: Seed = {}): Promise<string> => {
    const id = randomUUID();
    const owner = one.owner ?? leaver;
    const entries = one.entries ?? [];
    const isPage = one.file !== undefined;
    const row: Record<string, unknown> = {
      [isPage ? "page_key" : "file_key"]: id,
      ...(isPage
        ? { of_file: one.file, follows_list: one.follows ?? false }
        : { suite_organisation_id: one.organisationId ?? org.id }),
      managed_by: owner,
      made_by: owner,
      title: "Merger with Contoso",
      shared_since: entries.length > 0 ? new Date() : null,
      closed_at: one.locked ? new Date() : null,
      list_keys: accessKeysOf({
        ownerUserId: owner.toLowerCase(),
        managedBy: null,
        entries: entries.map(([principal, level]) => ({
          principal,
          level,
        })) as never,
      }),
    };
    const names = Object.keys(row);
    await client.query(
      `INSERT INTO ${isPage ? "fixture_pages" : "fixture_files"} (${names.join(", ")})
       VALUES (${names.map((_, at) => `$${at + 1}`).join(", ")})`,
      Object.values(row),
    );
    for (const [principal, level] of entries)
      await seedEntry(
        client,
        org,
        isPage ? PAGE : FILE,
        id,
        principal,
        level,
        owner.toLowerCase(),
      );
    return id;
  };
  /** `undefined` = the row is gone. */
  const rowOf = async (id: string) =>
    (
      await client.query<{ owner: string; keys: string[]; locked: boolean }>(
        TABLES.map(
          ([, table, key]) =>
            `SELECT managed_by AS owner, list_keys AS keys, closed_at IS NOT NULL AS locked FROM ${table} WHERE ${key} = $1`,
        ).join(" UNION ALL "),
        [id],
      )
    ).rows[0];
  const ownerOf = async (id: string) => (await rowOf(id))?.owner;
  const erase = () => deletePerson(org.id, leaver, successor, randomUUID());
  const move = (type: AccessType, over: object = {}) =>
    withAccessTx((sql) =>
      handOver(sql, {
        organisationId: org.id,
        type,
        fromUserId: leaver,
        toUserId: successor,
        ...over,
      }),
    );
  /** A colleague's file works with it: that has to stay (contract 24z.39). */
  const othersUse = async (type: AccessType, id: string) =>
    seedUse(client, org, type, [id], {
      type: FILE,
      id: await seed({ owner: colleague }),
    });
  const shared = (): Pick<Seed, "entries"> => ({
    entries: [[`user:${colleague}`, "see"]],
  });

  beforeAll(async () => {
    await client.connect();
    await client.query(DROP);
    await client.query(
      `CREATE TABLE fixture_files (file_key text PRIMARY KEY, suite_organisation_id text NOT NULL, ${accessColumns});
       CREATE TABLE fixture_pages (page_key text PRIMARY KEY, of_file text NOT NULL REFERENCES fixture_files, ${accessColumns});`,
    );
    // What a Lab adds to the plan of the person deletion for its types.
    (PERSON_PLAN as unknown[]).unshift(
      ...TABLES.flatMap(([type, table]) => {
        PERSON_EXECUTORS[`${table}_private`] = (tx, { soleUses, ...who }) =>
          eraseNeverShared(fromPrisma(tx), { ...who, type }, soleUses);
        PERSON_EXECUTORS[`${table}_shared`] = (
          tx,
          { organisationId, userId, toUserId, soleUses },
        ) =>
          handOver(fromPrisma(tx), {
            organisationId,
            type,
            fromUserId: userId,
            toUserId,
            everSharedOnly: true,
            soleUses,
          });
        const line = { table, column: "managed_by", scope: "the fixture" };
        return [
          { ...line, id: `${table}_private`, treatment: "delete_rows" },
          { ...line, id: `${table}_shared`, treatment: "reassign" },
        ];
      }),
    );
  });
  beforeEach(async () => {
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    org = await seedOrg(client);
    other = await seedOrg(client);
    leaver = randomUUID();
    successor = randomUUID();
    h.about = () => ({});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const [name, declared] of Object.entries(asDeclared)) {
      for (const key of Object.keys(types[name]!)) delete types[name]![key];
      Object.assign(types[name]!, declared);
    }
    await client.query(`DELETE FROM fixture_pages; DELETE FROM fixture_files;`);
    await client.query(
      `DELETE FROM brain_marks WHERE organisation_id = ANY($1)`,
      [[org.id, other.id]],
    );
    await dropOrg(client, org);
    await dropOrg(client, other);
  });
  afterAll(async () => {
    await client.query(DROP);
    await client.end();
    await db.$disconnect();
  });

  describe("a file with other column names", () => {
    it("is erased, handed over and counted when its person is erased", async () => {
      const mine = await seed();
      const loud = await seed({ owner: leaver.toUpperCase() });
      const seen = await seed(shared());
      const loudSeen = await seed({
        owner: leaver.toUpperCase(),
        ...shared(),
      });
      const foreign = await seed({ organisationId: other.id });
      const theirs = await seed({ owner: colleague });

      const answer = await erase();

      expect(answer.failures).toEqual([]);
      for (const id of [mine, loud]) expect(await rowOf(id)).toBeUndefined();
      for (const id of [seen, loudSeen]) {
        const row = await rowOf(id);
        expect(row?.owner).toBe(successor);
        expect(row?.keys.sort()).toEqual(
          [`user:${successor}=own`, `user:${colleague}=see`].sort(),
        );
      }
      expect(await ownerOf(foreign)).toBe(leaver);
      expect(await ownerOf(theirs)).toBe(colleague);
      expect(
        answer.items
          .filter(({ target }) => target === "fixture_files.managed_by")
          .map(({ action, itemCount }) => [action, itemCount]),
      ).toEqual([
        ["delete_rows", 2],
        ["reassign_rows", 2],
      ]);
    });

    it("counts as one of very many, and goes in small steps under its own column name", async () => {
      await client.query(
        `INSERT INTO fixture_files (file_key, suite_organisation_id, managed_by, list_keys)
         SELECT gen_random_uuid()::text, $1, $2, ARRAY['user:' || $2 || '=own'] FROM generate_series(1, 199)`,
        [org.id, leaver],
      );
      const seen = await seed(shared());
      const page = await seed({ file: seen });

      const answer = await erase();

      expect(answer.failures).toEqual([]);
      expect(await rowOf(page)).toBeUndefined();
      expect(await ownerOf(seen)).toBe(successor);
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM fixture_files WHERE managed_by = $1`,
        [leaver],
      );
      expect(rows).toEqual([{ n: 0 }]);
      expect(
        answer.items
          .filter(({ detail }) => detail?.includes("in small steps"))
          .map(({ target, action, itemCount }) => [target, action, itemCount])
          .sort(),
      ).toEqual([
        ["fixture_files.managed_by", "delete_rows", 199],
        ["fixture_files.managed_by", "reassign_rows", 1],
        ["fixture_pages.managed_by", "delete_rows", 1],
      ]);
    }, 60_000);

    it("a locked file that has to stay is opened and goes to the successor", async () => {
      const id = await seed({ locked: true });
      await othersUse(FILE, id);
      expect((await erase()).failures).toEqual([]);
      expect(await rowOf(id)).toMatchObject({
        owner: successor,
        locked: false,
      });
    });
  });

  describe("a page without an organisation column", () => {
    it("is found through its file, and one of another organisation is not", async () => {
      const page = await seed({
        file: await seed({ owner: colleague }),
        ...shared(),
      });
      const foreign = await seed({
        file: await seed({ owner: colleague, organisationId: other.id }),
      });
      const loud = await seed({
        file: await seed({ owner: colleague, organisationId: other.id }),
        owner: leaver.toUpperCase(),
      });
      const whose = { organisationId: org.id, userId: leaver, type: PAGE };
      expect(await withAccessTx((sql) => neverShared(sql, whose))).toEqual([]);
      expect(await move(PAGE)).toBe(1);
      expect(await ownerOf(page)).toBe(successor);
      expect(await ownerOf(foreign)).toBe(leaver);
      // Not even its spelling is touched.
      expect(await ownerOf(loud)).toBe(leaver.toUpperCase());
    });

    it("attack: the person is erased in one organisation, and his page in another one stays as it is", async () => {
      const mine = await seed({ file: await seed({ owner: colleague }) });
      const foreign = await seed({
        file: await seed({ owner: colleague, organisationId: other.id }),
      });
      const before = await rowOf(foreign);
      expect((await erase()).failures).toEqual([]);
      expect(await rowOf(mine)).toBeUndefined();
      expect(await rowOf(foreign)).toEqual(before);
    });

    it.each([0, 201])(
      "goes with the text of a file that has to stay, beside %i others",
      async (others) => {
        const file = await seed();
        const follows = await seed({ file, follows: true });
        const own = await seed({ file });
        await othersUse(FILE, file);
        await client.query(
          `INSERT INTO fixture_files (file_key, suite_organisation_id, managed_by, list_keys)
           SELECT gen_random_uuid()::text, $1, $2, ARRAY['user:' || $2 || '=own'] FROM generate_series(1, $3::int)`,
          [org.id, leaver, others],
        );
        expect((await erase()).failures).toEqual([]);
        for (const id of [file, follows])
          expect(await ownerOf(id)).toBe(successor);
        expect(await rowOf(own)).toBeUndefined();
      },
      60_000,
    );

    it("is erased with its step outside, and what has to stay is handed over", async () => {
      const ran: string[] = [];
      types[PAGE]!.outsideErase = {
        begin: async () => undefined,
        run: async ({ id }: { id: string }) => {
          ran.push(id);
          return "done";
        },
      };
      const file = await seed({ owner: colleague });
      const [goes, stays] = [await seed({ file }), await seed({ file })];
      const foreign = await seed({
        file: await seed({ owner: colleague, organisationId: other.id }),
      });
      await othersUse(PAGE, stays);
      expect((await erase()).failures).toEqual([]);
      expect(ran).toEqual([goes]);
      expect(await rowOf(goes)).toBeUndefined();
      expect(await ownerOf(stays)).toBe(successor);
      expect(await ownerOf(foreign)).toBe(leaver);
    });

    it.each([
      ["lies in nothing", undefined],
      ["may lie in nothing", { required: false }],
    ])(
      "attack: a type without the column that %s is refused by its name, and nothing moves",
      async (_name, parent) => {
        const file = await seed();
        const page = await seed({ file });
        const type = types[PAGE]!;
        type.parent =
          parent === undefined
            ? undefined
            : { ...(type.parent as object), ...parent };
        await expect(move(PAGE)).rejects.toThrow(/case_page/);
        await expect(
          withAccessTx((sql) =>
            neverShared(sql, {
              organisationId: org.id,
              userId: leaver,
              type: PAGE,
            }),
          ),
        ).rejects.toThrow(/case_page/);
        await expect(erase()).rejects.toThrow(/case_page/);
        for (const id of [file, page]) expect(await ownerOf(id)).toBe(leaver);
      },
    );
  });

  describe("the private outside accounts of a person", () => {
    const isAccount = (...ids: string[]) => {
      h.about = (id) => ({ personal: ids.includes(id) });
    };
    const accounts = () =>
      withAccessTx((sql) =>
        privateAccountsOf(sql, { organisationId: org.id, userId: leaver }),
      );
    const door = async (from = leaver) => {
      vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
      const response = await POST(
        new NextRequest("http://lab.test/api/platform/reassign-owner", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "right" },
          body: JSON.stringify({
            organisationId: org.id,
            fromUserId: from,
            toUserId: successor,
          }),
        }),
      );
      return { status: response.status, text: await response.text(), response };
    };
    const noteOwner = async (id: string) =>
      (
        await client.query<{ owner: string }>(
          `SELECT "ownerUserId" AS owner FROM notes WHERE id = $1
           UNION ALL SELECT "ownerUserId" FROM note_sections WHERE id = $1`,
          [id],
        )
      ).rows[0]?.owner;
    const mine = (over: object = {}) =>
      seedThing(client, org, { ownerUserId: leaver, ...over });
    const key = async () => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO api_keys (id, name, "keyHash", "organisationId", "createdByUserId") VALUES ($1, 'k', $1, $2, $3)`,
        [id, org.id, leaver],
      );
      return async () =>
        (
          await client.query(
            `SELECT "revokedAt" AS at FROM api_keys WHERE id = $1`,
            [id],
          )
        ).rows[0].at as Date | null;
    };

    it("are named by type and id, in every type, and nobody else's are", async () => {
      const file = await seed();
      const page = await seed({ file, follows: true });
      const note = await mine();
      const usedByOthers = await mine({
        entries: [[`user:${colleague}`, "use"]],
      });
      const foreign = await seed({ organisationId: other.id });
      const theirs = await seed({ owner: colleague });
      const plain = await mine();
      isAccount(file, page, note, usedByOthers, foreign, theirs);
      const found = await accounts();
      expect(found).toHaveLength(3);
      expect(found).toEqual(
        expect.arrayContaining([
          { type: "note", id: note, organisationId: org.id },
          { type: "case_file", id: file, organisationId: org.id },
          { type: "case_page", id: page, organisationId: org.id },
        ]),
      );
      expect(JSON.stringify(found)).not.toContain(plain);
    });

    it("are found under another spelling of the person and of the organisation", async () => {
      const id = await seed({ owner: leaver.toUpperCase() });
      isAccount(id);
      expect(
        await withAccessTx((sql) =>
          privateAccountsOf(sql, {
            organisationId: org.id.toUpperCase(),
            userId: leaver.toUpperCase(),
          }),
        ),
      ).toEqual([{ type: "case_file", id, organisationId: org.id }]);
    });

    it.each([
      ["a note", async () => mine()],
      ["a section in a note", async () => mine({ noteId: await mine() })],
      [
        "a section that follows its note",
        async () => mine({ noteId: await mine(), inherits: true }),
      ],
      [
        "a locked section in a note others read",
        async () =>
          mine({
            noteId: await mine({ entries: [[`user:${colleague}`, "see"]] }),
            inherits: true,
            lockedAt: new Date(),
          }),
      ],
      ["a note in the trash", async () => mine({ deletedAt: new Date() })],
      ["a thing of a type this door does not name", async () => seed()],
    ])(
      "reassign-owner with a private account of the person, %s, moves nothing",
      async (_name, make) => {
        const plain = await mine();
        const account = await make();
        isAccount(account);
        const revokedAt = await key();
        const { status, text, response } = await door(leaver.toUpperCase());
        expect(status).toBe(409);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(JSON.parse(text)).toEqual({
          success: false,
          error: {
            code: "PRIVATE_ACCOUNT_NOT_ERASED",
            message: expect.any(String),
          },
        });
        // Neither how many, nor which, nor whose.
        for (const word of ["title", "Merger", account, plain, leaver])
          expect(text).not.toContain(word);
        expect(await noteOwner(plain)).toBe(leaver);
        expect((await noteOwner(account)) ?? (await ownerOf(account))).toBe(
          leaver,
        );
        expect(await revokedAt()).toBeNull();
        const { rows } = await client.query(
          `SELECT 1 FROM access_events WHERE organisation_id = $1 UNION ALL
           SELECT 1 FROM access_offboarding_items WHERE organisation_id = $1`,
          [org.id],
        );
        expect(rows).toEqual([]);
        // Whoever calls the service itself is stopped as well.
        await expect(
          reassignOwner(org.id, leaver, successor),
        ).rejects.toMatchObject({ name: "PrivateAccountError" });
      },
    );

    it("a Lab that hands over one type only is stopped too", async () => {
      const file = await seed();
      isAccount(await mine());
      await expect(move(FILE)).rejects.toThrow("PRIVATE_ACCOUNT_NOT_ERASED");
      expect(await ownerOf(file)).toBe(leaver);
    });

    it("reassign-owner without one answers as today, field by field", async () => {
      const [note, usedByOthers] = [
        await mine(),
        await mine({ entries: [[`user:${colleague}`, "use"]] }),
      ];
      const part = await mine({ noteId: note });
      const foreign = await seed({ organisationId: other.id });
      const theirs = await seedThing(client, org, { ownerUserId: colleague });
      // One that others use is no private account, and neither is one of somebody else.
      isAccount(usedByOthers, foreign, theirs);
      const revokedAt = await key();
      const { status, text } = await door();
      expect(status).toBe(200);
      expect(JSON.parse(text)).toEqual({
        success: true,
        data: {
          source: "examplelab",
          organisationId: org.id,
          reassigned: { note: 2, note_section: 1 },
          revokedApiKeys: 1,
        },
      });
      for (const id of [note, usedByOthers, part])
        expect(await noteOwner(id)).toBe(successor);
      expect(await noteOwner(theirs)).toBe(colleague);
      expect(await ownerOf(foreign)).toBe(leaver);
      expect(await revokedAt()).toBeInstanceOf(Date);
    });
  });
});

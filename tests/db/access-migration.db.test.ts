import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { AccessKitConfig, PlatformExport } from "../access-kit";
import { testDatabaseUrl } from "./database-url";
import { actorOf } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

vi.mock("server-only", () => ({}));

/**
 * `npm run access:kit` on this Lab's own tables: the map, the commands and what
 * the operator reads. The kit has its own tests in beyondles-shared; here stands
 * that this Lab hands it the right rows and the right settings.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { runWithOpening } = await import("../access-migration/open-writes");
const { accessKitConfig, fetchExport, workFolder } =
  await import("../access-migration/config");
const { readAskers, recordWorld } =
  await import("../access-migration/record-world");
const { closeWrites, forgetMaintenance, openWrites, writesClosed } =
  await import("@/lib/access/maintenance");
const { db } = await import("@/lib/db");
const { createNote } = await import("@/server/services/notes");

const lab = path.resolve(__dirname, "..", "..");

describe("the settings of the access kit", () => {
  it("writes nowhere without a folder, and never into the repository", () => {
    expect(() => workFolder({})).toThrow("ACCESS_KIT_FOLDER is not set");
    for (const inside of [lab, path.join(lab, "tests"), "."]) {
      expect(() =>
        workFolder({ ACCESS_KIT_FOLDER: path.resolve(lab, inside) }),
      ).toThrow("outside it");
    }
    expect(workFolder({ ACCESS_KIT_FOLDER: tmpdir() })).toBe(
      path.resolve(tmpdir()),
    );
  });

  it("asks the platform with the Lab's key, and takes no answer but a whole one", async () => {
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test/");
    vi.stubEnv("PLATFORM_API_KEY", "service-key-of-this-test");
    const org = randomUUID();
    const asked = vi.fn<
      (address: string, init?: RequestInit) => Promise<Response>
    >(async () => Response.json({ success: true, data: { schemaVersion: 1 } }));
    expect(await fetchExport(org, asked as never)).toEqual({
      schemaVersion: 1,
    });
    expect(asked.mock.calls[0][0]).toBe(
      `https://platform.test/api/access/orgs/${org}/export-for-migration`,
    );
    expect(new Headers(asked.mock.calls[0][1]?.headers).get("x-api-key")).toBe(
      "service-key-of-this-test",
    );
    for (const answer of [
      new Response("", { status: 502 }),
      Response.json({ success: false }, { status: 403 }),
      Response.json({ success: true }),
    ]) {
      await expect(
        fetchExport(org, (async () => answer) as never),
      ).rejects.toThrow("gave no export");
    }
    vi.stubEnv("PLATFORM_API_KEY", "");
    await expect(fetchExport(org, asked as never)).rejects.toThrow(
      "PLATFORM_API_KEY",
    );
    vi.unstubAllEnvs();
  });
});

describe.skipIf(!url)("moving an organisation to the access lists", () => {
  const client = new Client({ connectionString: url });
  const pool = new Pool({ connectionString: url, max: 5 });
  const [anna, ben, cem, eva] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [team, otherTeam] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let folder: string;
  let said: string[];
  let config: AccessKitConfig;

  const exported = (): PlatformExport => ({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    organisationId: org.id,
    product: "examplelab",
    settings: {
      membersMayShareOrg: true,
      membersMayCreateCollections: true,
      governed: true,
      accessMode: "assigned",
      personalAllowed: true,
    },
    grants: [],
    teams: [
      {
        id: team,
        archived: false,
        members: [
          { userId: anna, role: "manager" },
          { userId: ben, role: "member" },
        ],
      },
      {
        id: otherTeam,
        archived: false,
        members: [{ userId: cem, role: "member" }],
      },
    ],
    members: [
      ...[anna, ben, cem].map((userId) => ({
        userId,
        active: true,
        orgRole: "member",
        productRole: "user" as const,
      })),
      { userId: eva, active: false, orgRole: "member", productRole: null },
    ],
    shares: [],
  });
  const note = async (
    ownerUserId: string | null,
    visibility: string,
    collectionId: string | null = null,
  ) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO notes (id, "organisationId", title, "ownerUserId", visibility, "collectionId", "updatedAt") VALUES ($1, $2, 'Old', $3, $4::"Visibility", $5, now())`,
      [id, org.id, ownerUserId, visibility, collectionId],
    );
    return id;
  };
  const section = async (noteId: string) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO note_sections (id, "organisationId", "noteId", title, "updatedAt") VALUES ($1, $2, $3, 'Old', now())`,
      [id, org.id, noteId],
    );
    return id;
  };
  const listOf = async (id: string) =>
    Object.fromEntries(
      (await db.accessEntry.findMany({ where: { objectId: id } })).map(
        ({ principal, level }) => [principal, level],
      ),
    );
  const kit = (...argv: string[]) =>
    runWithOpening([...argv, "--org", org.id], config, (line) =>
      said.push(line),
    );

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    if (org) await dropOrg(client, org);
    org = await seedOrg(client);
    if (folder) rmSync(folder, { recursive: true, force: true });
    folder = mkdtempSync(path.join(tmpdir(), "access-kit-"));
    said = [];
    config = {
      ...accessKitConfig({ ACCESS_KIT_FOLDER: folder }, pool),
      fetchExport: async () => exported(),
      maintenance: {
        close: (id) => closeWrites(id, { wait: async () => undefined }),
        open: openWrites,
      },
    };
    forgetMaintenance();
  });
  afterAll(async () => {
    await dropOrg(client, org);
    rmSync(folder, { recursive: true, force: true });
    await client.end();
    await pool.end();
    await db.$disconnect();
  });

  it("gives every thing the list it has today, a section the one of its note", async () => {
    const [mine, ours, everybodys, machine] = [
      await note(anna, "PRIVATE"),
      await note(anna, "COLLECTION", team),
      await note(ben, "ORGANISATION"),
      await note(null, "ORGANISATION"),
    ];
    const part = await section(ours);
    expect(await kit("migrate", "--final"), said.join("\n")).toBe(0);
    expect(await listOf(mine)).toEqual({});
    expect(await listOf(ours)).toEqual({ [`team:${team}`]: "change" });
    expect(await listOf(everybodys)).toEqual({ [`org:${org.id}`]: "change" });
    expect(await listOf(machine)).toEqual({ [`org:${org.id}`]: "change" });
    expect(
      await db.note.findUniqueOrThrow({ where: { id: mine } }),
    ).toMatchObject({
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`],
      title: "Old",
    });
    expect(
      (await db.note.findUniqueOrThrow({ where: { id: machine } })).managedBy,
    ).toBe(`group:product-admins:examplelab:${org.id}`);
    expect(
      await db.noteSection.findUniqueOrThrow({ where: { id: part } }),
    ).toMatchObject({ inherits: true, ownerUserId: null, accessKeys: [] });
    // It says so itself, and it stays closed until the operator has switched the code.
    expect(said.join("\n")).toContain("Completed. Switch the code now");
    expect(await writesClosed(org.id)).toBe(true);
    expect(await kit("migrate", "--final")).toBe(1);
    expect(said.at(-1)).toContain("ALREADY_COMPLETE");
  });

  it("open-writes ends the pause after a run that passed, and refuses before", async () => {
    await note(anna, "PRIVATE");
    expect(await kit("open-writes")).toBe(1);
    expect(await kit("migrate")).toBe(0);
    expect(await kit("open-writes")).toBe(1);
    await closeWrites(org.id, { wait: async () => undefined });
    expect(await kit("open-writes")).toBe(1);
    expect(await writesClosed(org.id)).toBe(true);

    expect(await kit("migrate", "--final"), said.join("\n")).toBe(0);
    expect(said.at(-1)).toContain(`open-writes --org ${org.id}`);
    // The neighbours have to know before anybody writes (contract 24z.38 b).
    expect(said.at(-1)).toContain("access_model = 'lists'");
    expect(await writesClosed(org.id)).toBe(true);
    await expect(
      createNote(await actorOf(org.id, { userId: anna }), {
        title: "Too early",
        body: "",
      }),
    ).rejects.toMatchObject({ code: "maintenance" });
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await writesClosed(org.id)).toBe(false);
    const actor = await actorOf(org.id, { userId: anna });
    expect(
      (await createNote(actor, { title: "New", body: "" })).access.level,
    ).toBe("owner");
    // It opens the writes and nothing else: the run stays completed.
    expect(await kit("migrate", "--final")).toBe(1);
    expect(said.at(-1)).toContain("ALREADY_COMPLETE");
    expect(await writesClosed(org.id)).toBe(false);
    expect(await kit("open-writes", "--force")).toBe(2);
  });

  it("a held run completes nothing until all are held; one of them alone can still go back", async () => {
    const second = await seedOrg(client);
    const run = (...argv: string[]) =>
      runWithOpening(argv, config, (line) => said.push(line));
    const final = (id: string) =>
      run("migrate", "--final", "--hold", "--org", id);
    try {
      config.fetchExport = async (organisationId) => ({
        ...exported(),
        organisationId,
      });
      const [database, ...more] = (await config.databases?.()) ?? [];
      expect(more).toEqual([]);
      // Every organisation of this Lab, whatever it holds. The others of this database are not of this test.
      expect(database!.organisations).toEqual(
        expect.arrayContaining([org.id, second.id]),
      );
      config.databases = async () => [
        { ...database!, organisations: [org.id, second.id] },
      ];

      expect(await final(org.id), said.join("\n")).toBe(0);
      expect(said.join("\n")).not.toContain("open-writes");
      expect(await run("open-writes", "--org", org.id)).toBe(1);
      expect(await run("complete")).toBe(1);
      expect(said.join("\n")).toContain(`not held: ${second.id}`);
      expect(await run("restore-owners", "--org", org.id)).toBe(0);

      expect(await final(org.id), said.join("\n")).toBe(0);
      expect(await final(second.id), said.join("\n")).toBe(0);
      expect(await run("complete"), said.join("\n")).toBe(0);
      expect(said.at(-1)).toContain("open-writes --org <organisation id>");
      for (const { id } of [org, second]) {
        expect(await writesClosed(id)).toBe(true);
        expect(await run("open-writes", "--org", id)).toBe(0);
        expect(await writesClosed(id)).toBe(false);
      }
    } finally {
      await dropOrg(client, second);
    }
  });

  it("a dry run writes nothing, a rehearsal leaves the old columns and the writes alone", async () => {
    const id = await note(anna, "COLLECTION", team);
    expect(await kit("migrate", "--dry-run"), said.join("\n")).toBe(0);
    expect(await listOf(id)).toEqual({});
    expect(await kit("migrate"), said.join("\n")).toBe(0);
    expect(await listOf(id)).toEqual({ [`team:${team}`]: "change" });
    expect(await db.note.findUniqueOrThrow({ where: { id } })).toMatchObject({
      visibility: "COLLECTION",
      collectionId: team,
      ownerUserId: anna,
    });
    expect(await writesClosed(org.id)).toBe(false);
    expect(await kit("compare"), said.join("\n")).toBe(0);
    // Ids and numbers only.
    expect(
      readFileSync(path.join(folder, `access-report.${org.id}.json`), "utf8"),
    ).not.toContain("Old");
  });

  it("a final run that stops is taken back by restore-owners, which opens the writes", async () => {
    const id = await note(anna.toUpperCase(), "COLLECTION", team);
    // Somebody has given access here already: the run may not write over it, and does not complete.
    const touched = await note(ben, "PRIVATE");
    await client.query(
      `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level) VALUES ($1, 'note', $2, $3, 'see')`,
      [org.id, touched, `user:${cem}`],
    );
    expect(await kit("migrate", "--final")).toBe(1);
    expect(said.join("\n")).toContain("STOPPED");
    expect(await writesClosed(org.id)).toBe(true);
    const after = await db.note.findUniqueOrThrow({ where: { id } });
    expect(after.ownerUserId).toBe(anna);
    expect(await kit("restore-owners"), said.join("\n")).toBe(0);
    expect(
      (await db.note.findUniqueOrThrow({ where: { id } })).ownerUserId,
    ).toBe(anna.toUpperCase());
    forgetMaintenance();
    expect(await writesClosed(org.id)).toBe(false);
  });

  it("record asks the running Lab as each person and writes ids, never a title", async () => {
    const file = path.join(folder, "askers.json");
    writeFileSync(file, JSON.stringify({ people: { owner: "key-of-anna" } }));
    expect(() => readAskers(file)).toThrow("team member");
    writeFileSync(
      file,
      JSON.stringify({
        people: {
          owner: "key-of-anna",
          "team member": "key-of-ben",
          "team manager": null,
          outsider: null,
          "organisation admin": null,
          "other organisation": null,
        },
        machines: { "worker key": "key-of-the-lab" },
      }),
    );
    const id = await note(anna, "PRIVATE");
    const part = await section(id);
    let busy = true;
    const ask = vi.fn(async (address: string, init?: RequestInit) => {
      if (busy) {
        busy = false;
        return new Response("{}", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      const seen =
        new Headers(init?.headers).get("x-api-key") === "key-of-anna";
      const list = address.endsWith("/api/v1/notes");
      if (list)
        return Response.json({ data: seen ? [{ id, title: "Old" }] : [] });
      return seen
        ? Response.json({
            data: { id: address.split("/").at(-1), title: "Old" },
          })
        : Response.json({ error: {} }, { status: 404 });
    });
    const waited: number[] = [];
    config.record = recordWorld({
      labUrl: "https://lab.test/",
      askers: readAskers(file),
      transaction: config.transaction,
      fetch: ask as never,
      wait: async (ms) => void waited.push(ms),
    });
    expect(await kit("record", "--as", "before")).toBe(0);
    expect(waited).toEqual([1_000]);
    const text = readFileSync(
      path.join(folder, `access-record.before.${org.id}.json`),
      "utf8",
    );
    expect(text).not.toMatch(/Old|key-of/);
    const { calls, missing } = JSON.parse(text) as {
      calls: { fn: string; who: string; status: number; ids: string[] }[];
      missing: string[];
    };
    expect(missing).toHaveLength(4);
    expect(
      calls
        .filter((one) => one.fn === "getNoteSection")
        .map(({ who, status, ids }) => [who, status, ids]),
    ).toEqual([
      ["owner", 200, [part]],
      ["team member", 404, []],
      ["worker key", 404, []],
    ]);
    expect(ask.mock.calls.map(([address]) => address)).toContain(
      `https://lab.test/api/v1/notes/${id}/sections/${part}`,
    );
    // A key that is not known any more is no answer about rights.
    config.record = recordWorld({
      labUrl: "https://lab.test",
      askers: readAskers(file),
      transaction: config.transaction,
      fetch: (async () => new Response("{}", { status: 401 })) as never,
    });
    await expect(kit("record", "--as", "after")).rejects.toThrow(
      "answered 401",
    );
  });
});

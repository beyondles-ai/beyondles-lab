import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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

import type { BrainFollower } from "@/lib/access/brain-marks";
import { defineAccessRegistry } from "@/lib/platform-client/core/access-list";

import { brainFile, type PlatformExport, type TodayThing } from "../access-kit";
import type { MoveConfig } from "../support/brain-after-move";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/** The followers of the Lab in this test. The example notes themselves write nothing. */
const lab = vi.hoisted(() => ({ followers: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/hooks", async () => {
  const { brainHooks } = await import("@/lib/access/brain-marks");
  return {
    brainFollowers: lab.followers,
    memoryHooks: brainHooks(lab.followers as never),
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { runWithOpening } = await import("../access-migration/open-writes");
const { accessKitConfig } = await import("../access-migration/config");
const { MIGRATION_MAP } = await import("../access-migration/migration-map");
const { closeWrites, forgetMaintenance, openWrites, writesClosed } =
  await import("@/lib/access/maintenance");
const { accessRegistry } = await import("@/lib/access/registry");
const { ADMIN_LIKE_GROUPS } = await import("@/lib/access/lab-principals");
const { db } = await import("@/lib/db");

type Old = TodayThing & { visibility?: string | null };

/**
 * After the move of an organisation: what the old code wrote into The Brain for
 * another circle than the list names now gets a mark before anybody may write.
 */
describe.skipIf(!url)("The Brain after the move", () => {
  const client = new Client({ connectionString: url });
  const pool = new Pool({ connectionString: url, max: 5 });
  const [anna, ben, team] = [randomUUID(), randomUUID(), randomUUID()];
  let org: SeededOrg;
  let folder: string;
  let said: string[];
  let config: MoveConfig;

  const note = async (
    visibility: string,
    ownerUserId: string | null = anna,
  ) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO notes (id, "organisationId", title, "ownerUserId", visibility, "collectionId", "updatedAt")
       VALUES ($1, $2, 'Old', $3, $4::"Visibility", $5, now())`,
      [
        id,
        org.id,
        ownerUserId,
        visibility,
        visibility === "COLLECTION" ? team : null,
      ],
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
  const kit = (...argv: string[]) =>
    runWithOpening([...argv, "--org", org.id], config, (line) =>
      said.push(line),
    );
  const marks = async () =>
    (
      await client.query<{ at: string }>(
        `SELECT object_type || ' ' || object_id || ' ' || array_to_string(source_refs, ',') AS at
           FROM brain_marks WHERE organisation_id = $1 ORDER BY 1`,
        [org.id],
      )
    ).rows.map(({ at }) => at);
  const marked = (...ids: string[]) =>
    ids.map((id) => `note ${id} note:${id}`).sort();
  const move = async () => {
    expect(await kit("migrate", "--final"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual([]);
  };
  const stays = async (reason: string) => {
    expect(await kit("open-writes")).toBe(1);
    expect(said.at(-1)).toContain(reason);
    expect(said.at(-1)).toContain("The writes stay closed.");
    expect(await writesClosed(org.id)).toBe(true);
    expect(await marks()).toEqual([]);
  };
  /** Where the old code wrote a note. */
  const wrote = (brainToday: (one: Old) => unknown) => {
    config = {
      ...config,
      map: {
        ...MIGRATION_MAP,
        note: { ...MIGRATION_MAP.note, brainToday: brainToday as never },
      },
    };
  };
  const follow = (note: Partial<BrainFollower>) =>
    Object.assign(lab.followers, {
      note: { addressesOf: async (_sql, { id }) => [`note:${id}`], ...note },
      note_section: { addressesOf: async (_sql, { id }) => [`part:${id}`] },
    } satisfies Record<string, BrainFollower>);
  const partsOf: BrainFollower["alsoMark"] = async (sql, { id }) =>
    (
      await sql.query<{ id: string }>(
        `SELECT id FROM note_sections WHERE "noteId" = $1`,
        [id],
      )
    ).map((part) => ({
      type: "note_section",
      id: part.id,
      organisationId: org.id,
    }));

  beforeAll(async () => {
    await client.connect();
  });
  const clear = async () => {
    if (!org) return;
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
    rmSync(folder, { recursive: true, force: true });
  };
  beforeEach(async () => {
    await clear();
    org = await seedOrg(client);
    folder = mkdtempSync(path.join(tmpdir(), "access-kit-"));
    said = [];
    for (const type of Object.keys(lab.followers)) delete lab.followers[type];
    follow({ entriesOf: async () => [], alsoMark: partsOf });
    config = {
      ...accessKitConfig({ ACCESS_KIT_FOLDER: folder }, pool),
      fetchExport: async (): Promise<PlatformExport> => ({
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
            members: [{ userId: anna, role: "manager" }],
          },
        ],
        members: [anna, ben].map((userId) => ({
          userId,
          active: true,
          orgRole: "member",
          productRole: "user" as const,
        })),
        shares: [],
      }),
      maintenance: {
        close: (id) => closeWrites(id, { wait: async () => undefined }),
        open: openWrites,
      },
    };
    wrote(() => ({ kind: "company" }));
    forgetMaintenance();
  });
  afterAll(async () => {
    await clear();
    await client.end();
    await pool.end();
    await db.$disconnect();
  });

  it("marks exactly what lies in the wrong place, and then opens", async () => {
    const [mine, ours, everybodys] = [
      await note("PRIVATE"),
      await note("COLLECTION"),
      await note("ORGANISATION"),
    ];
    // Marked with the note they lie in by the hooks, but nothing of them moved.
    await section(mine);
    await section(everybodys);
    await move();
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual(marked(mine, ours));
    expect(said.join("\n")).toContain("note: 2");
    expect(await writesClosed(org.id)).toBe(false);
  });

  it("a second start sets the same marks and changes nothing else", async () => {
    const mine = await note("PRIVATE");
    await move();
    expect(await kit("open-writes")).toBe(0);
    expect(await kit("open-writes")).toBe(0);
    expect(await marks()).toEqual(marked(mine));
  });

  it("something made from a marked thing gets its mark too", async () => {
    const mine = await note("PRIVATE");
    lab.followers.report = {
      addressesOf: async () => ["report:1"],
      madeFrom: async () => [],
    } satisfies BrainFollower;
    follow({
      entriesOf: async () => [],
      alsoMark: async () => [
        { type: "report", id: "1", organisationId: org.id },
      ],
    });
    await move();
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual([...marked(mine), "report 1 report:1"]);
  });

  describe("something that is no type of the registry and writes: a report made from notes", () => {
    /** Where the old code wrote each report, and the note it is made from. */
    let reports: { id: string; from: string }[];
    const writesReports = () => {
      follow({});
      lab.followers.report = {
        addressesOf: async (_sql, { id }) => [`report:${id}`],
        entriesOf: async () => [],
        madeFrom: async (_sql, { id, organisationId }) =>
          reports
            .filter((one) => one.id === id)
            .map((one) => ({ type: "note", id: one.from, organisationId })),
      } satisfies BrainFollower;
      config = { ...config, map: MIGRATION_MAP };
    };

    it("does not say where the old code wrote it: refused, before the dry run and before the opening", async () => {
      reports = [];
      writesReports();
      for (const mode of [["--dry-run"], [], ["--final"]]) {
        expect(await kit("migrate", ...mode)).toBe(1);
        expect(said.at(-1)).toContain("report");
        expect(said.at(-1)).toContain("madeToday");
        expect(await writesClosed(org.id)).toBe(false);
      }
      const { report } = lab.followers;
      delete lab.followers.report;
      await move();
      lab.followers.report = report;
      await stays("madeToday");
    });

    it("every report the lists now send elsewhere gets its mark, although nothing names it in alsoMark", async () => {
      const [mine, everybodys] = [
        await note("PRIVATE"),
        await note("ORGANISATION"),
      ];
      reports = [
        { id: "narrow", from: mine },
        { id: "right", from: everybodys },
        { id: "never", from: mine },
      ];
      writesReports();
      const seen: unknown[] = [];
      config = {
        ...config,
        madeToday: {
          report: async (_sql, organisationId, before) => {
            seen.push([organisationId, before("note", mine)?.ownerUserId]);
            return reports.map(({ id }) => ({
              id,
              brain: { kind: id === "never" ? "none" : "company" },
            }));
          },
        },
      };
      await move();
      expect(await kit("open-writes"), said.join("\n")).toBe(0);
      expect(await marks()).toEqual([
        "report narrow report:narrow",
        "report never report:never",
      ]);
      expect(said.join("\n")).toContain("report: 2");
      expect(seen).toEqual([[org.id, anna]]);
    });
  });

  it("the example notes wrote nothing, so nothing is marked", async () => {
    config = { ...config, map: MIGRATION_MAP };
    follow({ alsoMark: partsOf });
    await section(await note("PRIVATE"));
    await note("ORGANISATION");
    await move();
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual([]);
  });

  it("a Lab that writes no more still has the old text forgotten, and only where there was one", async () => {
    follow({});
    const [mine] = [await note("PRIVATE"), await note("ORGANISATION", ben)];
    const wide = await note("COLLECTION");
    wrote(({ visibility }) =>
      visibility === "COLLECTION" ? { kind: "company" } : { kind: "none" },
    );
    await move();
    const listed = JSON.parse(readFileSync(brainFile(folder, org.id), "utf8"));
    expect(listed.things.note).toContain(mine);
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual(marked(wide));
  });

  it("a type that writes and does not say where it wrote is refused, before the dry run and before the opening", async () => {
    await note("PRIVATE");
    const { map } = config;
    config = { ...config, map: MIGRATION_MAP };
    config.map = {
      ...MIGRATION_MAP,
      note: { ...MIGRATION_MAP.note, brainToday: undefined },
    };
    const forgotten = config.map;
    for (const mode of [["--dry-run"], [], ["--final"]]) {
      expect(await kit("migrate", ...mode)).toBe(1);
      expect(said.at(-1)).toContain("note");
      expect(said.at(-1)).toContain("brainToday");
      expect(await writesClosed(org.id)).toBe(false);
    }
    config = { ...config, map };
    await move();
    config = { ...config, map: forgotten };
    await stays("brainToday");
  });

  describe("the file of the kit", () => {
    const change = (of: Record<string, unknown>) => {
      const file = brainFile(folder, org.id);
      const now = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...now, ...of }));
    };
    beforeEach(async () => {
      await note("PRIVATE");
      await move();
    });

    it("is missing: refused", async () => {
      unlinkSync(brainFile(folder, org.id));
      await stays("is missing");
    });
    it("is no file of the kit: refused", async () => {
      writeFileSync(brainFile(folder, org.id), "{");
      await stays("cannot be read");
    });
    it.each([
      ["of a dry run", { mode: "dry-run" }, "not of the final run"],
      ["of a rehearsal", { mode: "rehearsal" }, "not of the final run"],
      ["of an older export", { exportChecksum: "0" }, "not of the final run"],
      [
        "of another organisation",
        { organisationId: randomUUID() },
        "not of the final run",
      ],
      ["without the type", { things: {} }, "says nothing about note"],
    ])("is %s: refused", async (_what, of, reason) => {
      change(of);
      await stays(reason);
    });
  });

  it("the marks fail half way: not one stands, and the organisation stays closed", async () => {
    await note("PRIVATE");
    await note("COLLECTION");
    await move();
    let asked = 0;
    follow({
      entriesOf: async () => [],
      addressesOf: async (_sql, { id }) => {
        asked += 1;
        if (asked === 2) throw new Error(`secret ${id}`);
        return [`note:${id}`];
      },
    });
    await stays("could not be set");
    expect(said.join("\n")).not.toContain("secret");
    follow({ entriesOf: async () => [] });
    expect(await kit("open-writes")).toBe(0);
    expect(await marks()).toHaveLength(2);
  });

  it("a type made from others is compared here, with its sources and the owner it had", async () => {
    // In capitals the old code sent the owner, and the kit writes him in lower case.
    const [mine, everybodys, capitals] = [
      await note("PRIVATE"),
      await note("ORGANISATION"),
      await note("PRIVATE", anna.toUpperCase()),
    ];
    const [narrow, wide, respelled] = [
      await section(everybodys),
      await section(everybodys),
      await section(capitals),
    ];
    const madeFrom: Record<string, string> = {
      [narrow]: mine,
      [wide]: everybodys,
      [respelled]: capitals,
    };
    const { types } = accessRegistry;
    follow({});
    lab.followers.note_section = {
      addressesOf: async (_sql, { id }) => [`part:${id}`],
      entriesOf: async () => [],
    } satisfies BrainFollower;
    const place = ({ visibility, ownerUserId }: Old) =>
      visibility === "ORGANISATION"
        ? { kind: "company" }
        : { kind: "owner", userId: ownerUserId };
    config = {
      ...config,
      registry: defineAccessRegistry({
        productKey: accessRegistry.productKey,
        adminLikeGroups: ADMIN_LIKE_GROUPS,
        types: {
          ...types,
          note_section: {
            ...types.note_section,
            sources: async (_tx, ids) =>
              new Map(
                ids.map((id) => [id, [{ type: "note", id: madeFrom[id] }]]),
              ),
          },
        },
      }),
      map: {
        note: MIGRATION_MAP.note,
        note_section: {
          ...MIGRATION_MAP.note_section,
          brainToday: (_one, parent) => place(parent as Old) as never,
        },
      },
    };
    await move();
    const listed = JSON.parse(readFileSync(brainFile(folder, org.id), "utf8"));
    // The kit looks at the own list only, so it cannot know what a section is made from.
    expect(listed.things.note_section).toEqual([respelled]);
    expect(await kit("open-writes"), said.join("\n")).toBe(0);
    expect(await marks()).toEqual(
      [narrow, respelled].map((id) => `note_section ${id} part:${id}`).sort(),
    );
    expect(said.join("\n")).toContain("note_section: 2");
  });
});

import path from "node:path";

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

import { loadEntry } from "../support/tsx-entry-load";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedNote, seedOrg, type SeededOrg } from "./seed";

/**
 * A sweep of a type that names the column of the company differently, or whose
 * rows may belong to none (src/lib/access/jobs-wait.ts), on real rows and the
 * real switch; and the nightly jobs of the access lists run by a process that
 * is not Next.
 *
 * The notes of the template have no such column, so here `createdBy` plays it:
 * a text column that may be empty and is not called `organisationId`.
 */
vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { openOrganisationsOnly } = await import("@/lib/access/jobs-wait");

describe.skipIf(!url)("a sweep by another column", () => {
  const client = new Client({ connectionString: url });
  /** Where the rows lie. It is never closed: only the other column says whose they are. */
  let holder: SeededOrg;
  let shut: SeededOrg;
  let open: SeededOrg;

  const close = (id: string) =>
    closeWrites(id, { wait: async () => undefined });
  const companyNote = (company: string | null, title = "wanted") =>
    seedNote(client, holder, {
      title,
      createdBy: company,
      ownerUserId: "anna",
    });
  const found = async (...conditions: object[]) =>
    (
      await db.note.findMany({
        where: { AND: [{ organisationId: holder.id }, ...conditions] },
        select: { id: true },
      })
    )
      .map((row) => row.id)
      .sort();

  beforeAll(async () => {
    await client.connect();
    [holder, shut, open] = [
      await seedOrg(client),
      await seedOrg(client),
      await seedOrg(client),
    ];
  });
  beforeEach(() => {
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.note.deleteMany({ where: { organisationId: holder.id } });
    await openWrites(shut.id);
    await client.query(
      `DELETE FROM access_migration WHERE organisation_id = $1`,
      [shut.id],
    );
    forgetMaintenance();
  });
  afterAll(async () => {
    for (const one of [holder, shut, open]) await dropOrg(client, one);
    await client.end();
    await db.$disconnect();
  });

  it("the call without arguments gives the same object as before", async () => {
    expect(await openOrganisationsOnly()).toEqual({});
    await close(shut.id);
    expect(await openOrganisationsOnly()).toEqual({
      organisationId: { notIn: [shut.id], mode: "insensitive" },
    });
  });

  it("with nothing closed no form of the call leaves a row out", async () => {
    expect(await openOrganisationsOnly("createdBy")).toEqual({});
    expect(
      await openOrganisationsOnly("createdBy", { nullable: true }),
    ).toEqual({});
  });

  it("a closed company is left out by a column of another name", async () => {
    await companyNote(shut.id);
    await companyNote(shut.id.toUpperCase());
    const kept = await companyNote(open.id);
    await close(shut.id);
    expect(await found(await openOrganisationsOnly("createdBy"))).toEqual([
      kept,
    ]);
  });

  it("a row without a company is still swept", async () => {
    await companyNote(shut.id);
    const nobody = await companyNote(null);
    const kept = await companyNote(open.id);
    await close(shut.id);
    expect(
      await found(await openOrganisationsOnly("createdBy", { nullable: true })),
    ).toEqual([nobody, kept].sort());
    // Without the word the database drops it in silence, which is why there is one.
    expect(await found(await openOrganisationsOnly("createdBy"))).toEqual([
      kept,
    ]);
  });

  it("nested, it reaches the company of the thing a row lies in", async () => {
    const section = async (noteId: string) =>
      (
        await db.noteSection.create({
          data: {
            organisationId: holder.id,
            noteId,
            title: "A section",
            body: "A body",
            ownerUserId: "anna",
          },
        })
      ).id;
    await section(await companyNote(shut.id));
    const kept = [
      await section(await companyNote(open.id)),
      await section(await companyNote(null)),
    ];
    await close(shut.id);
    const rows = await db.noteSection.findMany({
      where: {
        AND: [
          { organisationId: holder.id },
          {
            note: await openOrganisationsOnly("createdBy", { nullable: true }),
          },
        ],
      },
      select: { id: true },
    });
    expect(rows.map((row) => row.id).sort()).toEqual(kept.sort());
  });

  it("the OR of nullable beside another OR in the same query keeps both", async () => {
    await companyNote(shut.id);
    const nobody = await companyNote(null);
    const kept = await companyNote(open.id);
    await companyNote(open.id, "not asked for");
    await close(shut.id);
    expect(
      await found(
        await openOrganisationsOnly("createdBy", { nullable: true }),
        { OR: [{ title: "wanted" }, { title: "also wanted" }] },
      ),
    ).toEqual([nobody, kept].sort());
  });
});

describe.skipIf(!url)("the access jobs in a process of their own", () => {
  const client = new Client({ connectionString: url });
  const FIXTURE = "tests/fixtures/tsx-entry/worker-entry.ts";

  beforeAll(async () => {
    await client.connect();
  });
  afterAll(async () => {
    await client.end();
  });

  it("brain-follow runs through the worker entry, the job frame and all, and ends complete", async () => {
    // An empty table: what is tried is the way, not the follower.
    await client.query(`DELETE FROM brain_marks`);
    await client.query(`DELETE FROM job_runs WHERE name = 'brain-follow'`);
    const { status, output } = loadEntry(
      `${path.join("node_modules", ".bin", "tsx")} --tsconfig scripts/tsconfig.json ${FIXTURE} brain-follow`,
      { TSX_ENTRY_LOAD_CHECK: "0", DATABASE_URL: url! },
    );
    expect(output).toContain("job=brain-follow status=complete");
    expect(output).not.toContain("job=access-purge");
    expect(status, output).toBe(0);
    // Through `runJob`: the heartbeat knows the run.
    const { rows } = await client.query(
      `SELECT "lastStatus" FROM job_runs WHERE name = 'brain-follow'`,
    );
    expect(rows).toEqual([{ lastStatus: "complete" }]);
  }, 120_000);
});

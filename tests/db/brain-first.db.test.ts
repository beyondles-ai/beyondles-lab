import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client, Pool } from "pg";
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

import type { BrainFollower } from "@/lib/access/brain-marks";

import type { StartFollower } from "../access-migration/open-writes";
import type { MoveConfig } from "../support/brain-after-move";
import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * What a person changes now goes to The Brain before everything that waits
 * already, for example the marks of a move (Dev #453, contract 24y.6 and 24z.22 s).
 * The Brain is a fake `fetch`; the client, the hooks, the rule and the database
 * are real.
 */
const lab = vi.hoisted(() => ({
  followers: {} as Record<string, unknown>,
  hooks: {} as { waitMs?: number },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/hooks", async () => {
  const { brainHooks } = await import("@/lib/access/brain-marks");
  return {
    brainFollowers: lab.followers,
    memoryHooks: brainHooks(lab.followers as never, lab.hooks),
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { writeThing } = await import("@/lib/access/write");
const { closeWrites, forgetMaintenance, writesClosed } =
  await import("@/lib/access/maintenance");
const { markForBrain, markThing } = await import("@/lib/access/brain-marks");
const { followMarks, forgetErased } = await import("@/lib/access/brain-follow");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { accessKitConfig } = await import("../access-migration/config");
const { MIGRATION_MAP } = await import("../access-migration/migration-map");
const { runWithOpening, startFollower } =
  await import("../access-migration/open-writes");

const followers = lab.followers as Record<string, BrainFollower>;

interface Sent {
  path: string;
  organisationId: string;
  sourceRef: string;
}

describe.skipIf(!url)("what a person changes goes first", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const anna = randomUUID();
  let org: SeededOrg;
  let sent: Sent[];
  /** What happens before The Brain answers a request. */
  let before: (request: Sent) => Promise<void>;

  const ref = (id: string, organisationId = org.id) => ({
    type: "note",
    id,
    organisationId,
  });
  /** Each address once, in the order The Brain heard of it. */
  const order = () => [...new Set(sent.map(({ sourceRef }) => sourceRef))];
  /** Marks from an hour ago, of things that are gone: each is one forget. */
  const older = (many: number, organisationId = org.id) =>
    client.query(
      `INSERT INTO brain_marks (organisation_id, object_type, object_id, source_refs, next_try_at)
       SELECT $1::text, 'note', 'old-' || n, ARRAY['note:old-' || n], now() - interval '1 hour'
         FROM generate_series(1, $2::int) AS n`,
      [organisationId, many],
    );
  const waiting = async (organisationId = org.id) =>
    (
      await client.query<{ id: string }>(
        `SELECT object_id AS id FROM brain_marks WHERE organisation_id = $1 ORDER BY 1`,
        [organisationId],
      )
    ).rows.map(({ id }) => id);
  const shared = () =>
    seedThing(client, org, {
      ownerUserId: anna,
      entries: [[`org:${org.id}`, "see"]],
    });
  /** Takes the company off the lists, all in one transaction, as the dialog does it for one. */
  const narrow = async (...ids: string[]) => {
    const { caller } = await actorOf(org.id, { userId: anna });
    const rows = await db.note.findMany({ where: { id: { in: ids } } });
    await withAccessTx(async (tx) => {
      for (const id of ids)
        await writeThing(tx, {
          ref: ref(id),
          caller,
          op: "patch",
          patch: {
            expectedVersion: rows.find((row) => row.id === id)!.accessVersion,
            remove: [`org:${org.id}`],
          },
          checked: new Map() as never,
        });
    });
  };
  /** Holds every request until `release`. */
  const slow = () => {
    let release = () => undefined as void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => {
      before = async () => {
        resolve();
        await open;
      };
    });
    return { reached, release: () => release() };
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
  });
  beforeEach(async () => {
    await client.query(`DELETE FROM brain_marks`);
    resetBrainClientForTests();
    forgetMaintenance();
    sent = [];
    before = async () => undefined;
    delete lab.hooks.waitMs;
    for (const type of Object.keys(followers)) delete followers[type];
    Object.assign(followers, {
      note: {
        addressesOf: async (_sql, { id }) => [`note:${id}`],
        entriesOf: async (_sql, { ref: { id } }) => [
          { sourceRef: `note:${id}`, kind: "fact", content: "Text" },
        ],
      },
      note_section: {
        addressesOf: async (_sql, { id }) => [`note_section:${id}`],
      },
    } satisfies Record<string, BrainFollower>);
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const address = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        if (address === "https://platform.test/api/on-behalf/token")
          return Response.json({
            success: true,
            data: {
              token: `obo ${body.organisationId}`,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          });
        const request = {
          path: address.replace("https://brain-api.test/api/memory/", ""),
          organisationId: String(
            new Headers(init?.headers).get("authorization"),
          ).replace("Bearer obo ", ""),
          sourceRef: body.sourceRef,
        };
        sent.push(request);
        await before(request);
        return Response.json({
          success: true,
          data:
            request.path === "forget"
              ? { deleted: 1 }
              : {
                  id: "1",
                  brainId: "b",
                  brainKind: "personal",
                  status: "created",
                  reviewState: "confirmed",
                },
        });
      }),
    );
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await client.query(
      `DELETE FROM access_migration WHERE organisation_id = $1`,
      [org.id],
    );
    forgetMaintenance();
  });
  afterAll(async () => {
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  describe("a click", () => {
    it("200 older marks and a slow Brain: the thing just narrowed is the first request", async () => {
      const id = await shared();
      await older(200);
      lab.hooks.waitMs = 1000;
      const brain = slow();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const click = narrow(id);
      await brain.reached;
      expect(sent).toEqual([
        { path: "forget", organisationId: org.id, sourceRef: `note:${id}` },
      ]);
      // The time of the click is over: the run ends with the mark in its hand.
      await vi.advanceTimersByTimeAsync(1000);
      await click;
      vi.useRealTimers();
      brain.release();
      await vi.waitFor(async () => expect(await waiting()).not.toContain(id));
      expect(sent.map(({ path }) => path)).toEqual(["forget", "remember"]);
      expect(order()).toEqual([`note:${id}`]);
      expect(await waiting()).toHaveLength(200);
    });

    it("a thing the move had marked already goes first as well", async () => {
      const id = await shared();
      await older(3);
      await markThing(sql, followers, ref(id));
      await narrow(id);
      expect(order()[0]).toBe(`note:${id}`);
      expect(await waiting()).toEqual([]);
    });

    it("two things narrowed in one transaction: both come before the old ones, which follow", async () => {
      const [one, two] = [await shared(), await shared()];
      await older(3);
      await narrow(one, two);
      expect(order().slice(0, 2)).toEqual([`note:${one}`, `note:${two}`]);
      expect(order().slice(2).sort()).toEqual([
        "note:old-1",
        "note:old-2",
        "note:old-3",
      ]);
      expect(await waiting()).toEqual([]);
    });
  });

  describe("a run that is told what goes first", () => {
    it("without such a word the old order holds: tries, then time", async () => {
      await older(2);
      await client.query(
        `UPDATE brain_marks SET next_try_at = now() - interval '2 hours' WHERE object_id = 'old-2'`,
      );
      await markForBrain(sql, ref("new"), []);
      await client.query(
        `UPDATE brain_marks SET attempts = 1, next_try_at = now() - interval '1 day' WHERE object_id = 'old-1'`,
      );
      await followMarks({ organisationId: org.id });
      expect(order()).toEqual(["note:old-2", "note:new", "note:old-1"]);
    });

    it("a thing somebody changes all the time goes ahead once, and then the others come", async () => {
      const id = await shared();
      await older(1);
      await markThing(sql, followers, ref(id));
      before = async ({ sourceRef }) => {
        if (sourceRef === `note:${id}`) await markForBrain(sql, ref(id), []);
      };
      await followMarks({ organisationId: org.id, first: [ref(id)], limit: 2 });
      expect(order()).toEqual([`note:${id}`, "note:old-1"]);
      expect(await waiting()).toEqual([id]);
    });

    it.each([
      [
        "another run holds it",
        "lease_token = gen_random_uuid(), leased_until = now() + interval '1 minute'",
      ],
      ["its next try is later", "next_try_at = now() + interval '1 minute'"],
    ])("attack: %s: it is not sent early", async (_why, state) => {
      await older(1);
      await markForBrain(sql, ref("mine"), []);
      await client.query(
        `UPDATE brain_marks SET ${state} WHERE object_id = 'mine'`,
      );
      await followMarks({ organisationId: org.id, first: [ref("mine")] });
      expect(order()).toEqual(["note:old-1"]);
      expect(await waiting()).toEqual(["mine"]);
    });

    it("attack: a thing of another organisation is not touched", async () => {
      const other = randomUUID();
      await older(1, other);
      await followMarks({
        organisationId: org.id,
        first: [ref("old-1", other)],
      });
      expect(sent).toEqual([]);
      expect(await waiting(other)).toEqual(["old-1"]);
    });

    it("attack: closed writes and the row of an erased organisation hold it all the same", async () => {
      await client.query(
        `INSERT INTO brain_marks (organisation_id, object_type, object_id) VALUES ($1, 'erased_organisation', '-')`,
        [org.id],
      );
      await followMarks({
        organisationId: org.id,
        first: [{ ...ref("-"), type: "erased_organisation" }],
      });
      expect(await waiting()).toEqual(["-"]);

      await markForBrain(sql, ref("mine"), []);
      await closeWrites(org.id, { wait: async () => undefined });
      await followMarks({ organisationId: org.id, first: [ref("mine")] });
      expect(await waiting()).toEqual(["-", "mine"]);
      expect(sent).toEqual([]);
    });
  });

  it("the erasure of a person: what is gone comes first, then what it names, then the rest", async () => {
    const [old, named] = [await shared(), await shared()];
    for (const id of [old, named]) await markThing(sql, followers, ref(id));
    await markForBrain(sql, ref("gone"), []);
    await client.query(
      `UPDATE brain_marks SET next_try_at = now() - interval '1 hour' WHERE object_id = $1`,
      [old],
    );
    expect(await forgetErased(org.id, [ref(named)])).toBe(0);
    expect(order()).toEqual(["note:gone", `note:${named}`, `note:${old}`]);
  });

  describe("the opening after a move", () => {
    const pool = new Pool({ connectionString: url, max: 2 });
    let config: MoveConfig;
    let said: string[];
    const open = (start?: StartFollower) =>
      runWithOpening(
        ["open-writes", "--org", org.id],
        config,
        (line) => said.push(line),
        undefined,
        start,
      );
    /** The final run of this organisation passed, and its writes are still closed. */
    const moved = () =>
      client.query(
        `INSERT INTO access_migration (organisation_id, export_checksum, completed_at, report)
         VALUES ($1, 'x', now(), '{"finalRun": {"startedAt": "2026-12-28T00:00:00Z"}}'::jsonb)`,
        [org.id],
      );

    beforeEach(async () => {
      said = [];
      // The marks are put there by the tests: setting them is tests/db/brain-after-move.db.test.ts.
      delete followers.note.entriesOf;
      config = {
        ...accessKitConfig(
          { ACCESS_KIT_FOLDER: path.join(tmpdir(), "never-written-to") },
          pool,
        ),
        map: Object.fromEntries(
          Object.entries(MIGRATION_MAP).map(([type, declared]) => [
            type,
            { ...declared, brainToday: undefined },
          ]),
        ),
      };
      await moved();
      await older(3);
    });
    afterAll(() => pool.end());

    it("starts exactly one run, for this organisation, once the writes are open", async () => {
      const closed: boolean[] = [];
      const start = vi.fn(async (id: string) => {
        closed.push(await writesClosed(id));
      });
      expect(await writesClosed(org.id)).toBe(true);
      expect(await open(start), said.join("\n")).toBe(0);
      expect(start.mock.calls).toEqual([[org.id]]);
      expect(closed).toEqual([false]);
    });

    it("the real run forgets what waits here, and nothing of another organisation", async () => {
      const other = randomUUID();
      await older(1, other);
      expect(await open(startFollower), said.join("\n")).toBe(0);
      expect(order().sort()).toEqual([
        "note:old-1",
        "note:old-2",
        "note:old-3",
      ]);
      expect(new Set(sent.map((one) => one.organisationId))).toEqual(
        new Set([org.id]),
      );
      expect(await waiting()).toEqual([]);
      expect(await waiting(other)).toEqual(["old-1"]);
      expect(said.at(-1)).toBe("The Brain: no mark is waiting.");
    });

    it("a slow Brain: it ends with the mark in its hand and says what still waits", async () => {
      const time = new AbortController();
      const brain = slow();
      const opening = open((id) => startFollower(id, time.signal));
      await brain.reached;
      time.abort();
      brain.release();
      expect(await opening, said.join("\n")).toBe(0);
      expect(sent).toHaveLength(1);
      expect(said.at(-1)).toContain("still waiting: 2, refused: 0");
      expect(said.at(-1)).toContain("npm run job -- brain-follow");
      expect(await writesClosed(org.id)).toBe(false);
    });

    it("a run that fails closes nothing, ends with 0 and names no id", async () => {
      await client.query(
        `UPDATE brain_marks SET parked_reason = 'KEPT' WHERE object_id = 'old-1'`,
      );
      const code = await open(async () => {
        throw new TypeError(`secret ${org.id}`);
      });
      expect(code).toBe(0);
      expect(await writesClosed(org.id)).toBe(false);
      expect(said.join("\n")).toContain("the first run failed (TypeError)");
      expect(said.join("\n")).not.toContain("secret");
      expect(said.at(-1)).toContain("still waiting: 2, refused: 1");
      expect(said.at(-1)).toContain("npm run job -- brain-follow");
    });

    it("The Brain is not set up: the writes are open and every mark stands", async () => {
      vi.stubEnv("BRAIN_API_URL", "");
      expect(await open(startFollower), said.join("\n")).toBe(0);
      expect(sent).toEqual([]);
      expect(await writesClosed(org.id)).toBe(false);
      expect(said.at(-1)).toContain("still waiting: 3");
    });

    it("an opening that is refused starts nothing", async () => {
      const start = vi.fn(async () => undefined);
      // This type writes, and the map does not say where the old code wrote.
      followers.note.entriesOf = async () => [];
      expect(await open(start)).toBe(1);
      expect(await writesClosed(org.id)).toBe(true);
      delete followers.note.entriesOf;
      await client.query(
        `UPDATE access_migration SET completed_at = NULL WHERE organisation_id = $1`,
        [org.id],
      );
      expect(await open(start)).toBe(1);
      expect(start).not.toHaveBeenCalled();
      expect(await waiting()).toHaveLength(3);
    });

    it("without a function the opening does what it did", async () => {
      expect(await open(), said.join("\n")).toBe(0);
      expect(said.at(-1)).toContain("Writes are open.");
      expect(sent).toEqual([]);
      expect(await waiting()).toHaveLength(3);
    });

    it("the command of the operator hands the real one in", () => {
      const source = readFileSync(
        path.join(__dirname, "../access-migration/run.ts"),
        "utf8",
      );
      expect(source).toMatch(/runWithOpening\([^;]*\bstartFollower,?\s*\);/);
    });
  });
});

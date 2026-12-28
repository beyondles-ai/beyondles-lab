import { randomUUID } from "node:crypto";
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

import type { MoveConfig } from "../support/brain-after-move";
import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Nothing counts as forgotten that may still lie in The Brain (Dev #453, contract
 * 24z.22 s, 24z.24 c and 24z.36 a): a setting that got lost, a deletion nobody
 * answered, and the word `neverWrote` where it is not true. The followers are
 * those of this file, the network is a small store behind a fake `fetch`; the
 * runner, the client, both deletions and the database are real.
 */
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

const { db } = await import("@/lib/db");
const { brainFollowJob, followMarks } =
  await import("@/lib/access/brain-follow");
const { markThing } = await import("@/lib/access/brain-marks");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { deleteOrganisation } =
  await import("@/server/services/platform-delete");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const { accessKitConfig } = await import("../access-migration/config");
const { MIGRATION_MAP } = await import("../access-migration/migration-map");
const { runWithOpening } = await import("../access-migration/open-writes");
const { markAfterMove } = await import("../support/brain-after-move");

const followers = lab.followers as Record<string, BrainFollower>;
const WORD = "No version of this Lab wrote one.";

interface Sent {
  path: string;
  body: {
    sourceRef?: string;
    sourceRefPrefix?: string;
    reason?: string;
    content?: string;
  };
}

describe.skipIf(!url)("nothing counts as forgotten that may lie there", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;

  /** What lies in The Brain: address to text. */
  let store: Map<string, string>;
  let sent: Sent[];
  /** Says what happens to a request to The Brain. Nothing said: it works. */
  let onRequest: (
    request: Sent,
    apply: () => Response,
  ) => Response | Promise<Response>;
  let onToken: () => Response;

  const error = (status: number, code: string) =>
    Response.json(
      { success: false, error: { code, message: "no" } },
      { status },
    );
  const apply = ({ path: door, body }: Sent): Response => {
    if (door === "forget") {
      let deleted = 0;
      for (const address of [...store.keys()])
        if (
          body.sourceRefPrefix === undefined
            ? address === body.sourceRef
            : address.startsWith(body.sourceRefPrefix)
        ) {
          store.delete(address);
          deleted += 1;
        }
      return Response.json({ success: true, data: { deleted } });
    }
    store.set(String(body.sourceRef), String(body.content));
    return Response.json({
      success: true,
      data: {
        id: "1",
        brainId: "b",
        brainKind: "personal",
        status: "created",
        reviewState: "confirmed",
      },
    });
  };

  const follow = (said: Partial<BrainFollower>, ofParts = said) =>
    Object.assign(followers, {
      note: { addressesOf: async (_sql, { id }) => [`note:${id}`], ...said },
      note_section: {
        addressesOf: async (_sql, { id }) => [`note_section:${id}`],
        ...ofParts,
      },
    } satisfies Record<string, BrainFollower>);
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  const mark = (id: string) =>
    markThing(sql, followers, { type: "note", id, organisationId: org.id });
  const markOf = async (id: string) =>
    (
      await client.query(
        `SELECT generation::int, attempts, lease_token, leased_until FROM brain_marks WHERE organisation_id = $1 AND object_id = $2`,
        [org.id, id],
      )
    ).rows[0] as Record<string, unknown> | undefined;
  const SETTINGS = [
    ["is missing", "", "BRAIN_API_URL missing"],
    // The address of the platform: every request would end at the wrong door.
    [
      "names the wrong host",
      "https://platform.test",
      "BRAIN_API_URL is not usable here",
    ],
  ] as const;
  const setting = (value = "https://brain-api.test") =>
    vi.stubEnv("BRAIN_API_URL", value);

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    await client.query(`DELETE FROM brain_marks`);
    org = await seedOrg(client);
    resetBrainClientForTests();
    forgetMaintenance();
    store = new Map();
    sent = [];
    onRequest = (_request, work) => work();
    onToken = () =>
      Response.json({
        success: true,
        data: {
          token: "obo",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      });
    for (const type of Object.keys(followers)) delete followers[type];
    follow({});
    setting();
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const address = String(input);
        if (address === "https://platform.test/api/on-behalf/token")
          return onToken();
        const request = {
          path: address.replace("https://brain-api.test/api/memory/", ""),
          body: JSON.parse(String(init?.body)),
        } as Sent;
        sent.push(request);
        return onRequest(request, () => apply(request));
      }),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  describe("a mark while the setting is lost", () => {
    describe.each(SETTINGS)("the address %s", (_what, value) => {
      it.each([
        ["says nothing about it", undefined],
        ["says an empty word", ""],
        ["says only spaces", "  "],
      ])(
        "a type that writes no more and %s: the mark stands until The Brain forgot",
        async (_says, neverWrote) => {
          follow(neverWrote === undefined ? {} : { neverWrote });
          const id = await seedThing(client, org, { ownerUserId: anna });
          store.set(`note:${id}`, "Of an earlier version");
          await mark(id);
          setting(value);
          expect(await brainFollowJob(new Date())).toEqual({
            counts: { done: 0, waiting: 1, parked: 0, failed: 1 },
            complete: false,
            reason: "marks_failed",
          });
          expect(await markOf(id)).toMatchObject({
            attempts: 1,
            lease_token: null,
          });
          expect(fetch).not.toHaveBeenCalled();

          setting();
          expect(await brainFollowJob(inHours(2))).toEqual({
            counts: { done: 1, waiting: 0, parked: 0, failed: 0 },
          });
          expect(
            sent.map(({ path: door, body }) => `${door} ${body.sourceRef}`),
          ).toEqual([`forget note:${id}`]);
          expect(store.size).toBe(0);
          expect(await markOf(id)).toBeUndefined();
        },
      );

      it("a type that never wrote and says so: settled, and the night stays green", async () => {
        follow({ neverWrote: WORD });
        const id = await seedThing(client, org, { ownerUserId: anna });
        await mark(id);
        setting(value);
        expect(await brainFollowJob(new Date())).toEqual({
          counts: { done: 1, waiting: 0, parked: 0, failed: 0 },
        });
        expect(await markOf(id)).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
      });

      it("a type that writes now is heard before its word", async () => {
        follow({ neverWrote: WORD, entriesOf: async () => [] });
        const id = await seedThing(client, org, { ownerUserId: anna });
        await mark(id);
        setting(value);
        expect(await brainFollowJob(new Date())).toMatchObject({
          complete: false,
          counts: { waiting: 1 },
        });
        expect(await markOf(id)).toBeDefined();
      });
    });
  });

  describe("a person is erased while the setting is lost", () => {
    const erase = () => deletePerson(org.id, anna, ben, randomUUID());
    const rows = (id: string) => db.note.count({ where: { id } });

    it.each(SETTINGS)(
      "the address %s: a Lab that may have written says no, names the setting, and touches no row",
      async (_what, value, named) => {
        const id = await seedThing(client, org, { ownerUserId: anna });
        store.set(`note:${id}`, "Of an earlier version");
        setting(value);
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.failures).toEqual([expect.stringContaining(named)]);
        expect(answer.items.map(({ outcome }) => outcome)).toEqual(["failed"]);
        expect(await rows(id)).toBe(1);
        expect(fetch).not.toHaveBeenCalled();

        setting();
        expect((await erase()).ok).toBe(true);
        expect(await rows(id)).toBe(0);
        expect(store.size).toBe(0);
      },
    );

    it("one part that may have been written is enough, although the note never was", async () => {
      follow({ neverWrote: WORD }, {});
      const id = await seedThing(client, org, { ownerUserId: anna });
      await seedThing(client, org, { noteId: id });
      setting("");
      expect((await erase()).ok).toBe(false);
      expect(await rows(id)).toBe(1);
    });

    it("the setting gets lost after the rows went: not done, also when asked again, until The Brain forgot", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      // The first forget is the one before the transaction.
      onRequest = (_request, work) => {
        setting("");
        return work();
      };
      for (let time = 0; time < 2; time += 1) {
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.items).toContainEqual(
          expect.objectContaining({
            target: "memory of what was erased",
            outcome: "failed",
          }),
        );
        expect(await rows(id)).toBe(0);
        expect(await markOf(id)).toBeDefined();
      }
      onRequest = (_request, work) => work();
      setting();
      expect((await erase()).ok).toBe(true);
      expect(await markOf(id)).toBeUndefined();
    });

    it("with the word on every type: skipped as before, and done", async () => {
      follow({ neverWrote: WORD });
      const id = await seedThing(client, org, { ownerUserId: anna });
      setting("");
      const answer = await erase();
      expect(answer.ok).toBe(true);
      expect(answer.items.filter((item) => item.store === "brain")).toEqual([
        expect.objectContaining({
          outcome: "skipped",
          detail: expect.stringContaining("BRAIN_API_URL"),
        }),
      ]);
      expect(await rows(id)).toBe(0);
    });
  });

  describe("a company is erased while the setting is lost", () => {
    const erase = () => deleteOrganisation(org.id, randomUUID());
    const brainOf = ({ items }: Awaited<ReturnType<typeof erase>>) =>
      items
        .filter((item) => item.store === "brain")
        .map(({ target, outcome }) => `${target} ${outcome}`);
    const trace = async () =>
      (
        await client.query<{ object_type: string }>(
          `SELECT object_type FROM brain_marks WHERE organisation_id = $1`,
          [org.id],
        )
      ).rows.map((row) => row.object_type);

    it.each(SETTINGS)(
      "the address %s: a Lab that may have written says no, also when the company is long gone here",
      async (_what, value, named) => {
        const id = await seedThing(client, org, { ownerUserId: anna });
        store.set(`note:${id}`, "Of an earlier version");
        await mark(id);
        setting(value);
        for (let time = 0; time < 2; time += 1) {
          const answer = await erase();
          expect(answer.ok).toBe(false);
          expect(brainOf(answer)).toEqual([
            "memory note:* failed",
            "memory note_section:* failed",
          ]);
          for (const failure of answer.failures)
            expect(failure).toContain(named);
          expect(
            await db.organisation.count({ where: { id: org.id } }),
          ).toBe(0);
        }
        expect(fetch).not.toHaveBeenCalled();
        setting();
        expect((await erase()).ok).toBe(true);
        expect(store.size).toBe(0);
      },
    );

    it("a run held a mark: the trace of the erasure stays until The Brain has answered", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      await mark(id);
      await client.query(
        `UPDATE brain_marks SET lease_token = gen_random_uuid(), leased_until = now() + interval '1 minute' WHERE organisation_id = $1`,
        [org.id],
      );
      setting("");
      expect((await erase()).ok).toBe(false);
      expect(await trace()).toEqual(["erased_organisation"]);
      await client.query(
        `UPDATE brain_marks SET leased_until = now() - interval '1 second' WHERE organisation_id = $1`,
        [org.id],
      );
      // Nothing can arrive any more, but nobody has forgotten either.
      expect((await erase()).ok).toBe(false);
      expect(await trace()).toEqual(["erased_organisation"]);
      setting();
      expect((await erase()).ok).toBe(true);
      expect(await trace()).toEqual([]);
    });

    it("with the word on every type: skipped as before, for ever", async () => {
      follow({ neverWrote: WORD });
      setting("");
      for (let time = 0; time < 2; time += 1) {
        const answer = await erase();
        expect(answer.ok).toBe(true);
        expect(brainOf(answer)).toEqual([
          "memory note:* skipped",
          "memory note_section:* skipped",
        ]);
      }
    });

    it("each type speaks for itself alone, and one nobody follows may lie there", async () => {
      follow({ neverWrote: WORD }, {});
      setting("");
      expect(brainOf(await erase())).toEqual([
        "memory note:* skipped",
        "memory note_section:* failed",
      ]);
      follow({ neverWrote: WORD });
      delete followers.note_section;
      expect(brainOf(await erase())).toEqual([
        "memory note:* skipped",
        "memory note_section:* failed",
      ]);
    });

    it("a type somebody left out of the prefixes is asked about all the same", async () => {
      follow({ neverWrote: WORD });
      followers.report = { addressesOf: async (_sql, { id }) => [`report:${id}`] };
      store.set("report:1", "Sum");
      setting("");
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(brainOf(answer)).toEqual([
        "memory note:* skipped",
        "memory note_section:* skipped",
        "memory report:* failed",
      ]);
      setting();
      expect((await erase()).ok).toBe(true);
      expect(store.size).toBe(0);
    });
  });

  describe("a deletion nobody answered", () => {
    const LOST: [string, () => Response][] = [
      [
        "a time-out",
        () => {
          throw new DOMException("too slow", "TimeoutError");
        },
      ],
      [
        "a broken line",
        () => {
          throw new TypeError("fetch failed");
        },
      ],
      ...[502, 504, 520, 524].map((status): [string, () => Response] => [
        `a ${status} of the edge`,
        () => new Response("<html></html>", { status }),
      ]),
    ];
    /** What the note says right now. Nothing = its entry is deleted, a text = it is narrowed. */
    let says: string[];
    let id: string;
    let late: () => void;
    const lose = (answer: () => Response) => {
      onRequest = (_request, work) => {
        late = () => void work();
        return answer();
      };
    };
    const run = (now?: Date) => followMarks({ organisationId: org.id, now });
    const doors = () => sent.map((request) => request.path);

    beforeEach(async () => {
      says = [];
      late = () => undefined;
      follow({
        entriesOf: async (_sql, { ref }) =>
          says.map((content) => ({
            sourceRef: `note:${ref.id}`,
            kind: "fact",
            content,
          })),
      });
      id = await seedThing(client, org, { ownerUserId: anna });
      store.set(`note:${id}`, "Old");
    });

    describe.each<[string, string[]]>([
      ["of an entry", []],
      ["before a narrower circle is written", ["Old"]],
    ])("%s", (_which, first) => {
      it.each(LOST)(
        "%s: nothing is sent before the lease ended, then forget, then write",
        async (_how, answer) => {
          says = first;
          lose(answer);
          await mark(id);
          expect(await run()).toMatchObject({ failed: 1, waiting: 1 });
          expect(doors()).toEqual(["forget"]);
          expect((await markOf(id))?.lease_token).not.toBeNull();

          // The thing changes meanwhile, and The Brain answers again.
          says = ["New"];
          await mark(id);
          onRequest = (_request, work) => work();
          expect(await run()).toMatchObject({ done: 0, waiting: 1 });
          expect(doors()).toEqual(["forget"]);
          // It arrives late, and finds nothing newer to delete.
          late();

          expect(await run(inHours(0.1))).toMatchObject({
            done: 1,
            waiting: 0,
          });
          expect(doors()).toEqual(["forget", "forget", "remember"]);
          expect([...store]).toEqual([[`note:${id}`, "New"]]);
          expect(await markOf(id)).toBeUndefined();
        },
      );
    });

    it("attack: the thing changes while the lost deletion is on its way: this run does not go on either", async () => {
      onRequest = async () => {
        says = ["New"];
        await mark(id);
        throw new DOMException("too slow", "TimeoutError");
      };
      await mark(id);
      expect(await run()).toMatchObject({ failed: 1, waiting: 1 });
      expect(doors()).toEqual(["forget"]);
      expect(await markOf(id)).toMatchObject({ generation: 2, attempts: 0 });
      expect((await markOf(id))?.lease_token).not.toBeNull();
    });

    it("an organisation erased meanwhile hears that it is not done", async () => {
      lose(LOST[0][1]);
      await mark(id);
      await run();
      onRequest = (_request, work) => work();
      expect((await deleteOrganisation(org.id, randomUUID())).ok).toBe(false);
    });

    it.each([500, 503])(
      "a %i is an answer: the mark is free at once",
      async (status) => {
        lose(() => error(status, "DOWN"));
        await mark(id);
        expect(await run()).toMatchObject({ failed: 1, waiting: 1 });
        expect(await markOf(id)).toMatchObject({
          lease_token: null,
          leased_until: null,
        });
      },
    );

    it.each([
      [403, "ORGANISATION_INACTIVE"],
      [503, "DOWN"],
    ])(
      "no token (%i): nothing left the Lab, so the mark is free at once",
      async (status, code) => {
        onToken = () => error(status, code);
        await mark(id);
        expect(await run()).toMatchObject({ failed: 1 });
        expect(sent).toEqual([]);
        expect(await markOf(id)).toMatchObject({
          lease_token: null,
          leased_until: null,
        });
      },
    );
  });

  describe("the move holds a Lab to its word", () => {
    const pool = new Pool({ connectionString: url, max: 2 });
    let config: MoveConfig;
    /** Where the old code wrote a note. */
    const wrote = (brainToday: unknown) => {
      config = {
        ...config,
        map: {
          ...MIGRATION_MAP,
          note: { ...MIGRATION_MAP.note, brainToday: brainToday as never },
        },
      };
    };
    /** Every way into the move, with a kit that only says whether it was reached. */
    const start = async () => {
      const said: string[] = [];
      let reached = 0;
      const codes = [];
      for (const mode of [["--dry-run"], [], ["--final"]])
        codes.push(
          await runWithOpening(
            ["migrate", ...mode, "--org", org.id],
            config,
            (line) => said.push(line),
            async () => {
              reached += 1;
              return 0;
            },
          ),
        );
      return { codes, reached, said: said.join("\n") };
    };
    const refused = async (type: string) => {
      const { codes, reached, said } = await start();
      expect(codes).toEqual([1, 1, 1]);
      expect(reached).toBe(0);
      expect(said).toContain("neverWrote");
      expect(said).toContain(`: ${type}.`);
      const opening = await markAfterMove(config, org.id);
      expect(opening.ok).toBe(false);
      expect(opening.says).toContain("neverWrote");
      expect(opening.says).toContain("The writes stay closed.");
    };

    beforeEach(() => {
      follow({ neverWrote: WORD });
      config = accessKitConfig(
        { ACCESS_KIT_FOLDER: path.join(tmpdir(), "never-written-to") },
        pool,
      );
    });
    afterAll(() => pool.end());

    it("the map agrees for every thing: the move starts", async () => {
      expect(await start()).toMatchObject({ codes: [0, 0, 0], reached: 3 });
    });

    it.each<[string, unknown]>([
      ["wrote every one for the company", () => ({ kind: "company" })],
      [
        "wrote some of them",
        ({ visibility }: { visibility: string }) => ({
          kind: visibility === "ORGANISATION" ? "company" : "none",
        }),
      ],
      ["is not said", undefined],
      ["gives no answer", () => undefined],
      [
        "cannot be asked without a thing",
        (...things: { id: string }[]) => ({ kind: things[0].id }),
      ],
    ])(
      "where the old code %s: refused, before the dry run and before the opening",
      async (_what, brainToday) => {
        wrote(brainToday);
        await refused("note");
      },
    );

    it("without the word the same map is taken", async () => {
      follow({}, { neverWrote: WORD });
      wrote(() => ({ kind: "company" }));
      expect(await start()).toMatchObject({ codes: [0, 0, 0], reached: 3 });
    });

    it("beside entriesOf, or empty: refused", async () => {
      follow({ neverWrote: WORD, entriesOf: async () => [] }, {});
      await refused("note");
      follow({ neverWrote: " " }, {});
      await refused("note");
    });

    it("something that is no type of the registry: refused as soon as madeToday names it", async () => {
      followers.report = {
        addressesOf: async () => ["report:1"],
        neverWrote: WORD,
      };
      expect(await start()).toMatchObject({ codes: [0, 0, 0], reached: 3 });
      config = {
        ...config,
        madeToday: { report: async () => [{ id: "1", brain: { kind: "none" } }] },
      };
      await refused("report");
    });
  });
});

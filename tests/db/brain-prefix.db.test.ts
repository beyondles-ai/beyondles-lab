import { randomUUID } from "node:crypto";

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

import type { BrainEntry, BrainFollower } from "@/lib/access/brain-marks";
import type { MemoryObject } from "@/lib/brain-client";

import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Addresses nobody can list any more, what is still waiting for The Brain, and
 * how long a click waits for it (Dev #453, contract 1.9 no. 4). The Brain is a
 * small store behind a fake `fetch`; the client, the hooks, the rule and the
 * database are real.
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
const { __setAuditWriterForTests } = await import("@/lib/audit");
const marks = await import("@/lib/access/brain-marks");
const { markForBrain, markThing, withAddresses, brainMarkStates } = marks;
const { followMarks } = await import("@/lib/access/brain-follow");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { deleteNote } = await import("@/server/services/notes");

type Followers = Record<string, BrainFollower>;
const followers = lab.followers as Followers;

interface Request {
  path: "forget" | "remember";
  organisationId: string;
  body: Record<string, unknown> & {
    sourceRef?: string;
    sourceRefPrefix?: string;
  };
}

describe.skipIf(!url)("prefixes, states and the shorter wait", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const anna = randomUUID();
  let org: SeededOrg;
  let restoreAudit: () => void;
  let requests: Request[];
  /** The addresses that lie in The Brain. */
  let store: Set<string>;
  /** The answer to a request; `null` = it works. */
  let onRequest: (
    request: Request,
  ) => Response | Promise<Response> | null | Promise<null>;

  const answer = (data: unknown) => Response.json({ success: true, data });
  const ref = (id: string, type = "note", organisationId = org.id) => ({
    type,
    id,
    organisationId,
  });
  const mine = () => seedThing(client, org, { ownerUserId: anna });
  const run = () => followMarks({ organisationId: org.id });
  const markRow = async (id: string, type = "note") =>
    (
      await client.query(
        `SELECT parked_reason, narrow_state FROM brain_marks
          WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3`,
        [org.id, type, id],
      )
    ).rows[0] as
      { parked_reason: string | null; narrow_state: string | null } | undefined;
  const lines = () =>
    vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
  const prefixesSent = () =>
    requests.flatMap(({ body }) => body.sourceRefPrefix ?? []);

  /** What was asked of `prefixesOf`: the thing and the place of now. */
  let asked: { id: string; target: MemoryObject | null }[];
  const prefixes =
    (of: (id: string, target: MemoryObject | null) => string[]) =>
    async (
      _sql: unknown,
      {
        ref: one,
        target,
      }: { ref: { id: string }; target: MemoryObject | null },
    ) => {
      asked.push({ id: one.id, target });
      return of(one.id, target);
    };
  /** Something that is no type of the registry, so its id can be `1`. */
  const report = (of: (id: string) => string[]): BrainFollower => ({
    addressesOf: async (_sql, { id }) => [`report:${id}`],
    prefixesOf: prefixes(of),
  });
  const writes = () => {
    followers.note.entriesOf = async (
      _tx,
      { ref: one },
    ): Promise<BrainEntry[]> => [
      { sourceRef: `note:${one.id}`, kind: "fact", content: "Text" },
    ];
  };
  /** Holds every request to The Brain until `release`. */
  const silent = () => {
    let release = () => undefined as void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => {
      onRequest = async () => {
        resolve();
        await open;
        return null;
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
    requests = [];
    asked = [];
    store = new Set();
    onRequest = () => null;
    delete lab.hooks.waitMs;
    for (const type of Object.keys(followers)) delete followers[type];
    Object.assign(followers, {
      note: { addressesOf: async (_sql, { id }) => [`note:${id}`] },
      note_section: {
        addressesOf: async (_sql, { id }) => [`note_section:${id}`],
      },
    } satisfies Followers);
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    restoreAudit = __setAuditWriterForTests(async () => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const address = String(input);
        if (address.endsWith("/api/on-behalf/token")) {
          const { organisationId } = JSON.parse(String(init?.body)) as {
            organisationId: string;
          };
          return Response.json({
            success: true,
            data: {
              token: `obo ${organisationId}`,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          });
        }
        const request = {
          path: address.replace("https://brain-api.test/api/memory/", ""),
          organisationId: String(
            new Headers(init?.headers).get("authorization"),
          ).replace("Bearer obo ", ""),
          body: JSON.parse(String(init?.body)),
        } as Request;
        requests.push(request);
        const own = await onRequest(request);
        if (own !== null) return own;
        if (request.path === "remember") {
          store.add(request.body.sourceRef!);
          return answer({
            id: "1",
            brainId: "b",
            brainKind: "personal",
            status: "created",
            reviewState: "confirmed",
          });
        }
        const { sourceRef, sourceRefPrefix } = request.body;
        let deleted = 0;
        for (const one of [...store])
          if (
            sourceRefPrefix === undefined
              ? one === sourceRef
              : one.startsWith(sourceRefPrefix)
          ) {
            store.delete(one);
            deleted += 1;
          }
        return answer({ deleted });
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreAudit();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  describe("a prefix", () => {
    it("takes what no list names, with the reason of a deletion", async () => {
      const id = await mine();
      followers.note.prefixesOf = prefixes((one) => [`note:${one}#`]);
      store = new Set([
        `note:${id}#gone-1`,
        `note:${id}#gone-2`,
        "note:other#1",
      ]);
      await markThing(sql, followers, ref(id));
      await run();
      expect([...store]).toEqual(["note:other#1"]);
      expect(
        requests.filter(({ body }) => body.sourceRefPrefix !== undefined),
      ).toEqual([
        expect.objectContaining({
          organisationId: org.id,
          body: expect.objectContaining({
            sourceRefPrefix: `note:${id}#`,
            reason: "source_forbids",
          }),
        }),
      ]);
      expect(await markRow(id)).toBeUndefined();
    });

    it("goes before what is written again", async () => {
      const id = await mine();
      writes();
      followers.note.prefixesOf = prefixes((one) => [`note:${one}#`]);
      await markThing(sql, followers, ref(id));
      await run();
      const order = requests.map(({ path, body }) =>
        body.sourceRefPrefix === undefined ? path : "prefix",
      );
      expect(order[0]).toBe("prefix");
      expect(order.at(-1)).toBe("remember");
    });

    it("that The Brain keeps something of holds the write, and the mark stays", async () => {
      const id = await mine();
      writes();
      followers.note.prefixesOf = prefixes((one) => [`note:${one}#`]);
      onRequest = ({ body }) =>
        body.sourceRefPrefix === undefined
          ? null
          : answer({ deleted: 1, kept: 1 });
      await markThing(sql, followers, ref(id));
      await run();
      expect(requests.some(({ path }) => path === "remember")).toBe(false);
      expect((await markRow(id))?.parked_reason).toBe("KEPT");
    });

    it("note:1 never touches note:10", async () => {
      followers.report = report((id) => [`report:${id}:`]);
      store = new Set(["report:1:a", "report:10:a", "report:11:a"]);
      await markForBrain(sql, ref("1", "report"), []);
      await run();
      expect([...store]).toEqual(["report:10:a", "report:11:a"]);
    });

    it.each(["report:1:", "report/1#", "1#part:", "a:1/b:"])(
      "%s holds the id 1 as a whole part and is sent",
      async (prefix) => {
        followers.report = report(() => [prefix]);
        await markForBrain(sql, ref("1", "report"), []);
        await run();
        expect(prefixesSent()).toEqual([prefix]);
      },
    );

    it.each([
      ["without the own id", "report:"],
      ["of another id that contains it", "report:11:"],
      ["of the neighbour 10", "report:10:"],
      ["without a separator at its end", "report:1"],
      ["with the id in a word", "report-1:"],
      ["shorter than three characters", "1:"],
      ["that is empty", ""],
    ])("a prefix %s (%s) is refused", async (_what, prefix) => {
      followers.report = report(() => ["report:1:", prefix]);
      await markForBrain(sql, ref("1", "report"), ["report:1#listed"]);
      await run();
      expect(requests).toEqual([]);
      expect((await markRow("1", "report"))?.parked_reason).toBe("BAD_PREFIX");
      expect(lines().join()).toContain(
        `ref=${prefix || "report:1"} code=BAD_PREFIX`,
      );
    });

    it("BAD_PREFIX stops no other thing", async () => {
      followers.report = report((id) =>
        id === "good" ? [`report:${id}:`] : ["report:"],
      );
      for (const id of ["a", "b", "c", "d", "good"])
        await markForBrain(sql, ref(id, "report"), []);
      // The good one is taken last: three failures would leave the organisation out.
      await client.query(
        `UPDATE brain_marks SET next_try_at = now() - interval '1 hour' WHERE object_id <> 'good'`,
      );
      const outcome = await run();
      expect(outcome).toMatchObject({ done: 1, parked: 4 });
      expect(
        requests.map(({ body }) => body.sourceRef ?? body.sourceRefPrefix),
      ).toEqual(["report:good:", "report:good"]);
    });

    it("is asked with the place of now, again after the thing changed under the lease", async () => {
      const id = await mine();
      followers.note.prefixesOf = prefixes((one, target) =>
        target === null ? [`note:${one}#all:`] : [`note:${one}#mine:`],
      );
      let changed = false;
      onRequest = async () => {
        if (!changed) {
          changed = true;
          await client.query(
            `UPDATE notes SET "deletedAt" = now(), "deletedBy" = $2 WHERE id = $1`,
            [id, anna],
          );
          await markForBrain(sql, ref(id), [`note:${id}`]);
        }
        return null;
      };
      await markThing(sql, followers, ref(id));
      await run();
      expect(asked.map(({ target }) => target)).toEqual([
        { visibility: "private", ownerUserId: anna },
        null,
      ]);
      expect(prefixesSent()).toEqual([`note:${id}#mine:`, `note:${id}#all:`]);
      expect(await markRow(id)).toBeUndefined();
    });

    it("is not sent where a Lab answers that the place is still right", async () => {
      const id = await mine();
      followers.note.prefixesOf = prefixes((one, target) =>
        target === null ? [`note:${one}#`] : [],
      );
      await markThing(sql, followers, ref(id));
      await run();
      expect(prefixesSent()).toEqual([]);
      expect(await markRow(id)).toBeUndefined();
    });

    it("that cannot be asked for keeps the mark, and the listed addresses go all the same", async () => {
      const id = await mine();
      followers.note.prefixesOf = async () => {
        throw new Error("boom");
      };
      await markForBrain(sql, ref(id), [`note:${id}#old`]);
      await run();
      expect(requests.map(({ body }) => body.sourceRef).sort()).toEqual([
        `note:${id}`,
        `note:${id}#old`,
      ]);
      expect(await markRow(id)).toBeDefined();
    });

    it("comes with every line of withAddresses, asked for a place of nowhere", async () => {
      const id = await mine();
      followers.note.prefixesOf = prefixes((one) => [`note:${one}#`, "note:"]);
      expect(await withAddresses(sql, followers, ref(id))).toEqual([
        {
          ref: ref(id),
          addresses: [`note:${id}`],
          // A caller that forgets them must never get one that reaches further.
          prefixes: [`note:${id}#`],
          badPrefix: "note:",
        },
      ]);
      expect(asked).toEqual([{ id, target: null }]);
    });

    it("is not asked for by a mark, which keeps none", async () => {
      const id = await mine();
      followers.note.prefixesOf = async () => {
        throw new Error("only at work time");
      };
      await expect(markThing(sql, followers, ref(id))).resolves.toEqual([
        ref(id),
      ]);
    });
  });

  describe("brainMarkStates", () => {
    const states = async (ids: string[], organisationId = org.id) =>
      Object.fromEntries(
        await brainMarkStates(sql, organisationId, "note", ids),
      );

    it("says which of three things wait or are parked, and leaves out the third", async () => {
      const [waiting, parked, none] = [
        await mine(),
        await mine(),
        await mine(),
      ];
      await markForBrain(sql, ref(waiting), []);
      await markForBrain(sql, ref(parked), []);
      await client.query(
        `UPDATE brain_marks SET parked_reason = 'KEPT' WHERE object_id = $1`,
        [parked],
      );
      expect(
        await states([waiting, parked, none], org.id.toUpperCase()),
      ).toEqual({
        [waiting]: { state: "waiting", code: null, narrow: null },
        [parked]: { state: "parked", code: "KEPT", narrow: null },
      });
      expect(await states([])).toEqual({});
    });

    it("attack: another organisation, another type and an unknown id are all just absent", async () => {
      const id = await mine();
      const other = await seedOrg(client);
      try {
        await markForBrain(sql, ref(id), []);
        await markForBrain(sql, ref(id, "note_section"), []);
        expect(await states([id], other.id)).toEqual({});
        expect(await states([randomUUID()])).toEqual({});
        await client.query(
          `DELETE FROM brain_marks WHERE object_type = 'note' AND object_id = $1`,
          [id],
        );
        expect(await states([id])).toEqual({});
      } finally {
        await dropOrg(client, other);
      }
    });

    it("never shows the row an erased organisation leaves", async () => {
      await client.query(
        `INSERT INTO brain_marks (organisation_id, object_type, object_id, leased_until)
         VALUES ($1, 'erased_organisation', '-', now() + interval '1 hour')`,
        [org.id],
      );
      expect(
        await brainMarkStates(sql, org.id, "erased_organisation" as never, [
          "-",
        ]),
      ).toEqual(new Map());
    });

    it.each([
      ["taken away", "taken_away", 400, "VALIDATION"],
      [
        "narrowed, readers pending",
        "readers_pending",
        200,
        "READER_NOT_CONFIRMED",
      ],
    ])(
      "says %s after such an answer to a narrowing",
      async (_what, narrow, status, code) => {
        const id = await mine();
        writes();
        onRequest = ({ path }) =>
          path !== "remember"
            ? null
            : status === 200
              ? answer({
                  id: "1",
                  brainId: "b",
                  brainKind: "personal",
                  status: "updated",
                  reviewState: "confirmed",
                  warnings: [`${code}:user:${randomUUID()}`],
                })
              : Response.json(
                  { success: false, error: { code, message: "no" } },
                  { status },
                );
        await markThing(sql, followers, ref(id));
        await run();
        expect((await states([id]))[id]).toMatchObject({ narrow });
      },
    );
  });

  describe("how long a click waits", () => {
    const trash = async (id: string) =>
      deleteNote(await actorOf(org.id, { userId: anna }), id);
    /** Resolves when the click came back; the clock is the test's. */
    const watch = (click: Promise<unknown>) => {
      const seen = { done: false };
      const end = click.then(() => (seen.done = true));
      return { seen, end };
    };

    it("with waitMs 1000 a silent Brain holds the click for about one second", async () => {
      const id = await mine();
      lab.hooks.waitMs = 1000;
      const brain = silent();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const click = watch(trash(id));
      await brain.reached;
      await vi.advanceTimersByTimeAsync(999);
      expect(click.seen.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await click.end;
      expect(await markRow(id)).toBeDefined();
      vi.useRealTimers();
      brain.release();
      await vi.waitFor(async () => expect(await markRow(id)).toBeUndefined());
      // Who clicked is still named.
      expect(requests[0].body).toMatchObject({
        reason: "owner_deleted",
        decidedByUserId: anna,
      });
    });

    it.each([60_000, Number.NaN])(
      "never longer than the ten seconds, also with waitMs %s",
      async (waitMs) => {
        const id = await mine();
        await markForBrain(sql, ref(id), []);
        const brain = silent();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const click = watch(marks.followSoon(org.id, { waitMs }));
        await brain.reached;
        await vi.advanceTimersByTimeAsync(marks.CLICK_WAITS_MS - 1);
        expect(click.seen.done).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await click.end;
        vi.useRealTimers();
        brain.release();
        await vi.waitFor(async () => expect(await markRow(id)).toBeUndefined());
      },
    );

    it.each([0, -5])(
      "waitMs %s sends nothing: the night takes it",
      async (waitMs) => {
        const id = await mine();
        lab.hooks.waitMs = waitMs;
        await trash(id);
        await marks.followSoon(org.id, { waitMs });
        expect(requests).toEqual([]);
        expect(await markRow(id)).toBeDefined();
      },
    );
  });
});

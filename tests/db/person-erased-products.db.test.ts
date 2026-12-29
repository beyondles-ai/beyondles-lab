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

import { LAB_KEY } from "@/lib/lab";

import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedEntry, seedOrg, type SeededOrg } from "./seed";

/**
 * A private thing a Capability works with, when its person is erased (Dev #453,
 * contract 18.1, 24z.39): Beyondles HorAIzon is asked who else can use that
 * Capability. Only its plain "nobody" lets the thing go with the person at once,
 * and only its plain "others can" hands it over. When it does not know the
 * Capability the thing waits 30 days for the nightly job. No answer decides
 * nothing: the deletion is not done, and the next one asks again.
 *
 * On real rows, with the real rule and the client this Lab really uses
 * (src/server/access/products.ts). Only the network is played.
 */
vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { withAccessTx } = await import("@/lib/access/executor");
const { accessRegistry } = await import("@/lib/access/registry");
const { NO_OTHER_PRODUCTS, levelOf, loadThing } =
  await import("@/lib/platform-client/core/access-list");
const { resetAccessProductsForTests } =
  await import("@/server/access/products");
const sources = await import("@/server/access/sources");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");

const PLATFORM = "https://platform.test";
const HORAIZON = "https://horaizon.test";
const TOKEN = `${PLATFORM}/api/on-behalf/token`;
const REGISTRY = `${PLATFORM}/api/registry/products`;
const SUMMARY = `${HORAIZON}/api/platform/access/things/summary`;
const TITLE = "A title nobody may read";

type Answers = (init: RequestInit) => Response | Promise<Response>;

describe.skipIf(!url)("a private thing that a Capability works with", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let leaver: string;
  let successor: string;
  let capability: string;
  let calls: { url: string; body: unknown }[];
  let registry: Answers;
  let token: Answers;
  let summary: Answers;

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    org = await seedOrg(client);
    leaver = randomUUID();
    successor = randomUUID();
    capability = `cap:${randomUUID()}`;
    calls = [];
    registry = () =>
      good({ products: [{ key: "horaizon", baseUrl: HORAIZON }] });
    token = () =>
      good({
        token: "obo",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    summary = () => good({ items: [item(capability, false)] });
    vi.stubEnv("PLATFORM_API_URL", PLATFORM);
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    vi.stubEnv("BRAIN_API_URL", "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const address = String(input);
        const body: unknown =
          typeof init.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ url: address, body });
        if (address === REGISTRY) return registry(init);
        if (address === TOKEN) return token(init);
        if (address === SUMMARY) return summary(init);
        throw new Error(`the test knows no server ${address}`);
      }),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetAccessProductsForTests();
    resetBrainClientForTests();
    forgetMaintenance();
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  const good = (data: object) => Response.json({ success: true, data });
  const item = (usedBy: string, othersCanUse?: boolean) => ({
    usedBy,
    label: null,
    ownerName: null,
    people: 1,
    ...(othersCanUse === undefined ? {} : { othersCanUse }),
  });
  const questions = () => calls.filter((call) => call.url === SUMMARY);
  const erase = () => deletePerson(org.id, leaver, successor, randomUUID());
  /** A note only he ever saw, with `usedBy` on its list. */
  const usedNote = async (usedBy = capability) => {
    const id = await seedThing(client, org, {
      ownerUserId: leaver,
      title: TITLE,
    });
    await seedEntry(client, org, "note", id, usedBy, "see");
    return id;
  };
  /** `undefined` = the row is gone. */
  const ownerOf = async (id: string): Promise<string | null | undefined> =>
    (
      await client.query<{ owner: string | null }>(
        `SELECT "ownerUserId" AS owner FROM notes WHERE id = $1`,
        [id],
      )
    ).rows[0]?.owner;
  const nightOf = async (id: string): Promise<Date | null | undefined> =>
    (
      await client.query<{ night: Date | null }>(
        `SELECT "purgeAfter" AS night FROM notes WHERE id = $1`,
        [id],
      )
    ).rows[0]?.night;

  it("is erased with its person when nobody else can use the Capability", async () => {
    const note = await usedNote();
    expect((await erase()).failures).toEqual([]);
    expect(questions()).toHaveLength(1);
    expect(await ownerOf(note)).toBeUndefined();
  });

  it("is erased too when the Capability works with it through a consent", async () => {
    const note = await seedThing(client, org, { ownerUserId: leaver });
    await client.query(
      `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_by, given_by, given_at)
       VALUES (gen_random_uuid(), $1, 'note', $2, $3, 'entry', ARRAY['user:' || $4], $4, $4, now())`,
      [org.id, note, capability, leaver],
    );
    expect((await erase()).failures).toEqual([]);
    expect(questions()).toHaveLength(1);
    expect(await ownerOf(note)).toBeUndefined();
  });

  it("is handed over when a team can use the Capability", async () => {
    const note = await usedNote();
    summary = () => good({ items: [item(capability, true)] });
    expect((await erase()).failures).toEqual([]);
    expect(questions()).toHaveLength(1);
    expect(await ownerOf(note)).toBe(successor);
  });

  it("is handed over when one of two Capabilities can be used by others", async () => {
    const shared = `cap:${randomUUID()}`;
    const [note, plain] = [await usedNote(), await usedNote()];
    await seedEntry(client, org, "note", note, shared, "see");
    summary = () =>
      good({ items: [item(capability, false), item(shared, true)] });
    expect((await erase()).failures).toEqual([]);
    expect(await ownerOf(note)).toBe(successor);
    expect(await ownerOf(plain)).toBeUndefined();
  });

  /** The answer that would let it go, so that only what is wrong around it keeps the thing. */
  const yes = () => ({
    success: true,
    data: { items: [item(capability, false)] },
  });
  const never: Answers = () => {
    throw new TypeError("fetch failed");
  };
  it.each<[string, () => void]>([
    ["no answer", () => (summary = never)],
    [
      "a timeout",
      () => {
        // The limit of the client, only shorter. Nothing but this signal ends the question.
        const limit = AbortSignal.timeout.bind(AbortSignal);
        vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit(50));
        summary = ({ signal }) =>
          new Promise<Response>((_resolve, reject) => {
            const end = () => reject(signal?.reason as Error);
            if (signal?.aborted) end();
            else signal?.addEventListener("abort", end);
          });
      },
    ],
    [
      "a wrong status, whatever the body says",
      () => (summary = () => Response.json(yes(), { status: 500 })),
    ],
    [
      "an answer that is no success",
      () => (summary = () => Response.json({ ...yes(), success: false })),
    ],
    [
      "a refusal, as for an organisation it does not hold",
      () =>
        (summary = () =>
          Response.json(
            { success: false, error: { code: "NOT_FOUND", message: "no" } },
            { status: 404 },
          )),
    ],
    [
      "an answer without the word",
      () => (summary = () => good({ items: [item(capability)] })),
    ],
    [
      "an answer with a row nobody can read",
      () =>
        (summary = () =>
          good({ items: [item(capability, false), { usedBy: capability }] })),
    ],
    [
      "a refused token",
      () =>
        (token = () =>
          Response.json(
            {
              success: false,
              error: { code: "CALLER_NOT_RELEASED", message: "no" },
            },
            { status: 403 },
          )),
    ],
    ["a silent registry", () => (registry = never)],
    [
      "a registry without its address",
      () =>
        (registry = () =>
          good({ products: [{ key: "horaizon", baseUrl: null }] })),
    ],
  ])(
    "after %s nothing is decided: not done, neither erased nor handed over, no date",
    async (_why, goesWrong) => {
      const note = await usedNote();
      const plain = await seedThing(client, org, { ownerUserId: leaver });
      goesWrong();
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain(
        "another product did not say who else can use what works with his things (horaizon)",
      );
      expect(answer.failures.join()).toContain("nothing was erased");
      expect(calls[0]?.url).toBe(REGISTRY);
      for (const id of [note, plain]) {
        expect(await ownerOf(id)).toBe(leaver);
        expect(await nightOf(id)).toBeNull();
      }
    },
  );

  it.each<[string, () => void]>([
    [
      "speaks about a Capability of another organisation",
      () =>
        (summary = () => good({ items: [item(`cap:${randomUUID()}`, false)] })),
    ],
    ["leaves it out", () => (summary = () => good({ items: [] }))],
  ])(
    "waits for the nightly job when the answer %s, and is not handed over",
    async (_how, says) => {
      const note = await usedNote();
      says();
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain(
        "1 private thing of the person waits for the nightly job until",
      );
      expect(questions()).toHaveLength(1);
      expect(await ownerOf(note)).toBe(leaver);
      expect(await nightOf(note)).toBeInstanceOf(Date);
    },
  );

  it("without the platform door nobody is asked, and it waits for the nightly job", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    const note = await usedNote();
    expect((await erase()).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(await ownerOf(note)).toBe(leaver);
    expect(await nightOf(note)).toBeInstanceOf(Date);
  });

  it.each<[string, () => void]>([
    [
      "the product knows the Capability and cannot say",
      () =>
        (summary = () =>
          good({ items: [{ ...item(capability, true), othersCanUse: null }] })),
    ],
    [
      "this Lab says that there is no other product, and a row names one",
      () =>
        vi.spyOn(sources, "otherProducts").mockReturnValue(NO_OTHER_PRODUCTS),
    ],
    [
      "there is no platform door",
      () => vi.spyOn(sources, "otherProducts").mockReturnValue(null),
    ],
  ])(
    "%s: a deletion that is repeated after the 30 days does not erase it either",
    async (_what, happens) => {
      const note = await usedNote();
      const real = sources.otherProducts();
      happens();
      expect((await erase()).ok).toBe(false);
      expect(await nightOf(note)).toBeInstanceOf(Date);
      await client.query(
        `UPDATE notes SET "purgeAfter" = now() - interval '1 minute' WHERE id = $1`,
        [note],
      );
      for (let run = 0; run < 2; run += 1) {
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.failures.join()).toContain("somebody has to look");
        expect(await ownerOf(note)).toBe(leaver);
      }
      // Now somebody answers: asked and not proven, and the 30 days are over.
      vi.spyOn(sources, "otherProducts").mockReturnValue(real);
      summary = () => good({ items: [] });
      expect((await erase()).failures).toEqual([]);
      expect(await ownerOf(note)).toBeUndefined();
    },
  );

  it("a thing of a product that is not named here cannot be asked about, and nothing is decided", async () => {
    const note = await usedNote("thing:leadlab/lead/1");
    const said = (await erase()).failures.join();
    expect(said).toContain(
      "another product did not say who else can use what works with his things (leadlab)",
    );
    // Waiting does not help here: somebody has to add it.
    expect(said).toContain("USING_PRODUCTS");
    expect(said).not.toContain("a few minutes");
    expect((await erase()).items.map((one) => one.waitsFor)).toEqual([
      ["leadlab"],
    ]);
    expect(calls).toEqual([]);
    expect(await ownerOf(note)).toBe(leaver);
    expect(await nightOf(note)).toBeNull();
  });

  it("nobody is asked about a person whose things nothing works with", async () => {
    const note = await seedThing(client, org, { ownerUserId: leaver });
    expect((await erase()).failures).toEqual([]);
    expect(calls).toEqual([]);
    expect(await ownerOf(note)).toBeUndefined();
  });

  describe("at night, locked by an offboarding 31 days ago", () => {
    const DAY = 86_400_000;
    const lockedNote = async (known?: string) => {
      const id = known ?? (await usedNote());
      const lockedAt = new Date(Date.now() - 31 * DAY);
      await client.query(
        `UPDATE notes SET "lockedAt" = $2, "purgeAfter" = $3 WHERE id = $1`,
        [id, lockedAt, new Date(lockedAt.getTime() + 30 * DAY)],
      );
      return id;
    };
    const night = async () => (await accessPurgeJob(new Date())).counts;
    const loud = () =>
      vi.mocked(console.error).mock.calls.map((call) => String(call[0]));

    it("a team uses the Capability: the same night hands it to the admins of the Lab, open, and no later call is needed", async () => {
      const note = await lockedNote();
      summary = () => good({ items: [item(capability, true)] });
      expect(await night()).toEqual({
        purged: 0,
        skipped: 0,
        waiting: 0,
        handedOn: 1,
      });
      const { rows } = await client.query(
        `SELECT "ownerUserId" AS owner, "managedBy" AS place, "lockedAt" AS locked, "deletedAt" AS deleted, "purgeAfter" AS due
           FROM notes WHERE id = $1`,
        [note],
      );
      const place = `group:product-admins:${LAB_KEY}:${org.id}`;
      expect(rows).toEqual([
        { owner: null, place, locked: null, deleted: null, due: null },
      ]);
      expect(
        vi.mocked(console.warn).mock.calls.map((call) => String(call[0])),
      ).toContainEqual(expect.stringContaining("ACCESS_PURGE_HANDED_ON"));
      // Done is no alarm.
      expect(loud()).not.toContainEqual(expect.stringContaining("ACCESS_"));
      // An admin of the Lab finds it and may do everything with it. A member still sees nothing.
      const levelFor = async (admin: boolean) => {
        const { caller } = await actorOf(org.id, {
          userId: randomUUID(),
          admin,
        });
        const found = await withAccessTx((sql) =>
          loadThing(sql, accessRegistry, {
            type: "note",
            id: note,
            organisationId: org.id,
          }),
        );
        return found && levelOf(found.thing, org.id, caller, found.parent);
      };
      expect(await levelFor(true)).toBe("owner");
      expect(await levelFor(false)).toBeNull();

      // The next night and a deletion of the person find nothing of him.
      expect(await night()).toEqual({ purged: 0, skipped: 0, waiting: 0 });
      expect((await erase()).ok).toBe(true);
      const after = await client.query(
        `SELECT "managedBy" AS place FROM notes WHERE id = $1`,
        [note],
      );
      expect(after.rows).toEqual([{ place }]);
    });

    it("nobody can be asked: it waits and the log names the product; the word that no other product can use it does not outweigh its row", async () => {
      vi.stubEnv("PLATFORM_API_URL", "");
      const note = await lockedNote();
      const waits = { purged: 0, skipped: 0, waiting: 0, later: 1 };
      expect(await night()).toEqual(waits);
      expect(await ownerOf(note)).toBe(leaver);
      expect(
        JSON.stringify([
          vi.mocked(console.warn).mock.calls,
          vi.mocked(console.error).mock.calls,
        ]),
      ).toContain('"waitsFor":["horaizon"]');

      // The row names a Capability, so the word in the code is wrong. It waits, and an error says so.
      vi.spyOn(sources, "otherProducts").mockReturnValue(NO_OTHER_PRODUCTS);
      expect(await night()).toEqual(waits);
      expect(await ownerOf(note)).toBe(leaver);
      expect(loud()).toContainEqual(
        expect.stringContaining("ACCESS_OFFBOARDING_USERS_UNKNOWN"),
      );
      // Where no row contradicts it the word is right, and nothing waits.
      const plain = await lockedNote(
        await seedThing(client, org, { ownerUserId: leaver }),
      );
      expect(await night()).toEqual({ ...waits, purged: 1 });
      expect(await ownerOf(plain)).toBeUndefined();
      expect(await ownerOf(note)).toBe(leaver);
      expect(calls).toEqual([]);
    });

    it("the product knows the Capability and cannot say: it waits, and after three days the run is incomplete", async () => {
      const note = await lockedNote();
      summary = () =>
        good({ items: [{ ...item(capability, true), othersCanUse: null }] });
      const waits = { purged: 0, skipped: 0, waiting: 0, later: 1 };
      expect(await accessPurgeJob(new Date())).toEqual({ counts: waits });
      await client.query(
        // Both, as a lock writes them: three days older.
        `UPDATE notes SET "lockedAt" = "lockedAt" - interval '3 days', "purgeAfter" = "purgeAfter" - interval '3 days' WHERE id = $1`,
        [note],
      );
      expect(await accessPurgeJob(new Date())).toEqual({
        counts: { ...waits, overdue: 1 },
        complete: false,
        reason: "overdue",
      });
      expect(await ownerOf(note)).toBe(leaver);
    });

    it("the product does not answer: it waits, and goes in the first night somebody says that nobody else uses it", async () => {
      const note = await lockedNote();
      const answers = summary;
      summary = never;
      expect(await night()).toEqual({
        purged: 0,
        skipped: 0,
        waiting: 0,
        later: 1,
      });
      expect(await ownerOf(note)).toBe(leaver);
      summary = answers;
      expect(await night()).toEqual({ purged: 1, skipped: 0, waiting: 0 });
      expect(await ownerOf(note)).toBeUndefined();
    });

    it("the product does not know the Capability: asked and not proven, so it is erased", async () => {
      const note = await lockedNote();
      summary = () => good({ items: [] });
      expect(await night()).toEqual({ purged: 1, skipped: 0, waiting: 0 });
      expect(await ownerOf(note)).toBeUndefined();
    });
  });

  it("the question goes out before the transaction, never inside one", async () => {
    /** Other connections to this database that hold a transaction open and wait. */
    const open = async () =>
      (
        await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND state LIKE 'idle in transaction%'`,
        )
      ).rows[0]?.n;
    // The look sees one when there is one.
    const inside = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS one`;
      return open();
    });
    expect(inside).toBe(1);

    const seen: unknown[] = [];
    const looking =
      (answer: Answers): Answers =>
      async (init) => {
        seen.push(await open(), await ownerOf(note));
        return answer(init);
      };
    const note = await usedNote();
    [registry, token, summary] = [registry, token, summary].map(looking) as [
      Answers,
      Answers,
      Answers,
    ];
    expect((await erase()).failures).toEqual([]);
    expect(seen).toEqual([0, leaver, 0, leaver, 0, leaver]);
    expect(await ownerOf(note)).toBeUndefined();
  });

  it("the question names no title and nobody but the one who goes", async () => {
    const note = await usedNote();
    await erase();
    const [question] = questions();
    // Exactly these members.
    expect(question?.body).toEqual({
      userId: leaver,
      usedBy: [capability],
      soleUserId: leaver,
    });
    expect(calls.find((call) => call.url === TOKEN)?.body).toEqual({
      audience: "horaizon",
      organisationId: org.id,
    });
    const sent = JSON.stringify(calls);
    for (const secret of [TITLE, note, successor])
      expect(sent).not.toContain(secret);
  });
});

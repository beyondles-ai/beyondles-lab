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

import type { BrainFollower } from "@/lib/access/brain-marks";

import { seedThing, type ThingSeed } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Which word reaches The Brain from the follower and from the deletion of a
 * person, and that an entry cannot widen who reads (Dev #453). On real rows with
 * the real rule of what is erased and what goes to the successor; The Brain and
 * the token door are a fake `fetch`.
 */
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const types = Object.fromEntries(
    Object.entries(real.accessRegistry.types).map(([name, type]) => [name, { ...type }]),
  );
  return { ...real, accessRegistry: { ...real.accessRegistry, types } };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { brainFollowers } = await import("@/lib/access/hooks");
const { followMarks } = await import("@/lib/access/brain-follow");
const { markForBrain } = await import("@/lib/access/brain-marks");
const { withAccessTx } = await import("@/lib/access/executor");
const { accessRegistry } = await import("@/lib/access/registry");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { deletePerson } = await import("@/server/services/platform-delete-member");

const followers = brainFollowers as Record<string, BrainFollower>;
const asDeclared = { ...followers };
const types = accessRegistry.types as unknown as Record<string, Record<string, unknown>>;
const typeAsDeclared = { ...types.note };

describe.skipIf(!url)("why The Brain is told to forget", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let leaver: string;
  let successor: string;
  let sent: { path: string; body: Record<string, unknown> }[];

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    resetBrainClientForTests();
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    sent = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const address = String(input);
        if (address.endsWith("/api/on-behalf/token"))
          return Response.json({
            success: true,
            data: { token: "obo", expiresAt: new Date(Date.now() + 300_000).toISOString() },
          });
        const path = new URL(address).pathname;
        sent.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return Response.json({
          success: true,
          data: path.endsWith("remember")
            ? { id: "1", brainId: randomUUID(), brainKind: "personal", status: "created", reviewState: "confirmed" }
            : { deleted: 1 },
        });
      }),
    );
    org = await seedOrg(client);
    leaver = randomUUID();
    successor = randomUUID();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.assign(followers, asDeclared);
    for (const key of Object.keys(types.note)) delete types.note[key];
    Object.assign(types.note, typeAsDeclared);
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [org.id]);
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  const mine = (seed: ThingSeed = {}) => seedThing(client, org, { ownerUserId: leaver, ...seed });
  const erase = () => deletePerson(org.id, leaver, successor, randomUUID());
  const forgets = () => sent.filter(({ path }) => path === "/api/memory/forget").map(({ body }) => body);
  const reasonsOf = (ref: string) => [...new Set(forgets().filter((body) => body.sourceRef === ref).map((body) => body.reason))];
  const ownerOf = async (id: string) =>
    (await client.query(`SELECT "ownerUserId" FROM notes WHERE id = $1`, [id])).rows[0]?.ownerUserId;

  describe("the follower", () => {
    const mark = (id: string) =>
      withAccessTx((sql) => markForBrain(sql, { type: "note", id, organisationId: org.id }, [`note:${id}`]));

    it("names why it forgets", async () => {
      const id = await mine();
      await mark(id);
      await followMarks({ organisationId: org.id });
      expect(reasonsOf(`note:${id}`)).toEqual(["source_forbids"]);
    });

    it("an entry that names readers does not widen the circle", async () => {
      const id = await mine();
      followers.note = {
        ...followers.note,
        entriesOf: async () =>
          [
            {
              kind: "fact",
              title: "T",
              content: "C",
              sourceRef: `note:${id}`,
              readers: [`org:${org.id}`],
              readersMode: "add",
              decidedByUserId: leaver,
            },
          ] as never,
      };
      await mark(id);
      await followMarks({ organisationId: org.id });
      const written = sent.filter(({ path }) => path === "/api/memory/remember").map(({ body }) => body);
      expect(written).toHaveLength(1);
      expect(written[0]).not.toHaveProperty("readers");
      expect(written[0]).toMatchObject({ readersMode: "replace", decidedByUserId: leaver });
    });
  });

  describe("the deletion of a person", () => {
    /**
     * The proof for the team of The Brain: the references named before the
     * transaction are those of everything nobody else ever saw, and some of
     * those are handed over. So none of them is called `leaver_private` there;
     * only what the transaction erased gets that word, after the commit.
     */
    it("names a private thing that is handed over among its references, and never calls it leaver_private", async () => {
      const [kept, plain] = [await mine(), await mine()];
      const shared = await mine({ entries: [[`user:${randomUUID()}`, "see"]] });
      // Something is planned with it, so it must not be erased (contract 24z.3).
      types.note.offboardingFacts = async (_tx: unknown, ids: readonly string[]) =>
        new Map(ids.map((id) => [id, { personal: false, holdsOutsiderData: false, hasScheduled: id === kept }]));
      const answer = await erase();
      expect(answer.failures).toEqual([]);
      expect(await ownerOf(kept)).toBe(successor);
      expect(await ownerOf(plain)).toBeUndefined();
      expect(await ownerOf(shared)).toBe(successor);
      expect(reasonsOf(`note:${kept}`)).toEqual(["source_forbids"]);
      expect(reasonsOf(`note:${plain}`)).toEqual(["source_forbids", "leaver_private"]);
      for (const id of [kept, shared]) expect(reasonsOf(`note:${id}`)).not.toContain("leaver_private");
    });
  });
});

import { createHash, randomUUID } from "node:crypto";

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

vi.mock("server-only", () => ({}));

import {
  JWKS_URL,
  PLATFORM,
  TEST_ISSUER,
  keyDocument,
  signToken,
} from "../support/on-behalf";
import { testDatabaseUrl } from "./database-url";
import { seedThing } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * A Beyondles key is never a worker key of a Lab, at no header (contract 18.1,
 * ruling 24z.22 o). The key of an admin who left goes on for the organisation
 * and has no person any more, like a worker key. It must not gain the
 * scheduled jobs by that: here one that erases for good, on real rows.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { machineActor } = await import("@/lib/actor");
const { requireApiKey } = await import("@/lib/api-auth");
const { hashApiKey } = await import("@/lib/api-keys");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { API_KEY_PREFIX, LAB_KEY } = await import("@/lib/lab");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { assertOperatorJob } = await import("@/lib/platform/operator");
const { __resetRateLimitForTests } = await import("@/lib/rate-limit");
const { __resetKeyExchangeForTests } =
  await import("@/lib/tool-door/key-exchange");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const { __resetReleaseGateForTests } =
  await import("@/lib/tool-door/release-gate");
const { GET: listNotes } = await import("@/app/api/v1/notes/route");
const { POST: expireNotes } =
  await import("@/app/api/v1/worker/expire-notes/route");

const BEYONDLES_KEY = `bk_72093b0f_${createHash("sha256").update("goes on").digest("base64url")}`;
const KEY_ID = "5d0c0000-0000-4000-8000-000000000001";
const JOB_SCOPE = "notes:delete";

describe.skipIf(!url)("a Beyondles key that goes on without a person", () => {
  const client = new Client({ connectionString: url });
  const secret = randomUUID();
  let org: SeededOrg;
  let other: SeededOrg;
  let restoreAudit: () => void;

  /** What the platform signs for such a key: the key, the organisation and its scopes, nobody else. */
  const orgKeyToken = () =>
    signToken({
      typ: "beyondles-obo-orgkey+jwt",
      aud: LAB_KEY,
      cp: LAB_KEY,
      org: org.id,
      key: KEY_ID,
      scp: ["read", "write", JOB_SCOPE].map((scope) => `${LAB_KEY}:${scope}`),
    });
  /** The same key at both headers: sent as it is, and exchanged by the client itself. */
  const atBothHeaders = (): [string, Record<string, string>][] => [
    ["x-api-key", { "x-api-key": BEYONDLES_KEY }],
    ["Bearer", { authorization: `Bearer ${orgKeyToken()}` }],
  ];
  const ownKey = (name: "own" | "stranger") => ({
    "x-api-key": `${API_KEY_PREFIX}${name}_${secret}`,
  });

  const request = (
    address: string,
    headers: Record<string, string>,
    body?: unknown,
  ) =>
    new NextRequest(`http://lab.test${address}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const runJob = async (headers: Record<string, string>) => {
    const res = await expireNotes(
      request("/api/v1/worker/expire-notes", headers, {
        olderThanDays: 30,
        dryRun: false,
      }),
    );
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
    for (const name of ["own", "stranger"] as const) {
      await db.apiKey.create({
        data: {
          organisationId: name === "own" ? org.id : other.id,
          name,
          kind: "WORKER",
          scopes: ["write", JOB_SCOPE],
          keyHash: hashApiKey(ownKey(name)["x-api-key"]),
          createdByUserId: null,
        },
      });
    }
  });
  beforeEach(async () => {
    for (const [name, value] of Object.entries({
      PLATFORM_API_URL: PLATFORM,
      PLATFORM_API_KEY: "service-key",
      ON_BEHALF_ISSUER: TEST_ISSUER,
      NEXT_PUBLIC_PLATFORM_URL: "https://suite.test",
      JWT_SECRET: "",
      ALLOW_LOCAL_JWT: "",
      BRAIN_API_URL: "",
      EXPIRE_NOTES_MAX_SHARE: "1",
      PLATFORM_OPERATOR_ORGANISATION_IDS: org.id,
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (address: string) => {
        if (address === JWKS_URL) return Response.json(keyDocument());
        if (address === `${PLATFORM}/api/keys/exchange`) {
          return Response.json({
            success: true,
            data: {
              token: orgKeyToken(),
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          });
        }
        if (address.startsWith(`${PLATFORM}/api/registry/released`)) {
          return Response.json({ success: true, data: { released: true } });
        }
        // The reporting desk and whatever else is told after a run.
        return Response.json({ success: true, data: {} });
      }),
    );
    for (const level of ["log", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
    forgetMaintenance();
    restoreAudit = __setAuditWriterForTests(async () => true);
    await client.query(`DELETE FROM job_runs WHERE name = 'expire-notes'`);
  });
  afterEach(async () => {
    restoreAudit();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetKeyExchangeForTests();
    __resetOboDoorForTests();
    __resetRateLimitForTests();
    __resetReleaseGateForTests();
    for (const table of ["access_entries", "access_events"])
      await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
        org.id,
      ]);
    await client.query(`DELETE FROM notes WHERE "organisationId" = $1`, [
      org.id,
    ]);
  });
  afterAll(async () => {
    await client.query(`DELETE FROM job_runs WHERE name = 'expire-notes'`);
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  it("starts no worker job, at neither header, and nothing is erased", async () => {
    const old = await seedThing(client, org, {
      managedBy: org.place,
      createdAt: new Date(Date.now() - 400 * 86_400_000),
    });
    const answers: unknown[] = [];
    for (const [header, headers] of atBothHeaders()) {
      const answer = await runJob(headers);
      expect(answer, header).toMatchObject({
        status: 403,
        body: { error: { code: "worker_only" } },
      });
      answers.push(answer);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(await db.note.count({ where: { id: old } })).toBe(1);
    expect(
      await db.jobRun.findUnique({ where: { name: "expire-notes" } }),
    ).toBeNull();

    // The note really was due: a worker key of this Lab erases it.
    expect(await runJob(ownKey("own"))).toEqual({
      status: 200,
      body: { data: { deleted: 1, expired: 1, dryRun: false } },
    });
    expect(await db.note.count({ where: { id: old } })).toBe(0);
  });

  it("starts no job of the platform operator: the answer of a stranger", async () => {
    const tried = async (headers: Record<string, string>) => {
      const key = await requireApiKey(request("/api/v1/notes", headers));
      try {
        assertOperatorJob(machineActor(key), JOB_SCOPE);
        return "allowed";
      } catch (error) {
        const { code, message } = error as { code: string; message: string };
        return { code, message };
      }
    };
    expect(await tried(ownKey("own"))).toBe("allowed");
    const stranger = await tried(ownKey("stranger"));
    expect(stranger).toEqual({ code: "not_found", message: "Not found." });
    for (const [header, headers] of atBothHeaders())
      expect(await tried(headers), header).toEqual(stranger);
  });

  it("still reads what the whole organisation sees, and nothing private", async () => {
    const shared = await seedThing(client, org, {
      ownerUserId: randomUUID(),
      entries: [[`org:${org.id}`, "see"]],
    });
    await seedThing(client, org, { ownerUserId: randomUUID() });
    for (const [header, headers] of atBothHeaders()) {
      const res = await listNotes(request("/api/v1/notes", headers));
      expect(res.status, header).toBe(200);
      const { data } = (await res.json()) as { data: { id: string }[] };
      const seen = data.map((note) => note.id);
      expect(seen, header).toEqual([shared]);
    }
  });

  it("acts through the door of a token, and a worker key of this Lab stays a worker", async () => {
    for (const [header, headers] of atBothHeaders()) {
      const actor = machineActor(
        await requireApiKey(request("/api/v1/notes", headers)),
      );
      expect(actor, header).toMatchObject({
        door: "on-behalf",
        personUserId: null,
        credentialId: `bk:${KEY_ID}`,
      });
    }
    expect(
      machineActor(
        await requireApiKey(request("/api/v1/notes", ownKey("own"))),
      ),
    ).toMatchObject({ door: "worker", personUserId: null });
  });
});

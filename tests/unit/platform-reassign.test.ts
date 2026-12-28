import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const FROM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TO = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/**
 * A tiny in-memory table pair, so "two organisations" and "a second run gives
 * zeros" are checked against rows, not only against call arguments.
 */
const h = vi.hoisted(() => {
  type NoteRow = { id: string; organisationId: string; ownerUserId: string; visibility: string; collectionId: string | null };
  type KeyRow = { id: string; organisationId: string; createdByUserId: string | null; revokedAt: Date | null; kind: string };
  const state = { notes: [] as NoteRow[], keys: [] as KeyRow[] };

  // A where value is either a plain string (exact) or Prisma's
  // `{ equals, mode: "insensitive" }`; only the latter ignores case.
  type IdFilter = string | { equals: string; mode?: "insensitive" | "default" };
  const matches = (value: string | null, filter: IdFilter): boolean => {
    if (value === null) return false;
    if (typeof filter === "string") return value === filter;
    return filter.mode === "insensitive" ? value.toLowerCase() === filter.equals.toLowerCase() : value === filter.equals;
  };

  // The hand-over itself writes through the shared package: tests/db/hand-over.db.test.ts proves it on real rows.
  type Move = { type: string; organisationId: string; fromUserId: string; toUserId: string };
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const handOver = vi.fn(async (_sql: unknown, move: Move) => {
    if (move.type !== "note") return 0;
    const hits = state.notes.filter((n) => same(n.organisationId, move.organisationId) && same(n.ownerUserId, move.fromUserId));
    for (const n of hits) n.ownerUserId = move.toUserId.toLowerCase();
    return hits.length;
  });
  const apiKey = {
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { organisationId: IdFilter; createdByUserId: IdFilter; revokedAt: null };
        data: { revokedAt: Date };
      }) => {
        const hits = state.keys.filter(
          (k) => matches(k.organisationId, where.organisationId) && matches(k.createdByUserId, where.createdByUserId) && k.revokedAt === null,
        );
        for (const k of hits) k.revokedAt = data.revokedAt;
        return { count: hits.length };
      },
    ),
  };
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(dbMock));
  const migrationRow = vi.fn(async (): Promise<{ report: unknown } | null> => null);
  const accessMigration = { findUnique: migrationRow };
  const dbMock: Record<string, unknown> = { apiKey, accessMigration, $transaction: transaction, $queryRawUnsafe: vi.fn(async () => []) };
  return { state, handOver, apiKey, transaction, migrationRow, dbMock };
});
vi.mock("@/lib/db", () => ({ db: h.dbMock }));
vi.mock("@/lib/access/hand-over", () => ({ handOver: h.handOver }));

import { POST } from "@/app/api/platform/reassign-owner/route";
import { forgetMaintenance } from "@/lib/access/maintenance";
import { reassignOwner } from "@/server/services/platform-reassign";

const ci = (id: string) => ({ equals: id, mode: "insensitive" });

function req(body: unknown, key?: string): NextRequest {
  return new NextRequest("http://lab.test/api/platform/reassign-owner", {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  forgetMaintenance();
  h.state.notes = [
    { id: "n1", organisationId: ORG, ownerUserId: FROM, visibility: "PRIVATE", collectionId: null },
    { id: "n2", organisationId: ORG, ownerUserId: FROM, visibility: "COLLECTION", collectionId: "c1" },
    { id: "n3", organisationId: ORG, ownerUserId: "someone-else", visibility: "ORGANISATION", collectionId: null },
    { id: "n4", organisationId: OTHER_ORG, ownerUserId: FROM, visibility: "PRIVATE", collectionId: null },
  ];
  h.state.keys = [
    { id: "k1", organisationId: ORG, createdByUserId: FROM, revokedAt: null, kind: "USER" },
    { id: "k2", organisationId: ORG, createdByUserId: FROM, revokedAt: new Date("2026-01-01"), kind: "USER" },
    { id: "k3", organisationId: ORG, createdByUserId: null, revokedAt: null, kind: "WORKER" },
    { id: "k4", organisationId: OTHER_ORG, createdByUserId: FROM, revokedAt: null, kind: "USER" },
  ];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("reassignOwner", () => {
  it("hands over every type and revokes the keys, each scoped to organisation and person, in one transaction", async () => {
    const now = new Date("2026-10-03T12:00:00Z");
    await reassignOwner(ORG, FROM, TO, now);
    expect(h.transaction).toHaveBeenCalledTimes(1);
    const move = { organisationId: ORG, fromUserId: FROM, toUserId: TO, now };
    expect(h.handOver.mock.calls.map(([, input]) => input)).toEqual([{ ...move, type: "note" }, { ...move, type: "note_section" }]);
    expect(h.apiKey.updateMany).toHaveBeenCalledWith({
      where: { organisationId: ci(ORG), createdByUserId: ci(FROM), revokedAt: null },
      data: { revokedAt: now },
    });
  });

  it("changes nothing while the organisation moves to the access lists", async () => {
    h.migrationRow.mockResolvedValueOnce({ report: { finalRun: { startedAt: "2026-12-24T08:00:00Z" } } });
    await expect(reassignOwner(ORG, FROM, TO)).rejects.toMatchObject({ code: "maintenance" });
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("the writes close while it hands over: it ends inside the transaction, which rolls back, and the next run does it", async () => {
    let commits = 0;
    h.transaction.mockImplementation(async (work) => {
      const done = await work(h.dbMock);
      commits += 1;
      return done;
    });
    h.apiKey.updateMany.mockImplementationOnce(async () => {
      h.migrationRow.mockResolvedValueOnce({ report: { finalRun: {} } });
      forgetMaintenance();
      return { count: 1 };
    });
    await expect(reassignOwner(ORG, FROM, TO)).rejects.toMatchObject({ code: "maintenance" });
    expect(h.transaction).toHaveBeenCalledTimes(1);
    expect(commits).toBe(0);
    forgetMaintenance();
    await reassignOwner(ORG, FROM, TO);
    expect(commits).toBe(1);
  });

  it("matches organisation and person without regard to case, like the platform", async () => {
    const out = await reassignOwner(ORG.toUpperCase(), "CcCcCcCc-cccc-4CCC-8ccc-CCCCCCCCCCCC", TO);
    expect(out).toEqual({ reassigned: { note: 2, note_section: 0 }, revokedApiKeys: 1 });
    expect(h.state.notes.filter((n) => n.ownerUserId === TO).map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(h.state.keys.filter((k) => k.revokedAt === null).map((k) => k.id)).toEqual(["k3", "k4"]);
  });

  it("writes the successor's id lowercase (the token's spelling), so the successor's session owns the notes", async () => {
    const out = await reassignOwner(ORG, FROM, TO.toUpperCase());
    expect(out).toEqual({ reassigned: { note: 2, note_section: 0 }, revokedApiKeys: 1 });
    expect(h.state.notes.filter((n) => n.ownerUserId === TO).map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(h.state.notes.some((n) => n.ownerUserId === TO.toUpperCase())).toBe(false);
  });

  it("touches one organisation only, keeps visibility and collection, leaves WORKER keys", async () => {
    const out = await reassignOwner(ORG, FROM, TO);
    expect(out).toEqual({ reassigned: { note: 2, note_section: 0 }, revokedApiKeys: 1 });
    expect(h.state.notes.map((n) => [n.id, n.ownerUserId, n.visibility, n.collectionId])).toEqual([
      ["n1", TO, "PRIVATE", null],
      ["n2", TO, "COLLECTION", "c1"],
      ["n3", "someone-else", "ORGANISATION", null],
      ["n4", FROM, "PRIVATE", null],
    ]);
    expect(h.state.keys.filter((k) => k.revokedAt === null).map((k) => k.id)).toEqual(["k3", "k4"]);
  });

  it("a second run counts zeros", async () => {
    await reassignOwner(ORG, FROM, TO);
    expect(await reassignOwner(ORG, FROM, TO)).toEqual({ reassigned: { note: 0, note_section: 0 }, revokedApiKeys: 0 });
  });
});

describe("POST /api/platform/reassign-owner", () => {
  const body = { organisationId: ORG, fromUserId: FROM, toUserId: TO };

  it("is closed with 503 REASSIGN_NOT_CONFIGURED while the reassign key is unset, even with the export key set", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "");
    vi.stubEnv("PLATFORM_EXPORT_KEY", "export-key");
    for (const key of ["anything", "export-key"]) {
      const res = await POST(req(body, key));
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("REASSIGN_NOT_CONFIGURED");
    }
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("does not accept the export key or the delete key: a key that may only read must not change ownership", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "reassign-key");
    vi.stubEnv("PLATFORM_EXPORT_KEY", "export-key");
    vi.stubEnv("PLATFORM_DELETE_KEY", "delete-key");
    for (const key of ["export-key", "delete-key"]) {
      expect((await POST(req(body, key))).status).toBe(401);
    }
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("answers 401 UNAUTHORIZED for a wrong or missing key", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    vi.stubEnv("PLATFORM_DELETE_KEY", "delete-key");
    for (const key of ["wrong", "delete-key", undefined]) {
      const res = await POST(req(body, key));
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");
    }
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("answers 400 VALIDATION for bad ids and a missing body", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    for (const bad of [
      "not json",
      {},
      { ...body, organisationId: "nope" },
      { ...body, fromUserId: "nope" },
      { ...body, toUserId: undefined },
    ]) {
      const res = await POST(req(bad, "right"));
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION");
    }
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("answers 200 with the counts, and zeros for an unknown organisation and a second run", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    const first = await POST(req(body, "right"));
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual({
      success: true,
      data: { source: "examplelab", organisationId: ORG, reassigned: { note: 2, note_section: 0 }, revokedApiKeys: 1 },
    });

    const again = await POST(req(body, "right"));
    expect(((await again.json()) as { data: unknown }).data).toEqual({
      source: "examplelab",
      organisationId: ORG,
      reassigned: { note: 0, note_section: 0 },
      revokedApiKeys: 0,
    });

    const unknown = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const none = await POST(req({ ...body, organisationId: unknown }, "right"));
    expect(((await none.json()) as { data: unknown }).data).toEqual({
      source: "examplelab",
      organisationId: unknown,
      reassigned: { note: 0, note_section: 0 },
      revokedApiKeys: 0,
    });
  });

  it("hands over for upper-case organisation and person ids (the stored id is the token's spelling)", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    const res = await POST(req({ organisationId: ORG.toUpperCase(), fromUserId: FROM.toUpperCase(), toUserId: TO }, "right"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { source: "examplelab", organisationId: ORG.toUpperCase(), reassigned: { note: 2, note_section: 0 }, revokedApiKeys: 1 },
    });
    expect(h.state.notes.filter((n) => n.ownerUserId === TO).map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(h.state.keys.find((k) => k.id === "k1")?.revokedAt).toBeInstanceOf(Date);
  });

  it("answers 200 unchanged for the same person twice (any case) and never calls the service", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    for (const to of [FROM, FROM.toUpperCase()]) {
      const res = await POST(req({ ...body, toUserId: to }, "right"));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({
        success: true,
        // The service's own zero shape (UNCHANGED_REASSIGNED): callers read the same names.
        data: { source: "examplelab", organisationId: ORG, reassigned: { note: 0, note_section: 0 }, revokedApiKeys: 0, unchanged: true },
      });
    }
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.state.notes.filter((n) => n.ownerUserId === FROM)).toHaveLength(3);
  });

  it("still checks key and ids before the same-person answer", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    expect((await POST(req({ ...body, toUserId: FROM }, "wrong"))).status).toBe(401);
    expect((await POST(req({ ...body, organisationId: "nope", toUserId: FROM }, "right"))).status).toBe(400);
  });

  it("copies integer-only details from the service into data.details and drops anything else", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    const service = vi.fn();
    vi.resetModules();
    vi.doMock("@/server/services/platform-reassign", () => ({ reassignOwner: service }));
    const { POST: post } = await import("@/app/api/platform/reassign-owner/route");
    service.mockResolvedValueOnce({ reassigned: { note: 1 }, revokedApiKeys: 0, details: { pages: 2, hosts: 0 } });
    const ok = (await (await post(req(body, "right"))).json()) as { data: Record<string, unknown> };
    expect(ok.data.details).toEqual({ pages: 2, hosts: 0 });
    service.mockResolvedValueOnce({ reassigned: { note: 1 }, revokedApiKeys: 0, details: { pages: 1.5, who: "x" } });
    const bad = (await (await post(req(body, "right"))).json()) as { data: Record<string, unknown> };
    expect(bad.data).not.toHaveProperty("details");
    vi.doUnmock("@/server/services/platform-reassign");
    vi.resetModules();
  });

  it("answers 503 while the organisation moves to the access lists, so that the platform asks again", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    h.migrationRow.mockResolvedValueOnce({ report: { finalRun: { startedAt: "2026-12-24T08:00:00Z" } } });
    const res = await POST(req(body, "right"));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("MAINTENANCE");
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it("answers 500 when the transaction fails", async () => {
    vi.stubEnv("PLATFORM_REASSIGN_KEY", "right");
    h.transaction.mockRejectedValueOnce(new Error("db down"));
    const res = await POST(req(body, "right"));
    expect(res.status).toBe(500);
  });
});

describe("check 35r: the unchanged hand-over answer carries zeros only", () => {
  const rel = "src/server/services/platform-reassign.ts";
  it("passes literal zeros and fails anything else", async () => {
    const { unchangedReassignFindings } = await import("../../scripts/support/lab-extensions.mjs");
    const of = (text: string) => unchangedReassignFindings([{ rel, text }]);
    expect(of('export const UNCHANGED_REASSIGNED: X = { note: 0, deleted: 0, "cancelled": 0 };')).toEqual([]);
    expect(of("export const UNCHANGED_REASSIGNED = { note: count };").join()).toContain("check 35r");
    expect(of("export const UNCHANGED_REASSIGNED = { note: 1 };").join()).toContain("check 35r");
    expect(of("export const OTHER = {};").join()).toContain("UNCHANGED_REASSIGNED");
  });
});

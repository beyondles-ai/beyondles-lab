import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const ORG = "AAAAAAAA-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "CCCCCCCC-cccc-4ccc-8ccc-cccccccccccc";
const TO = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const RUN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const h = vi.hoisted(() => {
  const note = { updateMany: vi.fn() };
  const apiKey = { deleteMany: vi.fn(), updateMany: vi.fn() };
  const organisationFindFirst = vi.fn();
  const dbMock: Record<string, unknown> = {
    note,
    apiKey,
    organisation: { findFirst: organisationFindFirst },
    accessMigration: { findUnique: vi.fn(async () => null) },
    // The person stands in none of the lists here; tests/db/export-access.db.test.ts proves them on real rows.
    $executeRaw: vi.fn(async () => 0),
    $queryRawUnsafe: vi.fn(async () => []),
    $queryRaw: vi.fn(async () => []),
  };
  for (const model of ["noteSection", "accessEntry", "accessEvent", "accessConsent", "accessBlocked", "accessPendingEntry", "accessOffboardingItem"])
    dbMock[model] = { deleteMany: vi.fn(async () => ({ count: 0 })), updateMany: vi.fn(async () => ({ count: 0 })) };
  const transaction = vi.fn(
    async (fn: (tx: unknown) => Promise<unknown>, ...options: unknown[]) => {
      void options;
      return fn(dbMock);
    },
  );
  dbMock.$transaction = transaction;
  (dbMock.accessOffboardingItem as Record<string, unknown>).count = vi.fn(async () => 0);
  // Ownership moves through the shared package: tests/db/hand-over.db.test.ts proves it on real rows.
  const handOver = vi.fn(async (_sql: unknown, move: { type: string }) => (move.type === "note" ? 3 : 0));
  const erase = vi.fn(async (_sql: unknown, whose: { type: string }) => (whose.type === "note" ? 2 : 0));
  const neverShared = vi.fn<(sql: unknown, whose: { type: string }) => Promise<string[]>>(async () => []);
  // What it writes and what it takes back: tests/unit/hand-over-waits.test.ts.
  const dateWhatWaits = vi.fn<(...input: unknown[]) => Promise<ReadonlyMap<string, Date>>>(async () => new Map());
  /** Who else uses his things, as another product says it. */
  const asksProducts = vi.fn<() => Promise<string[]>>(async () => []);
  return { note, apiKey, organisationFindFirst, dbMock, transaction, handOver, erase, neverShared, dateWhatWaits, asksProducts };
});
const { note, apiKey, organisationFindFirst, transaction, handOver, erase, neverShared, dateWhatWaits, asksProducts } = h;

vi.mock("@/lib/db", () => ({ db: h.dbMock }));
vi.mock("@/lib/access/hand-over", () => ({
  handOver: h.handOver,
  eraseNeverShared: h.erase,
  neverShared: h.neverShared,
  dateWhatWaits: h.dateWhatWaits,
  privateAccountsOf: async () => [],
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<typeof import("@/lib/platform-client/core/access-list")>()),
  askSoleUses: h.asksProducts,
}));

import { DELETE } from "@/app/api/platform/member/route";
import { forgetMaintenance } from "@/lib/access/maintenance";
import { AccessUnavailableError } from "@/lib/platform-client/core/access-list";
import { resetBrainClientForTests } from "@/lib/platform/memory";
import {
  ADDRESS_EXECUTORS,
  ADDRESS_PLAN,
  PERSON_PLAN,
  type AddressPlanEntry,
  deletePerson,
} from "@/server/services/platform-delete-member";

const STORED_ORG = ORG.toLowerCase();
const CHANGING = PERSON_PLAN.filter((entry) => entry.treatment !== "not_personal");
const CI_USER = { equals: USER, mode: "insensitive" };

function req(query: string, key?: string, body?: string): NextRequest {
  return new NextRequest(`http://lab.test/api/platform/member${query}`, {
    method: "DELETE",
    headers: key ? { "x-api-key": key } : {},
    ...(body !== undefined ? { body } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  organisationFindFirst.mockResolvedValue({ id: STORED_ORG });
  erase.mockImplementation(async (_sql, whose) => (whose.type === "note" ? 2 : 0));
  note.updateMany.mockResolvedValue({ count: 3 });
  neverShared.mockResolvedValue([]);
  handOver.mockImplementation(async (_sql, move) => (move.type === "note" ? 3 : 0));
  apiKey.deleteMany.mockResolvedValue({ count: 1 });
  apiKey.updateMany.mockResolvedValue({ count: 1 });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("deletePerson", () => {
  it("issues exactly the planned statements, each scoped to organisation AND user", async () => {
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(organisationFindFirst).toHaveBeenCalledWith({
      where: { id: { equals: ORG, mode: "insensitive" } },
      select: { id: true },
    });
    const whose = { organisationId: STORED_ORG, userId: USER };
    // The sections first: whether one was seen is asked of the note around it, while that is still the person's.
    expect(erase.mock.calls.map(([, input]) => input)).toEqual([{ ...whose, type: "note_section" }, { ...whose, type: "note" }]);
    expect(note.updateMany).toHaveBeenCalledTimes(2);
    for (const column of ["createdBy", "deletedBy"])
      expect(note.updateMany).toHaveBeenCalledWith({
        where: { organisationId: STORED_ORG, [column]: CI_USER },
        data: { [column]: null },
      });
    const move = { organisationId: STORED_ORG, fromUserId: USER, toUserId: TO, everSharedOnly: true };
    expect(handOver.mock.calls.map(([, input]) => input)).toEqual([{ ...move, type: "note_section" }, { ...move, type: "note" }]);
    expect(apiKey.deleteMany).toHaveBeenCalledTimes(1);
    expect(apiKey.deleteMany).toHaveBeenCalledWith({
      where: {
        organisationId: STORED_ORG,
        createdByUserId: CI_USER,
        kind: "USER",
      },
    });
    expect(apiKey.updateMany).toHaveBeenCalledTimes(1);
    expect(apiKey.updateMany).toHaveBeenCalledWith({
      where: {
        organisationId: STORED_ORG,
        createdByUserId: CI_USER,
        kind: "WORKER",
      },
      data: { createdByUserId: null },
    });
    expect(out.ok).toBe(true);
    expect(out.userId).toBe(USER);
    expect(out.organisationId).toBe(ORG);
    expect(
      out.items.filter((i) => i.itemCount !== 0).map((i) => [i.target, i.action, i.itemCount, i.outcome]),
    ).toEqual([
      ["notes.ownerUserId", "delete_rows", 2, "success"],
      ["notes.ownerUserId", "reassign_rows", 3, "success"],
      ["notes.createdBy", "anonymise_rows", 3, "success"],
      ["notes.deletedBy", "anonymise_rows", 3, "success"],
      ["api_keys.createdByUserId", "delete_rows", 1, "success"],
      ["api_keys.createdByUserId", "anonymise_rows", 1, "success"],
    ]);
    expect(out.items).toHaveLength(CHANGING.length);
  });

  it("never lets an undefined or empty value into a filter", async () => {
    await deletePerson(ORG, USER, TO, RUN);
    const wheres = [
      erase.mock.calls[0][1] as unknown as Record<string, unknown>,
      note.updateMany.mock.calls[0][0].where,
      apiKey.deleteMany.mock.calls[0][0].where,
      apiKey.updateMany.mock.calls[0][0].where,
    ];
    for (const where of wheres) {
      expect(where.organisationId).toBeTruthy();
      expect(JSON.stringify(where)).toContain(USER);
      for (const value of Object.values(where)) {
        expect(value).not.toBeUndefined();
        expect(value).not.toEqual([]);
      }
    }
  });

  it("refuses an empty id or a successor equal to the person", async () => {
    await expect(deletePerson(ORG, "", TO, RUN)).rejects.toThrow();
    await expect(deletePerson(ORG, USER, "", RUN)).rejects.toThrow();
    await expect(
      deletePerson(ORG, USER, USER.toUpperCase(), RUN),
    ).rejects.toThrow();
    expect(erase).not.toHaveBeenCalled();
  });

  it("answers an unknown organisation with every item skipped and ok true", async () => {
    organisationFindFirst.mockResolvedValue(null);
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(out.ok).toBe(true);
    expect(out.items).toHaveLength(CHANGING.length);
    expect(
      out.items.every((i) => i.outcome === "skipped" && i.itemCount === 0),
    ).toBe(true);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("answers an unknown person (nothing touched) with every item skipped and ok true", async () => {
    for (const m of [
      note.updateMany,
      apiKey.deleteMany,
      apiKey.updateMany,
    ]) {
      m.mockResolvedValue({ count: 0 });
    }
    handOver.mockResolvedValue(0);
    erase.mockResolvedValue(0);
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(out.ok).toBe(true);
    expect(
      out.items.every((i) => i.outcome === "skipped" && i.itemCount === 0),
    ).toBe(true);
  });

  it("reports ONE failed item when the transaction throws", async () => {
    transaction.mockRejectedValueOnce(
      new Error("boom with customer@example.com"),
    );
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(out.ok).toBe(false);
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({
      outcome: "failed",
      detail: "transaction rolled back, nothing was erased",
    });
    expect(JSON.stringify(out)).not.toContain("customer@example.com");
  });

  it("runs the transaction with a timeout above Prisma's 5 s default", async () => {
    await deletePerson(ORG, USER, TO, RUN);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 10_000,
      timeout: 100_000,
    });
  });

  it("a second run after a full run answers ok with zero counts", async () => {
    expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(true);
    // The full run left nothing of the person: every statement now matches no row.
    for (const m of [note.updateMany, apiKey.deleteMany, apiKey.updateMany]) {
      m.mockResolvedValue({ count: 0 });
    }
    handOver.mockResolvedValue(0);
    erase.mockResolvedValue(0);
    const second = await deletePerson(ORG, USER, TO, RUN);
    expect(second.ok).toBe(true);
    expect(second.items.every((i) => i.itemCount === 0 && i.outcome === "skipped")).toBe(true);
  });

  describe("a private thing of which nobody can prove that it was private", () => {
    const [soon, last] = [new Date("2027-01-12T10:00:00Z"), new Date("2027-01-28T10:00:00Z")];
    const two = new Map([
      ["note/n1", last],
      ["note_section/s1", soon],
    ]);

    it("not done: the answer says how many wait and until when, and the transaction of the deletion is not opened", async () => {
      dateWhatWaits.mockResolvedValueOnce(two);
      const out = await deletePerson(ORG, USER, TO, RUN);
      expect(out.ok).toBe(false);
      expect(transaction).not.toHaveBeenCalled();
      expect(erase).not.toHaveBeenCalled();
      expect(handOver).not.toHaveBeenCalled();
      expect(out.items).toHaveLength(1);
      // The fields of the contract and no other.
      expect(Object.keys(out.items[0]!).sort()).toEqual(["action", "detail", "itemCount", "outcome", "store", "target"]);
      expect(out.items[0]).toMatchObject({ outcome: "failed", itemCount: null });
      expect(out.items[0]?.detail).toContain("2 private things of the person wait");
      expect(out.items[0]?.detail).toContain("2027-01-28");
      expect(out.items[0]?.detail).toContain("nothing was erased");
      expect(JSON.stringify(out)).not.toMatch(/n1|s1/);
    });

    it("when the date has passed the same call comes to its end", async () => {
      dateWhatWaits.mockResolvedValueOnce(two);
      expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(false);
      expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(true);
    });

    it("it came up since: everything rolls back, the date is given in a transaction of its own, and the answer is the same", async () => {
      const late = Object.assign(new Error("a note waits"), { name: "WaitsForTheNightError" });
      erase.mockRejectedValueOnce(late);
      dateWhatWaits.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(new Map([["note/n1", last]]));
      const out = await deletePerson(ORG, USER, TO, RUN);
      expect(dateWhatWaits).toHaveBeenCalledTimes(2);
      expect(out.ok).toBe(false);
      expect(out.items[0]?.detail).toContain("1 private thing of the person waits");
      expect(out.items[0]?.detail).toContain("2027-01-28");
    });

    it("what the other products said goes on unchanged, also what one of them does not know", async () => {
      vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
      vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
      neverShared.mockImplementation(async (_sql, { type }) => (type === "note" ? ["n1"] : []));
      const said = ["cap:his", "unknown:cap:gone"];
      asksProducts.mockResolvedValueOnce(said);
      await deletePerson(ORG, USER, TO, RUN);
      expect(dateWhatWaits.mock.calls[0]?.[2]).toEqual(said);
      expect(erase.mock.calls[0]?.[2 as never]).toEqual(said);
      expect(handOver.mock.calls[0]?.[1]).toMatchObject({ soleUses: said });
    });

    it("another product does not answer: not done, in the shape of the contract, and nothing is touched", async () => {
      vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
      vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
      neverShared.mockImplementation(async (_sql, { type }) => (type === "note" ? ["n1"] : []));
      asksProducts.mockRejectedValueOnce(new AccessUnavailableError("silent"));
      const out = await deletePerson(ORG, USER, TO, RUN);
      expect(out.ok).toBe(false);
      expect(out.items[0]?.detail).toContain("another product did not say who else can use");
      expect(dateWhatWaits).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it("a run after a failed run completes every planned statement", async () => {
    transaction.mockRejectedValueOnce(new Error("connection lost"));
    expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(false);
    const retry = await deletePerson(ORG, USER, TO, RUN);
    expect(retry.ok).toBe(true);
    expect(retry.items.every((i) => i.outcome === "success")).toBe(true);
    expect(erase).toHaveBeenCalledTimes(2);
  });
});

describe("deletePerson and the memory door", () => {
  const BRAIN_ENV = {
    BRAIN_API_URL: "https://brain-api.test",
    PLATFORM_API_URL: "https://platform.test",
    PLATFORM_API_KEY: "lab-service-key",
  };
  type Answer = { status: number; body: unknown };
  const ok = (data: unknown): Answer => ({ status: 200, body: { success: true, data } });
  const err = (status: number, code: string): Answer => ({
    status,
    body: { success: false, error: { code, message: code } },
  });

  function network(forget: (body: Record<string, unknown>) => Answer) {
    const forgets: { body: Record<string, unknown>; transactionStarted: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        let answer: Answer = err(404, "NOT_FOUND");
        if (url === "https://platform.test/api/on-behalf/token") {
          answer = ok({ token: "obo", expiresAt: new Date(Date.now() + 300_000).toISOString() });
        }
        if (url === "https://brain-api.test/api/memory/forget") {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          forgets.push({ body, transactionStarted: transaction.mock.calls.length > 0 });
          answer = forget(body);
        }
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      }),
    );
    return forgets;
  }

  beforeEach(() => {
    resetBrainClientForTests();
    for (const [name, value] of Object.entries(BRAIN_ENV)) vi.stubEnv(name, value);
    neverShared.mockImplementation(async (_sql, { type }) => (type === "note" ? ["n1", "n2"] : []));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("forgets the person's PRIVATE notes in The Brain BEFORE the transaction, one by one", async () => {
    const forgets = network(() => ok({ deleted: 1 }));
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(neverShared).toHaveBeenCalledWith(expect.anything(), { organisationId: STORED_ORG, type: "note", userId: USER });
    expect(forgets.map((f) => f.body.sourceRef).sort()).toEqual(["note:n1", "note:n2"]);
    expect(forgets.every((f) => f.body.source === "examplelab" && !f.transactionStarted)).toBe(true);
    expect(out.ok).toBe(true);
    expect(out.items.at(-1)).toEqual({
      store: "brain",
      target: "memory note:* (private notes)",
      action: "forget",
      itemCount: 2,
      outcome: "success",
      detail: null,
    });
  });

  it("leaves the database untouched when The Brain cannot forget, so the next run still finds every id", async () => {
    network((body) => (body.sourceRef === "note:n2" ? err(503, "DOWN") : ok({ deleted: 1 })));
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(out.ok).toBe(false);
    expect(transaction).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
    expect(out.items).toEqual([
      expect.objectContaining({ store: "brain", outcome: "failed", detail: "The Brain did not forget (UNREACHABLE)" }),
    ]);
  });

  it("deletes as before when The Brain is not configured, with a skipped line that says so", async () => {
    vi.stubEnv("BRAIN_API_URL", "");
    const forgets = network(() => ok({ deleted: 1 }));
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(forgets).toEqual([]);
    expect(out.ok).toBe(true);
    expect(erase).toHaveBeenCalledTimes(2);
    expect(out.items.at(-1)).toMatchObject({ store: "brain", outcome: "skipped", detail: expect.stringMatching(/BRAIN_API_URL/) });
  });

  describe("the writes close while it is at work", () => {
    const migration = h.dbMock.accessMigration as { findUnique: ReturnType<typeof vi.fn> };
    const PAUSED = "changes are paused while the organisation moves to the access lists";
    const close = () => {
      migration.findUnique.mockResolvedValue({ report: { finalRun: {} } });
      forgetMaintenance();
    };
    const open = () => {
      migration.findUnique.mockResolvedValue(null);
      forgetMaintenance();
    };
    beforeEach(open);
    afterEach(open);

    it("while The Brain forgets: the group under way is the last, nothing here is touched, and the next run asks for all", async () => {
      const ids = Array.from({ length: 20 }, (_, i) => `n${i}`);
      neverShared.mockImplementation(async (_sql, { type }) => (type === "note" ? ids : []));
      let pausing = true;
      const forgets = network(() => {
        if (pausing) close();
        return ok({ deleted: 1 });
      });
      const out = await deletePerson(ORG, USER, TO, RUN);
      expect(forgets).toHaveLength(8);
      expect(transaction).not.toHaveBeenCalled();
      expect(out.ok).toBe(false);
      expect(out.items).toEqual([
        expect.objectContaining({
          store: "postgres",
          outcome: "failed",
          detail: `${PAUSED}, The Brain has already forgotten what it held of his private things (memory note:* (private notes) in part)`,
        }),
      ]);

      pausing = false;
      open();
      expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(true);
      expect(new Set(forgets.slice(8).map((f) => f.body.sourceRef)).size).toBe(20);
    });

    it("while the rows are erased: the transaction rolls back and the answer says that it waits", async () => {
      neverShared.mockResolvedValue([]);
      let commits = 0;
      transaction.mockImplementation(async (fn) => {
        const done = await fn(h.dbMock);
        commits += 1;
        return done;
      });
      apiKey.updateMany.mockImplementationOnce(async () => {
        close();
        return { count: 1 };
      });
      const out = await deletePerson(ORG, USER, TO, RUN);
      expect(commits).toBe(0);
      expect(out.items).toEqual([
        expect.objectContaining({ outcome: "failed", detail: `${PAUSED}, nothing was erased` }),
      ]);
      open();
      expect((await deletePerson(ORG, USER, TO, RUN)).ok).toBe(true);
      expect(commits).toBe(1);
    });
  });

  it("sends nothing to The Brain when the person has no private note", async () => {
    neverShared.mockResolvedValue([]);
    const forgets = network(() => ok({ deleted: 1 }));
    const out = await deletePerson(ORG, USER, TO, RUN);
    expect(forgets).toEqual([]);
    expect(out.items.some((i) => i.store === "brain")).toBe(false);
  });
});

describe("DELETE /api/platform/member", () => {
  const query = `?organisationId=${ORG}&userId=${USER}&toUserId=${TO}&runId=${RUN}`;

  it("is closed with 503 without PLATFORM_DELETE_KEY", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "");
    const res = await DELETE(req(query, "k"));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "DELETE_NOT_CONFIGURED",
    );
  });

  it("answers 401 for a wrong key and refuses the export key", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    vi.stubEnv("PLATFORM_EXPORT_KEY", "export-key");
    for (const key of ["wrong", "export-key", undefined]) {
      const res = await DELETE(req(query, key));
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(organisationFindFirst).not.toHaveBeenCalled();
  });

  it("does not fall back to the export key when the delete key is unset", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "");
    vi.stubEnv("PLATFORM_EXPORT_KEY", "export-key");
    expect((await DELETE(req(query, "export-key"))).status).toBe(503);
  });

  it("answers 400 VALIDATION for each missing or malformed id and for toUserId = userId", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    const bad = [
      "",
      `?userId=${USER}&toUserId=${TO}&runId=${RUN}`,
      `?organisationId=${ORG}&toUserId=${TO}&runId=${RUN}`,
      `?organisationId=${ORG}&userId=${USER}&runId=${RUN}`,
      `?organisationId=${ORG}&userId=${USER}&toUserId=${TO}`,
      `?organisationId=nope&userId=${USER}&toUserId=${TO}&runId=${RUN}`,
      `?organisationId=${ORG}&userId=nope&toUserId=${TO}&runId=${RUN}`,
      `?organisationId=${ORG}&userId=${USER}&toUserId=nope&runId=${RUN}`,
      `?organisationId=${ORG}&userId=${USER}&toUserId=${TO}&runId=nope`,
      `?organisationId=${ORG}&userId=${USER}&toUserId=${USER.toLowerCase()}&runId=${RUN}`,
    ];
    for (const q of bad) {
      const res = await DELETE(req(q, "right"));
      expect(res.status, q).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("VALIDATION");
    }
    expect(organisationFindFirst).not.toHaveBeenCalled();
  });

  it("answers 200 in the platform envelope with no-store and userId echoed", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    const res = await DELETE(req(query, "right"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      success: boolean;
      data: Record<string, unknown>;
    };
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      ok: true,
      organisationId: ORG,
      userId: USER,
      runId: RUN,
    });
  });
});

describe("person deletion by address (docs/FRAME.md 7c, item 2)", () => {
  const query = `?organisationId=${ORG}&userId=${USER}&toUserId=${TO}&runId=${RUN}`;
  const entry: AddressPlanEntry = {
    id: "guests_email",
    table: "guests",
    column: "email",
    treatment: "delete_rows",
    scope: "guest rows of the address",
  };
  const executor = vi.fn(async () => 4);

  beforeEach(() => {
    (ADDRESS_PLAN as AddressPlanEntry[]).push(entry);
    ADDRESS_EXECUTORS[entry.id] = executor;
  });
  afterEach(() => {
    (ADDRESS_PLAN as AddressPlanEntry[]).length = 0;
    delete ADDRESS_EXECUTORS[entry.id];
    vi.unstubAllEnvs();
  });

  it("erases address-only rows inside the organisation, with the address trimmed and lower-cased", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    const res = await DELETE(req(query, "right", JSON.stringify({ email: "  Person@Example.COM " })));
    expect(res.status).toBe(200);
    expect(executor).toHaveBeenCalledWith(expect.anything(), { organisationId: STORED_ORG, email: "person@example.com" });
    const text = JSON.stringify(await res.json());
    expect(text).toContain("guests.email");
    expect(text.toLowerCase()).not.toContain("person@example.com");
  });

  it("deletes by user id only without a body, with an empty body or without an address", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    for (const body of [undefined, "", "{}", '{"email":null}']) {
      expect((await DELETE(req(query, "right", body))).status, String(body)).toBe(200);
    }
    expect(executor).not.toHaveBeenCalled();
  });

  it("a JSON body that is literally null is no body: deletion by user id only, nothing more (round 6)", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    for (const body of ["null", " null ", "\nnull\n"]) {
      const res = await DELETE(req(query, "right", body));
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(((await res.json()) as { data: { userId: string } }).data.userId).toBe(USER);
    }
    expect(executor).not.toHaveBeenCalled();
  });

  it("answers 400 VALIDATION for a body that is not a JSON object or an invalid address", async () => {
    vi.stubEnv("PLATFORM_DELETE_KEY", "right");
    for (const body of ["not json", "nul", "[null]", "0", "false", "[]", '"x"', '{"email":"nope"}', '{"email":42}', JSON.stringify({ email: `${"a".repeat(320)}@x.de` })]) {
      const res = await DELETE(req(query, "right", body));
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION");
    }
    expect(organisationFindFirst).not.toHaveBeenCalled();
  });

  it("never runs an address entry without an address from the platform", async () => {
    await deletePerson(ORG, USER, TO, RUN);
    expect(executor).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * The writes close while an access route, or the check of the waiting entries,
 * is at work (Dev #453, contract 24x.4). The shared handlers ask other services
 * between the proof and the save, so every transaction of a writing request asks
 * again. The handler here is a small one of its own; that the real routes wait:
 * tests/db/access-routes.db.test.ts.
 */
const h = vi.hoisted(() => ({ closed: new Set<string>() }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async (id: string) => h.closed.has(id),
}));

import type {
  AccessPlatformClient,
  Caller,
  LocalConsentQuestion,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import type { RouteHandlers } from "@/lib/platform-client/next/access-routes";
import {
  assertMayTell,
  assertStillOpen,
  callerMayWrite,
  guarded,
  outsideRequest,
  platformMayWrite,
  routeTransaction,
} from "@/server/access/maintenance";
import { pendingSources } from "@/server/access/sources";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BASE = "/api/access";

beforeEach(() => h.closed.clear());

describe("a request to the access routes", () => {
  /** Two saves, and between them another service is asked. */
  function lab(between: () => void) {
    const saved: string[] = [];
    const prove = callerMayWrite(
      async () => ({ organisationId: ORG }) as unknown as Caller,
    );
    const save = async (what: string) => {
      await assertStillOpen();
      saved.push(what);
    };
    const work = async () => {
      // As the shared handlers do it: an error of a service is a 503 of their own.
      try {
        await prove();
        await save("first");
        between();
        await save("second");
        return new Response("{}", { status: 200 });
      } catch {
        return new Response("{}", { status: 503 });
      }
    };
    const handlers = {
      GET: work,
      POST: work,
      PUT: work,
      DELETE: work,
    } as unknown as RouteHandlers;
    const routes = guarded(handlers, BASE);
    const send = (method: keyof RouteHandlers, path: string) =>
      routes[method](
        new Request(`http://lab.test${BASE}/${path}`, { method }),
        { params: Promise.resolve({ path: path.split("/") }) } as never,
      );
    return { saved, send };
  }

  it("closed in the middle: nothing more is saved, the answer is MAINTENANCE, and a second try finishes", async () => {
    let closes = true;
    const { saved, send } = lab(() => {
      if (closes) h.closed.add(ORG);
    });
    const answer = await send("PUT", "note/n1");
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("120");
    expect(await answer.json()).toMatchObject({
      error: { code: "MAINTENANCE" },
    });
    expect(saved).toEqual(["first"]);

    closes = false;
    h.closed.clear();
    expect((await send("PUT", "note/n1")).status).toBe(200);
    expect(saved).toEqual(["first", "first", "second"]);
  });

  it("a request that only reads goes on", async () => {
    const { saved, send } = lab(() => h.closed.add(ORG));
    expect((await send("GET", "note/n1")).status).toBe(200);
    h.closed.clear();
    expect((await send("POST", "note/n1/preview")).status).toBe(200);
    expect(saved).toHaveLength(4);
  });
});

describe("right before a write of a request", () => {
  /** One request whose handler is `work`: a transaction that notes its statements, and a platform that notes its calls. */
  function during() {
    const committed: string[] = [];
    const told: string[] = [];
    const transaction = routeTransaction(async (run) => {
      const statements: string[] = [];
      const answer = await run({
        query: async (text) => {
          statements.push(text);
          return [];
        },
      });
      committed.push(...statements);
      return answer;
    });
    const platform = platformMayWrite({
      createRequest: async () => {
        told.push("create");
        return { ok: true, requestId: "r1", expiresAt: "" };
      },
      claimRequest: async () => {
        told.push("claim");
        return { ok: false, status: 404, code: "NOT_FOUND" };
      },
    } as unknown as AccessPlatformClient);
    const prove = callerMayWrite(
      async () => ({ organisationId: ORG }) as unknown as Caller,
    );
    const send = (work: () => Promise<unknown>) => {
      const handler = async () => {
        try {
          await prove();
          await work();
          return new Response("{}", { status: 201 });
        } catch {
          return new Response("{}", { status: 503 });
        }
      };
      return guarded({ POST: handler } as unknown as RouteHandlers, BASE).POST(
        new Request(`http://lab.test${BASE}/note/n1/requests`, {
          method: "POST",
        }),
        { params: Promise.resolve({ path: [] }) } as never,
      );
    };
    return { committed, told, transaction, platform, send };
  }
  const SELECT = "SELECT 1";
  const SAVE = "UPDATE notes SET title = $1";

  it("a transaction that closes under way saves nothing, also when a hook swallows the refusal", async () => {
    const { committed, transaction, send } = during();
    const answer = await send(() =>
      transaction(async (sql) => {
        await sql.query(SELECT, []);
        h.closed.add(ORG);
        await sql.query(SAVE, []).catch(() => undefined);
      }),
    );
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({
      error: { code: "MAINTENANCE" },
    });
    expect(committed).toEqual([]);
  });

  it("closed after the save: the list is read once more, another product is told, and the answer is true", async () => {
    const { committed, transaction, send } = during();
    const answer = await send(async () => {
      await transaction((sql) => sql.query(SAVE, []));
      h.closed.add(ORG);
      await transaction((sql) => sql.query(SELECT, []));
      await assertMayTell(ORG);
    });
    expect(answer.status).toBe(201);
    expect(committed).toEqual([SAVE, SELECT]);
  });

  it.each([
    ["before any save", [SELECT, SELECT]],
    ["before the save of the next thing", [SAVE, SELECT, SELECT]],
    ["right after a save, with nothing read", [SAVE]],
  ])("closed %s: no other product is told", async (_when, before) => {
    const { transaction, send } = during();
    const told = vi.fn();
    const answer = await send(async () => {
      for (const text of before)
        await transaction((sql) => sql.query(text, []));
      h.closed.add(ORG);
      await assertMayTell(ORG);
      told();
    });
    expect(answer.status).toBe(503);
    expect(await answer.json()).toMatchObject({
      error: { code: "MAINTENANCE" },
    });
    expect(told).not.toHaveBeenCalled();
  });

  it.each([
    ["right after the save", [SAVE]],
    ["when the request itself may still tell what it saved", [SAVE, SELECT]],
  ])(
    "the deliverer a request starts asks for itself, %s: nobody is told, and the save keeps its answer",
    async (_when, before) => {
      const { transaction, send } = during();
      const delivered: Promise<string>[] = [];
      const onChanged = outsideRequest(() => {
        delivered.push(
          assertMayTell(ORG).then(
            () => "told",
            (error: Error) => error.name,
          ),
        );
      });
      const answer = await send(async () => {
        for (const text of before)
          await transaction((sql) => sql.query(text, []));
        h.closed.add(ORG);
        onChanged();
        await Promise.all(delivered);
      });
      expect(await Promise.all(delivered)).toEqual(["AccessUnavailableError"]);
      expect(answer.status).toBe(201);
    },
  );

  it("outside of a request it asks as well, as for the entries that wait", async () => {
    await expect(assertMayTell(ORG)).resolves.toBeUndefined();
    h.closed.add(ORG);
    await expect(assertMayTell(ORG)).rejects.toMatchObject({
      name: "AccessUnavailableError",
    });
  });

  it.each(["createRequest", "claimRequest"] as const)(
    "closed while the deciders were looked up: %s does not reach the platform",
    async (call) => {
      const { platform, told, send } = during();
      const answer = await send(async () => {
        h.closed.add(ORG);
        await platform[call]({} as never, "token");
      });
      expect(answer.status).toBe(503);
      expect(told).toEqual([]);
    },
  );

  it("a request that stands on the platform is no 'try again', although its line could not be written", async () => {
    const { committed, platform, transaction, told, send } = during();
    const answer = await send(async () => {
      await platform.createRequest({} as never, "token");
      h.closed.add(ORG);
      // As the shared handler does it: the missing line is logged.
      await transaction((sql) => sql.query(SAVE, [])).catch(() => undefined);
    });
    expect(answer.status).toBe(201);
    expect([told, committed]).toEqual([["create"], []]);
  });
});

describe("the entries that wait for a consent", () => {
  it("each one asks again, although the person who asked is looked up only once", async () => {
    const query = vi.fn(async () => []);
    const ask = async () =>
      pendingSources.checkConsentLocally?.(
        { query } as unknown as SqlExecutor,
        { organisationId: ORG, body: {} } as unknown as LocalConsentQuestion,
      );
    h.closed.add(ORG);
    await expect(ask()).rejects.toMatchObject({
      name: "AccessUnavailableError",
    });
    expect(query).not.toHaveBeenCalled();
  });
});

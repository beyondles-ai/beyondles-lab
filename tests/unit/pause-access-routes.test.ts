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
  Caller,
  LocalConsentQuestion,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import type { RouteHandlers } from "@/lib/platform-client/next/access-routes";
import {
  assertStillOpen,
  callerMayWrite,
  guarded,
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

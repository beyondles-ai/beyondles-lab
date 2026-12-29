import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The third answer of an erasing (Dev #453, contract 24z.39): a private thing of
 * which nobody can prove that it was private is neither erased nor handed over.
 * It gets a date for the nightly job, and that date must be committed.
 *
 * The package and the database are played here: what the package judges is proven
 * in its own repository, and all of it together on real rows in
 * tests/db/person-erased.db.test.ts. This file holds what `hand-over.ts` does
 * with the answers.
 */
type Answer =
  | { ok: true }
  | { ok: false; status: 409; code: string; details?: { why: string } };
type Asked = {
  id: string;
  soleUses?: readonly string[];
  products?: {
    thingsSummary: (
      product: string,
      organisationId: string,
      body: { usedBy: string[] },
    ) => Promise<{ items: { usedBy: string; othersCanUse: boolean | null }[] }>;
  } | null;
  /** Of the registry it was asked with, over all types: the hooks, and which types count as having a step outside. */
  hooks?: string[];
  outside?: string[];
  now?: Date;
};
/** The part of a registered type this file looks at. */
type Type = {
  hooks?: Record<string, unknown>;
  outsideErase?: { begin: (sql: unknown, ref: unknown) => Promise<void> };
};
type Sql = { query: (text: string, params: unknown[]) => Promise<unknown[]> };

const h = vi.hoisted(() => ({
  /** What the package answers, by id. Everything else can go. */
  says: new Map<string, string>(),
  /** Committed dates, by id. */
  nights: new Map<string, Date>(),
  gone: [] as string[],
  moved: [] as string[],
  ids: [] as string[],
  /** His sections, all in the note `around`, whose list they follow. */
  sections: [] as string[],
  asked: [] as Asked[],
  outside: false,
  statements: [] as string[],
  commits: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/maintenance", () => ({
  assertWritesOpen: async () => undefined,
  writesClosed: async () => false,
}));
vi.mock("@/lib/db", () => {
  const rows = async (text: string, params: unknown[]): Promise<unknown[]> => {
    h.statements.push(text);
    const of = (at: number) => params[at] as string[];
    const left = h.ids.filter((id) => !h.gone.includes(id));
    if (/ AS seen FROM "notes"/.test(text))
      return left
        .filter((id) => params.length < 3 || of(2).includes(id))
        .map((id) => ({ id, seen: false }));
    if (/ AS seen FROM "note_sections"/.test(text))
      return h.sections.map((id) => ({ id, seen: false }));
    if (/ AS container FROM "note_sections"/.test(text))
      return h.sections.map((id) => ({ id, container: "around" }));
    if (/"purgeAfter" > now\(\) AS coming/.test(text))
      return of(0)
        .filter((id) => h.nights.has(id))
        .map((id) => ({
          id,
          coming: h.nights.get(id)!.getTime() > Date.now(),
        }));
    if (/"purgeAfter" AS night/.test(text))
      return [{ night: h.nights.get(String(params[0])) ?? null }];
    return [];
  };
  const db = {
    $queryRawUnsafe: (text: string, ...params: unknown[]) => rows(text, params),
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const before = new Map(h.nights);
      try {
        const answer = await work(db);
        h.commits += 1;
        return answer;
      } catch (error) {
        h.nights = before;
        throw error;
      }
    },
  };
  return { db };
});
vi.mock("@/lib/access/executor", async () => {
  const { db } = await import("@/lib/db");
  const { fromPrisma } = await import("@/lib/platform-client/core/access-list");
  return {
    withAccessTx: (work: (sql: unknown) => Promise<unknown>) =>
      db.$transaction((tx) => work(fromPrisma(tx as never))),
  };
});
vi.mock(
  "@/lib/platform-client/core/access-list",
  async (original): Promise<object> => {
    const answer = (id: string): Answer => {
      const code = h.says.get(id);
      if (code === undefined) return { ok: true };
      if (code === "ERASE_LATER")
        h.nights.set(id, h.nights.get(id) ?? new Date(Date.now() + MONTH));
      if (code === "OUTSIDE_LATER") h.nights.set(id, new Date(Date.now() - 1));
      // Its 30 days are over, and another product still has to say who else can use it.
      if (code === "NOT_ANSWERED") {
        h.nights.set(id, h.nights.get(id) ?? new Date(Date.now() - 1));
        return {
          ok: false,
          status: 409,
          code: "ERASE_LATER",
          details: { why: "NOT_ANSWERED" },
        };
      }
      return {
        ok: false,
        status: 409,
        code: code === "OUTSIDE_LATER" ? "ERASE_LATER" : code,
      };
    };
    const real =
      await original<typeof import("@/lib/platform-client/core/access-list")>();
    return {
      ...real,
      fromPrisma: (tx: {
        $queryRawUnsafe: (text: string, ...rest: unknown[]) => Promise<unknown>;
      }) => ({
        query: (text: string, params: unknown[]) =>
          tx.$queryRawUnsafe(text, ...params),
      }),
      hasOutsideErase: () => h.outside,
      writeAccess: async (
        _sql: unknown,
        _registry: unknown,
        input: { ref: { id: string }; op: string } & Asked,
      ) => {
        if (input.op !== "purge") {
          h.moved.push(input.ref.id);
          return { ok: true };
        }
        h.asked.push({ id: input.ref.id, soleUses: input.soleUses });
        const said = answer(input.ref.id);
        if (said.ok) h.gone.push(input.ref.id);
        return said;
      },
      eraseThing: async (
        input: { ref: { id: string }; registry: { types: object } } & Asked & {
            transaction: (
              work: (sql: Sql) => Promise<unknown>,
            ) => Promise<unknown>;
          },
      ) => {
        const types = Object.entries(input.registry.types) as [string, Type][];
        h.asked.push({
          id: input.ref.id,
          products: input.products,
          now: input.now,
          hooks: [
            ...new Set(
              types.flatMap(([, { hooks = {} }]) =>
                ["onHidden", "onPurge"].filter((name) => hooks[name]),
              ),
            ),
          ],
          outside: types
            .filter(([, { outsideErase }]) => outsideErase !== undefined)
            .map(([name]) => name),
        });
        const said = (await input.transaction(async () =>
          answer(input.ref.id),
        )) as Answer;
        if (said.ok) h.gone.push(input.ref.id);
        return said;
      },
    };
  },
);

const MONTH = 30 * 86_400_000;

import {
  dateWhatWaits,
  eraseNeverShared,
  eraseOutsideFirst,
  settleInBatches,
} from "@/lib/access/hand-over";
import { db } from "@/lib/db";
import { fromPrisma } from "@/lib/platform-client/core/access-list";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TO = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const whose = { organisationId: ORG, type: "note" as const, userId: PERSON };
const log = () => undefined;
const settle = (
  soleUses?: readonly string[],
  forgetFirst?: (
    going: readonly { type: string; id: string }[],
  ) => Promise<string | null>,
) =>
  settleInBatches({
    forgetFirst,
    organisationId: ORG,
    userId: PERSON,
    toUserId: TO,
    types: ["note"],
    soleUses,
    until: Date.now() + 60_000,
    log,
  });

beforeEach(() => {
  h.says.clear();
  h.nights = new Map();
  h.gone.length = 0;
  h.moved.length = 0;
  h.ids = [];
  h.sections = [];
  h.asked.length = 0;
  h.outside = false;
  h.statements.length = 0;
  h.commits = 0;
});

describe("what waits for its night", () => {
  it("in small steps: the date is committed, the others go, nothing is handed over, and the answer says what waits", async () => {
    h.ids = ["a", "doubt", "b"];
    h.says.set("doubt", "ERASE_LATER");
    const answer = await settle([]);
    expect(h.gone).toEqual(["a", "b"]);
    expect(h.moved).toEqual([]);
    expect(h.nights.get("doubt")).toBeInstanceOf(Date);
    expect(answer.settled).toEqual([
      { type: "note", erased: 2, handedOver: 0 },
    ]);
    // A caller that knows nothing of `waits` must not read this as done.
    expect(answer.open).toBe("ERASE_LATER");
    expect([...answer.waits]).toEqual([["note/doubt", h.nights.get("doubt")]]);
  });

  it("the next run takes what has no date first, or it would never reach the others", async () => {
    // More than one step (25 things each): the first ones wait since an earlier run.
    const dated = Array.from({ length: 25 }, (_, at) => `dated-${at}`);
    const others = Array.from({ length: 25 }, (_, at) => `other-${at}`);
    h.ids = [...dated, ...others];
    for (const id of dated) {
      h.nights.set(id, new Date(Date.now() + MONTH));
      h.says.set(id, "ERASE_LATER");
    }
    await settle([]);
    expect(h.asked.slice(0, 25).map(({ id }) => id)).toEqual(others);
    expect(h.gone).toEqual(others);
  });

  it("before the transaction of the deletion: only the date is kept, everything else is taken back", async () => {
    h.ids = ["a", "doubt"];
    h.says.set("doubt", "ERASE_LATER");
    const { waits } = await dateWhatWaits(whose, ["note"], []);
    expect([...waits]).toEqual([["note/doubt", h.nights.get("doubt")]]);
    expect(h.commits).toBe(1);
    const points = h.statements.filter((text) => /SAVEPOINT/.test(text));
    expect(points).toEqual([
      // `a` could go: that was only a question.
      "SAVEPOINT person_erased",
      "ROLLBACK TO SAVEPOINT person_erased",
      "RELEASE SAVEPOINT person_erased",
      // The question about the other one is taken back as well. What gives it the date stays.
      "SAVEPOINT person_erased",
      "ROLLBACK TO SAVEPOINT person_erased",
      "RELEASE SAVEPOINT person_erased",
    ]);
  });

  /**
   * A question is taken back, and what a hook did outside of the database is not. So only what
   * really happens may run one.
   */
  it("a question is asked with a registry that runs nothing; only the date is given with the real one", async () => {
    h.ids = ["a", "doubt", "stays"];
    h.says.set("doubt", "ERASE_LATER");
    h.says.set("stays", "MUST_KEEP");
    await dateWhatWaits(whose, ["note"], []);
    const all = ["note", "note_section"];
    expect(
      h.asked.map(({ id, hooks, outside }) => [id, hooks, outside]),
    ).toEqual([
      // With a step outside for every type the package only checks: not one row goes, not even for a moment.
      ["a", [], all],
      ["doubt", [], all],
      ["doubt", ["onHidden", "onPurge"], []],
      ["stays", [], all],
    ]);
  });

  it("nothing is in doubt: nothing waits, and only what the package would erase is said to go", async () => {
    h.ids = ["a", "b"];
    h.says.set("b", "MUST_KEEP");
    const { waits, going } = await dateWhatWaits(whose, ["note"], []);
    expect(waits.size).toBe(0);
    expect(going).toEqual([{ type: "note", id: "a", organisationId: ORG }]);
  });

  it("what the package refuses for a reason keeps that reason in small steps", async () => {
    h.ids = ["a"];
    h.says.set("a", "RETENTION_MISSING");
    expect((await settle([])).open).toBe("RETENTION_MISSING");
  });

  it("inside the transaction of the deletion it throws by a name of its own, because the date is lost with it", async () => {
    h.ids = ["doubt"];
    h.says.set("doubt", "ERASE_LATER");
    await expect(
      eraseNeverShared(fromPrisma(db), whose, []),
    ).rejects.toMatchObject({ name: "WaitsForTheNightError" });
    expect(h.moved).toEqual([]);
  });

  it("with a step outside: a date to come is doubt and waits, a date that has passed means the outside is not done", async () => {
    h.outside = true;
    h.ids = ["a", "doubt", "down"];
    h.says.set("doubt", "ERASE_LATER");
    h.says.set("down", "OUTSIDE_LATER");
    const answer = await eraseOutsideFirst(whose, { soleUses: [], log });
    expect(answer.erased).toBe(1);
    expect(answer.open).toEqual(["ERASE_LATER", "ERASE_LATER"]);
    expect([...answer.waits.keys()]).toEqual(["note/doubt"]);
  });

  it("with a step outside: what another product still has to say waits also after its date", async () => {
    h.outside = true;
    h.ids = ["silent", "a"];
    h.says.set("silent", "NOT_ANSWERED");
    const answer = await eraseOutsideFirst(whose, { soleUses: [], log });
    expect(answer.erased).toBe(1);
    expect(answer.open).toEqual(["ERASE_LATER"]);
    expect([...answer.waits.keys()]).toEqual(["note/silent"]);
    expect(h.moved).toEqual([]);
  });

  it("what has waited longest without an answer does not stand in front of what nobody has looked at", async () => {
    h.ids = [
      ...Array.from({ length: 25 }, (_, at) => `silent-${at}`),
      "new-1",
      "new-2",
    ];
    for (const id of h.ids.slice(0, 25)) {
      h.says.set(id, "NOT_ANSWERED");
      h.nights.set(id, new Date(Date.now() - 1));
    }
    await dateWhatWaits(whose, ["note"], [], Date.now() - 1);
    // One batch of 25: both new ones are in it.
    const asked = new Set(h.asked.map(({ id }) => id));
    expect(asked.size).toBe(25);
    expect([...asked]).toEqual(expect.arrayContaining(["new-1", "new-2"]));
  });
});

describe("somebody with very many things", () => {
  const many = (count: number, name: string) =>
    Array.from({ length: count }, (_, at) => `${name}-${at}`);

  it.each([false, true])(
    "what goes is forgotten batch by batch, each just before it is erased (step outside: %s)",
    async (outside) => {
      h.outside = outside;
      h.ids = [...many(24, "a"), "doubt", ...many(10, "b")];
      h.says.set("doubt", "ERASE_LATER");
      const seen: { going: string[]; gone: number }[] = [];
      const forgetFirst = async (going: readonly { id: string }[]) => {
        seen.push({ going: going.map(({ id }) => id), gone: h.gone.length });
        return null;
      };
      if (outside)
        await eraseOutsideFirst(whose, {
          soleUses: [],
          log,
          toUserId: TO,
          forgetFirst,
        });
      else await settle([], forgetFirst);
      expect(seen).toEqual([
        { going: many(24, "a"), gone: 0 },
        { going: many(10, "b"), gone: 24 },
      ]);
      expect(h.gone).toEqual([...many(24, "a"), ...many(10, "b")]);
    },
  );

  it.each([false, true])(
    "one batch cannot be forgotten: nothing of it is erased, the run ends with the reason, and its date stays (step outside: %s)",
    async (outside) => {
      h.outside = outside;
      h.ids = [...many(25, "a"), "doubt", ...many(10, "b")];
      h.says.set("doubt", "ERASE_LATER");
      const forgetFirst = async () =>
        h.gone.length === 0 ? null : "NOT_FORGOTTEN";
      const { open } = outside
        ? await eraseOutsideFirst(whose, { soleUses: [], log, forgetFirst })
        : await settle([], forgetFirst);
      expect([open].flat()).toEqual(["NOT_FORGOTTEN"]);
      expect(h.gone).toEqual(many(25, "a"));
      expect(h.nights.get("doubt")).toBeInstanceOf(Date);
    },
  );

  it("the dates alone, and the time is up: one batch, and the next run begins with those that have none", async () => {
    h.ids = many(60, "n");
    for (const id of h.ids) h.says.set(id, "ERASE_LATER");
    const run = () => dateWhatWaits(whose, ["note"], [], Date.now() - 1);
    expect([...(await run()).waits.keys()]).toEqual(
      many(25, "n").map((id) => `note/${id}`),
    );
    expect(h.commits).toBe(1);
    await run();
    await run();
    expect(h.nights.size).toBe(60);
  });
});

describe("a question that goes wrong", () => {
  it("a type that says too little: the types after it get their dates, and then the reason is thrown", async () => {
    h.sections = ["s1"];
    h.ids = ["doubt"];
    h.says.set("around", "FACTS_MISSING");
    h.says.set("doubt", "ERASE_LATER");
    await expect(
      dateWhatWaits(whose, ["note_section", "note"], []),
    ).rejects.toMatchObject({ name: "RefusedError", code: "FACTS_MISSING" });
    expect(h.nights.get("doubt")).toBeInstanceOf(Date);
  });

  it("both questions about one thing hold the same moment, or a date that passes between them would erase it", async () => {
    h.ids = ["doubt"];
    h.says.set("doubt", "ERASE_LATER");
    await dateWhatWaits(whose, ["note"], []);
    const moments = h.asked.map(({ now }) => now);
    expect(moments).toHaveLength(2);
    expect(moments[0]).toBeInstanceOf(Date);
    expect(moments[1]).toBe(moments[0]);
  });
});

describe("what other products said is passed on as it is", () => {
  const CAPS = ["cap:his", "cap:gone", "cap:shared", "cap:new"];
  const SAID = ["cap:his", "unknown:cap:gone", "others:cap:shared"];
  /** What the package hears when it asks once more, for the one thing. */
  const heard = async () => {
    const answer = await h.asked[0]?.products?.thingsSummary("horaizon", ORG, {
      usedBy: CAPS,
    });
    return answer?.items.map(({ usedBy, othersCanUse }) => [
      usedBy,
      othersCanUse,
    ]);
  };

  it("one the other product does not know is left out; one that is not in the list is no answer, or its thing would be erased", async () => {
    h.outside = true;
    h.ids = ["a"];
    await eraseOutsideFirst(whose, { soleUses: SAID, log });
    expect(await heard()).toEqual([
      ["cap:his", false],
      ["cap:shared", true],
      ["cap:new", null],
    ]);
  });

  it("the write gets the same list", async () => {
    h.ids = ["a"];
    await settle(SAID);
    expect(h.asked[0]?.soleUses).toEqual(SAID);
  });

  it("nobody could be asked: that is said too, not that others use it", async () => {
    h.ids = ["a"];
    await settle(undefined);
    expect(h.asked).toEqual([{ id: "a", soleUses: undefined }]);

    h.asked.length = 0;
    h.gone.length = 0;
    h.outside = true;
    await eraseOutsideFirst(whose, { log });
    expect(h.asked[0]?.products ?? null).toBeNull();
  });
});

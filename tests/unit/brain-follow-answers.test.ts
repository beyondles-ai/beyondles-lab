import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What the answers of The Brain mean to the runner behind the marks (Dev #453).
 * The runner, the client and the token helper are the real ones; the network is
 * a fake `fetch`, and the database is one mark in memory that understands the
 * statements of the runner. The same on real rows:
 * tests/db/brain-mark-reason.db.test.ts.
 */
const h = vi.hoisted(() => {
  const state = {
    /** `undefined` = the row is gone, "unread" = the database did not answer. */
    row: "trash" as "trash" | "live" | "gone" | "unread",
    /** Only this read of the row fails, counted from 1. 0 = none. */
    failRead: 0,
    reads: 0,
    mark: null as null | Record<string, unknown>,
    taken: false,
    /** Whose the thing is now; `null` = nobody's. */
    owner: "" as string | null,
    noted: null as null | {
      never: boolean;
      stuck: boolean;
      delayMs: number;
      code: unknown;
      narrow: unknown;
    },
    finished: false,
    /** The owner started or confirmed the 30 days (`purgeAfter`). */
    confirmed: false,
    /** The thing lies inside another one and has no owner of its own: `owner` is that of the one around it. */
    inside: false,
    /** It lies inside a thing of this person and keeps its own owner or place. */
    around: null as string | null,
    /** The thing belongs to the company (`managedBy`), not to a person. */
    place: null as string | null,
  };
  const query = async (text: string, params: readonly unknown[] = []): Promise<unknown[]> => {
    if (text.includes("WITH picked")) {
      if (state.taken || state.mark === null) return [];
      state.taken = true;
      return [state.mark];
    }
    if (text.includes("SET attempts = attempts + 1")) {
      // Somebody marked the thing again meanwhile: nothing is noted.
      if (params[4] !== state.mark!.generation) return [];
      const next = /next_try_at = ([\s\S]*?), parked_reason/.exec(text)![1];
      const intervals = [...next.matchAll(/interval '(-?\d+) milliseconds'/g)];
      const never = next.includes("'9999-01-01'");
      // Never by itself: the mark is parked and no run takes it up again.
      const stuck = next.includes("'9998-01-01'");
      state.noted = {
        never,
        stuck,
        delayMs: never || stuck ? Number.POSITIVE_INFINITY : Number(intervals.at(-1)![1]),
        code: params[5],
        narrow: params[6],
      };
      state.mark!.parked_reason = params[5];
      return [{}];
    }
    if (text.startsWith("DELETE FROM brain_marks")) {
      state.finished = true;
      return [{}];
    }
    if (text.startsWith("SELECT count(*)")) {
      const stays = !state.finished;
      const never = state.noted?.never === true;
      const code = state.noted?.code ?? null;
      const parked = !never && code !== null && code !== "OWNER_NEXT";
      return [
        {
          waiting: Number(stays && !never && !parked),
          parked: Number(stays && parked),
          kept: Number(stays && never),
          ...(text.includes("AS unsettled")
            ? { unsettled: Number(stays && state.noted?.stuck === true) }
            : {}),
        },
      ];
    }
    if (text.includes("SET leased_until")) return text.includes("RETURNING 1") ? [{}] : [state.mark];
    return [];
  };
  return { state, query };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  db: { $queryRawUnsafe: (text: string, ...params: unknown[]) => h.query(text, params) },
}));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: unknown) => Promise<unknown>) => work({ query: h.query }),
}));
vi.mock("@/lib/access/jobs-wait", () => ({
  jobMayRun: async () => true,
  closedOrganisationIds: async () => [],
}));
vi.mock("@/lib/access/brain-target", () => ({
  brainTargetOf: () => ({ visibility: "private", ownerUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
  brainTargetOfAll: () => null,
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<typeof import("@/lib/platform-client/core/access-list")>()),
  loadThing: async () => {
    h.state.reads += 1;
    if (h.state.row === "unread" || h.state.reads === h.state.failRead) throw new Error("no database");
    if (h.state.row === "gone") return null;
    return {
      thing: {
        ownerUserId: h.state.inside || h.state.place ? null : h.state.owner,
        managedBy: h.state.place,
        deletedAt: h.state.row === "trash" ? new Date() : null,
        purgeAfter: h.state.confirmed ? new Date() : null,
        deletedBy: h.state.row === "trash" ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" : null,
      },
      parent: h.state.inside
        ? { ownerUserId: h.state.owner, managedBy: null }
        : h.state.around
          ? { ownerUserId: h.state.around, managedBy: null }
          : null,
    };
  },
}));
const follower = vi.hoisted(() => ({
  entries: [] as { sourceRef: string; kind: "fact"; content: string }[],
}));
vi.mock("@/lib/access/hooks", async () => {
  const { brainHooks } = await import("@/lib/access/brain-marks");
  const brainFollowers = {
    note: {
      addressesOf: async (_sql: unknown, { id }: { id: string }) => [`note:${id}`],
      entriesOf: async () => follower.entries,
    },
    note_section: { addressesOf: async () => [] },
  };
  return { brainFollowers, memoryHooks: brainHooks(brainFollowers) };
});

const { followMarks, brainFollowJob } = await import("@/lib/access/brain-follow");
const { brainMarkStates } = await import("@/lib/access/brain-marks");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PERSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWNER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ADDRESS = `note:${NOTE}`;

type Answer = { status: number; body: unknown };
const said = (data: Record<string, unknown> = {}): Answer => ({
  status: 200,
  body: { success: true, data: { deleted: 1, ...data } },
});

/** A write that is done, as the client accepts it. */
const stored = (more: Record<string, unknown> = {}): Answer => ({
  status: 200,
  body: {
    success: true,
    data: {
      id: "1",
      brainId: "b",
      brainKind: "personal",
      status: "created",
      reviewState: "confirmed",
      ...more,
    },
  },
});

type Call = { path: string; body: Record<string, unknown> };
let calls: Call[] = [];
let answers: (call: Call) => Answer | null = () => null;
const forgets = () => calls.filter((call) => call.path === "forget").map((call) => call.body);
const reasons = () => forgets().map((body) => body.reason);

function marked(
  reason: string,
  more: { attempts?: number; sourceRefs?: string[]; parked?: string } = {},
) {
  h.state.mark = {
    parked_reason: more.parked ?? null,
    organisation_id: ORG,
    object_type: "note",
    object_id: NOTE,
    source_refs: more.sourceRefs ?? [ADDRESS],
    generation: "1",
    attempts: more.attempts ?? 0,
    forget_reason: reason,
  };
}

beforeEach(() => {
  Object.assign(h.state, { row: "trash", failRead: 0, reads: 0, mark: null, taken: false, owner: OWNER, noted: null, finished: false, confirmed: false, inside: false, around: null, place: null });
  follower.entries = [];
  calls = [];
  answers = () => null;
  resetBrainClientForTests();
  vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
  vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
  vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
  vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/on-behalf/token"))
        return Response.json({
          success: true,
          data: { token: "obo", expiresAt: new Date(Date.now() + 300_000).toISOString() },
        });
      const call: Call = {
        path: String(input).split("/").at(-1)!,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      calls.push(call);
      const answer = answers(call) ?? (call.path === "forget" ? said() : stored());
      return Response.json(answer.body, { status: answer.status });
    }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The run right after a click: it still knows who clicked. */
const clicked = () => followMarks({ deciders: new Map([[`note\n${NOTE}`, PERSON]]) });

describe("erased for good: The Brain is always told that the source is gone", () => {
  it.each([
    ["nothing left to delete", { deleted: 0 }],
    ["all deleted", { deleted: 1, kept: 0 }],
  ])("also when the first answer is clean (%s)", async (_name, data) => {
    h.state.row = "gone";
    marked("owner_deleted");
    answers = (call) => (call.body.reason === "owner_deleted" ? said(data) : null);
    await clicked();
    expect(reasons()).toEqual(["owner_deleted", "source_forbids"]);
    expect(forgets()[1]).not.toHaveProperty("decidedByUserId");
    expect(h.state.finished).toBe(true);
  });

  it("a thing that lies in the trash is asked for once", async () => {
    marked("owner_deleted");
    await clicked();
    expect(reasons()).toEqual(["owner_deleted"]);
    expect(h.state.finished).toBe(true);
  });

  it("a row nobody could read is not taken for gone", async () => {
    h.state.row = "unread";
    marked("owner_deleted");
    answers = () => said({ deleted: 0, kept: 1 });
    await clicked();
    expect(reasons()).toEqual(["owner_deleted"]);
  });

  it.each([
    ["clean", { deleted: 1 }],
    ["kept", { deleted: 0, kept: 1 }],
  ])(
    "a row nobody could read leaves the mark open after a %s answer: the next run says it is gone",
    async (_name, data) => {
      // Gone for good. The first read is for what is written again, the second asks why.
      Object.assign(h.state, { row: "gone", failRead: 2 });
      marked("owner_deleted");
      answers = () => said(data);
      expect(await clicked()).toMatchObject({ done: 0, waiting: 1, failed: 1 });
      expect(h.state.finished).toBe(false);
      expect(h.state.noted).toMatchObject({ never: false, code: null });
      expect(vi.mocked(console.error).mock.calls.join()).toContain("read failed");

      // The night: the database answers again, and nobody knows who clicked.
      Object.assign(h.state, { failRead: 0, taken: false });
      calls = [];
      answers = () => null;
      await followMarks();
      expect(reasons()).toEqual(["source_forbids"]);
      expect(h.state.finished).toBe(true);
    },
  );

  it("while The Brain could not check, the second word waits for the next run", async () => {
    h.state.row = "gone";
    marked("owner_deleted");
    answers = () => said({ deleted: 0, kept: 1, warnings: ["WAITING_FOR_PLATFORM"] });
    await clicked();
    expect(reasons()).toEqual(["owner_deleted"]);
    expect(h.state.noted).toMatchObject({ code: null, delayMs: 3_600_000 });
    expect(h.state.finished).toBe(false);
  });
});

describe("kept is an answer to a person who deletes, never a finished deletion", () => {
  const notAllowed = { deleted: 0, kept: 1, warnings: ["NOT_ALLOWED_TO_DELETE"] };

  it.each([
    ["NOT_ALLOWED_TO_DELETE", notAllowed],
    ["NOT_ALLOWED_TO_DELETE", { deleted: 0, warnings: ["NOT_ALLOWED_TO_DELETE"] }],
  ])("the mark stays with %s and is never sent again", async (code, data) => {
    marked("owner_deleted");
    answers = () => said(data);
    const outcome = await clicked();
    expect(h.state.finished).toBe(false);
    expect(h.state.noted).toMatchObject({ never: true, code });
    // Neither done nor a try that went wrong, and nobody has to look.
    expect(outcome).toEqual({ done: 0, waiting: 0, parked: 0, failed: 0, kept: 1 });
  });

  it("leaves the night complete", async () => {
    marked("owner_deleted");
    answers = () => said(notAllowed);
    await clicked();
    h.state.taken = true;
    expect(await brainFollowJob(new Date())).not.toHaveProperty("complete");
  });

  it("an answer that finished after the switch is still done", async () => {
    marked("owner_deleted");
    answers = () => said({ deleted: 1, warnings: ["finished_after_switch"] });
    expect(await clicked()).toEqual({ done: 1, waiting: 0, parked: 0, failed: 0 });
  });

  it("erased for good, the second word ends what the person could not", async () => {
    h.state.row = "gone";
    marked("owner_deleted");
    answers = (call) => (call.body.reason === "owner_deleted" ? said(notAllowed) : null);
    await clicked();
    expect(reasons()).toEqual(["owner_deleted", "source_forbids"]);
    expect(h.state.finished).toBe(true);
  });

  it("kept although no person decided stays a finding for the night", async () => {
    marked("source_forbids");
    answers = () => said(notAllowed);
    expect(await followMarks()).toMatchObject({ parked: 1, failed: 1 });
    expect(h.state.noted).toMatchObject({ never: false, code: "KEPT" });
  });

  it("an address that only waits is not buried under one that was kept", async () => {
    marked("owner_deleted", { sourceRefs: [ADDRESS, `${ADDRESS}#old`] });
    answers = (call) =>
      said(
        call.body.sourceRef === ADDRESS
          ? notAllowed
          : { deleted: 0, warnings: ["WAITING_FOR_PLATFORM"] },
      );
    await clicked();
    expect(h.state.noted).toMatchObject({ never: false, code: null, delayMs: 3_600_000 });
  });

  it("a page can tell the person", async () => {
    const rows = [
      { id: "1", code: "NOT_ALLOWED_TO_DELETE", narrow: null, kept: true },
      { id: "2", code: "KEPT", narrow: null, kept: false },
      { id: "3", code: null, narrow: null, kept: false },
    ];
    const states = await brainMarkStates(
      { query: async <R>() => rows as R[] },
      ORG,
      "note",
      ["1", "2", "3"],
    );
    expect([...states].map(([id, { state, code }]) => [id, state, code])).toEqual([
      ["1", "kept", "NOT_ALLOWED_TO_DELETE"],
      ["2", "parked", "KEPT"],
      ["3", "waiting", null],
    ]);
  });
});

/**
 * A mark is done only when The Brain serves the knowledge of an address to
 * nobody the rules of the Lab exclude. `released` alone and `kept` without a
 * warning are not that: the owner's name tries next, then somebody has to look.
 */
describe("released or kept is not done", () => {
  const HOUR = 3_600_000;
  const released = { deleted: 0, kept: 0, released: 1 };
  const bare = { deleted: 0, kept: 1, released: 0 };
  const mixed = { deleted: 1, kept: 0, released: 1 };
  const open = { done: 0, waiting: 1, parked: 0, failed: 0 };
  const next = { never: false, stuck: false, code: "OWNER_NEXT", delayMs: HOUR };
  const deciders = () => forgets().map((body) => body.decidedByUserId);
  /** The mark as the run before left it, in the trash of the Lab. */
  const ownerTurn = () => marked("owner_deleted", { parked: "OWNER_NEXT" });

  it.each([
    ["released only", released],
    ["kept without a warning", bare],
    ["deleted and released", mixed],
  ])("%s: the mark stays open for the owner's name", async (_name, data) => {
    marked("owner_deleted");
    answers = () => said(data);
    expect(await clicked()).toEqual(open);
    expect(h.state.finished).toBe(false);
    expect(h.state.noted).toMatchObject(next);
    // Only in the trash: nothing erases it for good by itself.
    expect(reasons()).toEqual(["owner_deleted"]);
  });

  it("the next try is made in the owner's name, and ends it when the owner can", async () => {
    marked("owner_deleted");
    answers = () => said(released);
    await clicked();
    h.state.taken = false;
    calls = [];
    answers = () => null;
    // The night: nobody knows who clicked.
    expect(await followMarks()).toMatchObject({ done: 1 });
    expect(reasons()).toEqual(["owner_deleted"]);
    expect(deciders()).toEqual([OWNER]);
  });

  it.each([
    ["RELEASED", released],
    ["KEPT", bare],
    ["KEPT", { deleted: 1, kept: 1 }],
    ["NOT_ALLOWED_TO_DELETE", { deleted: 0, kept: 1, warnings: ["NOT_ALLOWED_TO_DELETE"] }],
  ])("the owner answered %s: parked, counted and not sent again by itself", async (code, data) => {
    ownerTurn();
    answers = () => said(data);
    expect(await brainFollowJob(new Date())).toEqual({
      counts: { done: 0, waiting: 0, parked: 1, failed: 0, unsettled: 1 },
      complete: false,
      reason: "marks_waiting",
    });
    expect(h.state.noted).toMatchObject({ stuck: true, never: false, code });
    expect(reasons()).toEqual(["owner_deleted"]);
  });

  it("without an owner nothing more is sent by itself", async () => {
    h.state.owner = null;
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 0, parked: 1, unsettled: 1 });
    expect(h.state.noted).toMatchObject({ stuck: true, code: "NO_OWNER" });
    expect(calls).toEqual([]);
  });

  it("an owner's try nobody answered is tried again in the owner's name", async () => {
    ownerTurn();
    answers = () => ({ status: 500, body: { success: false, error: { code: "X", message: "X" } } });
    await followMarks();
    expect(h.state.noted).toMatchObject({ stuck: false, code: "OWNER_NEXT" });
  });

  it("an owner's turn with a row nobody could read sends nothing", async () => {
    h.state.row = "unread";
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 0, waiting: 1, failed: 1 });
    expect(calls).toEqual([]);
    expect(h.state.noted).toMatchObject({ code: "OWNER_NEXT" });
  });

  it("released with no person's word stays a finding for the night", async () => {
    marked("source_forbids");
    answers = () => said(released);
    expect(await followMarks()).toMatchObject({ done: 0, parked: 1, failed: 1 });
    expect(h.state.noted).toMatchObject({ code: "KEPT", delayMs: 20 * HOUR });
  });

  it("erased for good, the second word goes out at once and ends it", async () => {
    h.state.row = "gone";
    marked("owner_deleted");
    answers = (call) => (call.body.reason === "owner_deleted" ? said(released) : null);
    await clicked();
    expect(reasons()).toEqual(["owner_deleted", "source_forbids"]);
    expect(h.state.finished).toBe(true);
  });

  it.each([0, 1])("an erasure that is not complete (kept %i) is not done", async (kept) => {
    marked("owner_deleted");
    answers = () => said({ deleted: 1, kept, warnings: ["ERASURE_INCOMPLETE"] });
    await clicked();
    expect(h.state.finished).toBe(false);
    expect(h.state.noted).toMatchObject({ never: false, stuck: false });
  });

  it.each([ADDRESS, `${ADDRESS}#old`])(
    "an address that only waits is not buried under one the owner could not end (%s)",
    async (keptAt) => {
      marked("owner_deleted", { parked: "OWNER_NEXT", sourceRefs: [ADDRESS, `${ADDRESS}#old`] });
      answers = (call) =>
        said(call.body.sourceRef === keptAt ? bare : { deleted: 0, warnings: ["WAITING_FOR_PLATFORM"] });
      await followMarks();
      expect(h.state.noted).toMatchObject({ stuck: false, code: "OWNER_NEXT", delayMs: HOUR });
    },
  );

  it("after the owner confirmed a member's trash, every later run asks in the owner's name", async () => {
    // The night, or the next try: who clicked is not known any more, the row names the member.
    marked("owner_deleted", { attempts: 1 });
    h.state.confirmed = true;
    answers = (call) => (call.body.decidedByUserId === OWNER ? null : said({ deleted: 0, kept: 1, warnings: ["NOT_ALLOWED_TO_DELETE"] }));
    await followMarks();
    expect(forgets().map((body) => body.decidedByUserId)).toEqual([OWNER]);
    expect(h.state.finished).toBe(true);
  });

  it("the owner confirms while the member's try is running: the next try is the owner's", async () => {
    marked("owner_deleted");
    answers = (call) => {
      if (call.body.decidedByUserId === OWNER) return null;
      // The click lands while The Brain still thinks: a date on the row, a new mark.
      h.state.confirmed = true;
      h.state.mark = { ...h.state.mark!, generation: "2" };
      return said({ deleted: 0, kept: 1, warnings: ["NOT_ALLOWED_TO_DELETE"] });
    };
    await clicked();
    expect(forgets().map((body) => body.decidedByUserId)).toEqual([PERSON, OWNER]);
    expect(h.state.noted).toBeNull();
    expect(h.state.finished).toBe(true);
  });

  it("a confirmed thing of a place, with no owner, is never turned into source_forbids", async () => {
    marked("owner_deleted", { attempts: 1 });
    Object.assign(h.state, { confirmed: true, owner: null });
    await followMarks();
    expect(forgets()).toEqual([
      expect.objectContaining({ reason: "owner_deleted", decidedByUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
    ]);
  });

  it("a thing inside another one: the owner's turn names the owner of the one around it", async () => {
    h.state.inside = true;
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 1 });
    expect(deciders()).toEqual([OWNER]);
  });

  it("a confirmed trash of a thing inside another one is asked in the name of that owner", async () => {
    marked("owner_deleted", { attempts: 1 });
    Object.assign(h.state, { confirmed: true, inside: true });
    await followMarks();
    expect(deciders()).toEqual([OWNER]);
    expect(h.state.finished).toBe(true);
  });

  it("inside a thing that nobody owns, nothing more is sent by itself", async () => {
    Object.assign(h.state, { owner: null, inside: true });
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 0, parked: 1, unsettled: 1 });
    expect(h.state.noted).toMatchObject({ stuck: true, code: "NO_OWNER" });
    expect(calls).toEqual([]);
  });

  it("a thing with its own owner inside somebody else's: its own owner is named", async () => {
    h.state.around = PERSON;
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 1 });
    expect(deciders()).toEqual([OWNER]);
  });

  it("a thing of the company inside a person's thing does not become that person's", async () => {
    Object.assign(h.state, { place: "group:marketing", around: OWNER });
    ownerTurn();
    expect(await followMarks()).toMatchObject({ done: 0, parked: 1, unsettled: 1 });
    expect(h.state.noted).toMatchObject({ stuck: true, code: "NO_OWNER" });
    expect(calls).toEqual([]);
  });

  it("nothing there at all is done", async () => {
    marked("owner_deleted");
    answers = () => said({ deleted: 0, kept: 0, released: 0 });
    expect(await clicked()).toMatchObject({ done: 1 });
  });

  it("a page shows the open turn as waiting", async () => {
    const rows = [{ id: "1", code: "OWNER_NEXT", narrow: null, kept: false }];
    const states = await brainMarkStates({ query: async <R>() => rows as R[] }, ORG, "note", ["1"]);
    expect(states.get("1")).toMatchObject({ state: "waiting" });
  });
});

describe("a reader who is not confirmed yet", () => {
  it("leaves the night complete", async () => {
    h.state.row = "live";
    follower.entries = [{ sourceRef: ADDRESS, kind: "fact", content: "text" }];
    marked("source_forbids");
    answers = (call) =>
      call.path === "remember"
        ? stored({ warnings: ["READER_NOT_CONFIRMED:user:dddddddd-dddd-4ddd-8ddd-dddddddddddd"] })
        : null;
    expect(await brainFollowJob(new Date())).toEqual({
      counts: { done: 0, waiting: 1, parked: 0, failed: 0 },
    });
  });
});

/** Like a reader who is not confirmed: nothing irreversible, asked again later. */
describe.each(["STORE_MIGRATING", "STORE_MODE_UNKNOWN"])("%s is waited for", (word) => {
  const QUARTER = 900_000;
  const waits = { never: false, code: null, delayMs: QUARTER };
  const quiet = { done: 0, waiting: 1, parked: 0, failed: 0, held: 1 };
  const refused = (status: number): Answer => ({
    status,
    body: { success: false, error: { code: word, message: word } },
  });
  /** A thing that stays and whose text is written again: one forget, then the write. */
  const writing = (more: { attempts?: number } = {}) => {
    h.state.row = "live";
    follower.entries = [{ sourceRef: ADDRESS, kind: "fact", content: "text" }];
    marked("source_forbids", more);
  };
  const remembers = (answer: Answer) => (call: Call) => (call.path === "remember" ? answer : null);
  const warned = () => stored({ warnings: [word] });

  it.each([
    ["the first time", 0, QUARTER],
    ["later", 1, 3_600_000],
  ])("said with a write, %s", async (_name, attempts, delayMs) => {
    writing({ attempts });
    answers = remembers(warned());
    const outcome = await followMarks();
    expect(vi.mocked(console.error).mock.calls.join()).toContain(`code=${word}`);
    expect(outcome).toEqual(quiet);
    expect(h.state.noted).toMatchObject({ ...waits, delayMs });
  });

  it("the night that finds it is not complete: it says that marks wait", async () => {
    writing();
    answers = (call) => (call.path === "forget" ? refused(503) : null);
    expect(await brainFollowJob(new Date())).toEqual({
      counts: quiet,
      complete: false,
      reason: "marks_waiting",
    });
  });

  it("said with a write for seven days, somebody has to look", async () => {
    writing({ attempts: 7 * 24 });
    answers = remembers(warned());
    expect(await followMarks()).toMatchObject({ parked: 1, failed: 1 });
    expect(h.state.noted).toMatchObject({ code: word });
  });

  it.each(["owner_deleted", "source_forbids"])(
    "said with a forget (%s): nothing is parked and nothing is written",
    async (reason) => {
      writing();
      marked(reason, { sourceRefs: [ADDRESS, `${ADDRESS}#old`] });
      h.state.row = reason === "owner_deleted" ? "trash" : "live";
      if (reason === "owner_deleted") follower.entries = [];
      answers = (call) =>
        call.body.sourceRef === `${ADDRESS}#old`
          ? said({ deleted: 0, kept: 1, warnings: [word] })
          : null;
      expect(await clicked()).toEqual(quiet);
      expect(h.state.noted).toMatchObject(waits);
      expect(calls.map((call) => call.path)).not.toContain("remember");
      expect(h.state.finished).toBe(false);
    },
  );

  it.each(["forget", "remember"])("as a 503 on %s", async (path) => {
    writing();
    answers = (call) => (call.path === path ? refused(503) : null);
    expect(await followMarks()).toEqual(quiet);
    expect(h.state.noted).toMatchObject(waits);
  });

  it.each([400, 409])("as a %i on a write it takes nothing away", async (status) => {
    writing();
    answers = remembers(refused(status));
    expect(await followMarks()).toEqual(quiet);
    expect(h.state.noted).toMatchObject(waits);
    // The narrowing alone: its forget and its write, and no deletion after it.
    expect(calls.map((call) => call.path)).toEqual(["forget", "remember"]);
  });
});

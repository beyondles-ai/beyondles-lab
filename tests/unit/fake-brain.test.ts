import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  isBrainClientError,
  retryAdvice,
  type BrainClient,
  type RememberInput,
} from "@/lib/brain-client";
import { LAB_KEY } from "@/lib/lab";
import {
  brain,
  forgetMemory,
  resetBrainClientForTests,
} from "@/lib/platform/memory";

import {
  fakeBrain,
  type BrainStore,
  type ContractAnswer,
  type FakeBrain,
} from "../support/fake-brain";

/**
 * The tests of the fake itself (Dev #453, T8a). Every Lab proves against it what
 * reaches The Brain, so a fake that is kinder than the real one would make every
 * Lab green. The callers here are the real client and the real memory door.
 */
const PLATFORM = "https://platform.test";
const BRAIN = "https://brain.test";
const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "22222222-2222-4222-8222-222222222222";
const BEN = "33333333-3333-4333-8333-333333333333";
const TEAM = "44444444-4444-4444-8444-444444444444";
const REF = "note:55555555-5555-4555-8555-555555555555";

const JOB = { organisationId: ORG };
const COMPANY = { visibility: "organisation" } as const;
const OF_ANNA = { visibility: "private", ownerUserId: ANNA } as const;
const OF_TEAM = { visibility: "collection", collectionId: TEAM } as const;
const WHY = { reason: "source_forbids" } as const;

const entry = (over: Partial<RememberInput> = {}): RememberInput => ({
  sourceRef: REF,
  kind: "fact",
  content: "A made sentence about a made thing.",
  object: COMPANY,
  ...over,
});

let network: ReturnType<typeof vi.fn>;
let restore: (() => void) | null = null;

beforeEach(() => {
  resetBrainClientForTests();
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "service-key");
  vi.stubEnv("BRAIN_API_URL", BRAIN);
  vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
  network = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  restore?.();
  restore = null;
  // Whatever a case did, the real way out was never taken.
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function play(...args: Parameters<typeof fakeBrain>): FakeBrain {
  const fake = fakeBrain(...args);
  restore = fake.install();
  return fake;
}

/** The new store, once `forget` is built there (stage 10 of The Brain). */
const later = () => play("target", { forgetBuilt: true });

function client(): BrainClient {
  const made = brain();
  if (made === null) throw new Error("The Brain is not configured");
  return made;
}

/** A request past the client, for what the client refuses to send. */
async function raw(
  path: "remember" | "forget",
  body: Record<string, unknown>,
  person: string | null = null,
) {
  const issued = await fetch(`${PLATFORM}/api/on-behalf/token`, {
    method: "POST",
    body: JSON.stringify({
      audience: "brain",
      organisationId: ORG,
      userId: person,
    }),
  });
  const { data } = (await issued.json()) as { data: { token: string } };
  const response = await fetch(`${BRAIN}/api/memory/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${data.token}` },
    body: JSON.stringify({ source: LAB_KEY, ...body }),
  });
  return {
    status: response.status,
    body: (await response.json()) as {
      data?: Record<string, unknown>;
      error?: { code: string; details?: { field?: string } };
    },
  };
}

const rawEntry = (over: Record<string, unknown> = {}) => ({
  sourceRef: REF,
  kind: "fact",
  content: "A made sentence about a made thing.",
  object: COMPANY,
  ...over,
});

async function thrown(call: Promise<unknown>) {
  const error = await call.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!isBrainClientError(error)) throw new Error("no BrainClientError");
  return error;
}

describe("who stands in the token", () => {
  it("a job sends no person, a person's write names them", async () => {
    const fake = play("today");
    await client().remember(JOB, entry());
    await client().remember(
      { organisationId: ORG, userId: ANNA, origin: "person" },
      entry({ sourceRef: "note:two" }),
    );
    expect(fake.sent.map((one) => [one.path, one.person])).toEqual([
      ["remember", null],
      ["remember", ANNA],
    ]);
    expect(fake.sent[0].organisationId).toBe(ORG);
    expect(fake.sent[0].body).toEqual({
      source: LAB_KEY,
      sourceRef: REF,
      kind: "fact",
      content: "A made sentence about a made thing.",
      target: "own-level",
      object: COMPANY,
    });
  });

  it("a call without a token of the fake is refused and counted", async () => {
    const fake = play("today");
    const response = await fetch(`${BRAIN}/api/memory/remember`, {
      method: "POST",
      body: JSON.stringify(rawEntry()),
    });
    expect(response.status).toBe(401);
    expect(fake.sent).toEqual([]);
    expect(fake.refused).toEqual(["POST brain.test/api/memory/remember"]);
  });
});

describe("the fake Brain itself", () => {
  it("target: a forget without a reason leaves the entry and still counts it", async () => {
    const fake = later();
    await client().remember(JOB, entry());
    const answer = await raw("forget", { sourceRef: REF });
    expect(answer.body.data).toMatchObject({ deleted: 1, kept: 1 });
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("target: a word it does not know gives 400 and stores nothing", async () => {
    const fake = later();
    const write = await raw("remember", rawEntry({ audience: "company" }));
    expect(write.status).toBe(400);
    expect(write.body.error).toMatchObject({
      code: "VALIDATION",
      details: { field: "audience" },
    });
    expect(fake.readersOf(REF)).toEqual([]);

    await client().remember(JOB, entry());
    const gone = await raw("forget", { sourceRef: REF, reason: "tidying_up" });
    expect(gone.status).toBe(400);
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("today: a forget erases, whatever stands in it or not", async () => {
    const fake = play("today");
    for (const extra of [
      {},
      { reason: "tidying_up" },
      { reason: "retention" },
    ]) {
      await client().remember(JOB, entry());
      const answer = await raw("forget", { sourceRef: REF, ...extra });
      expect(answer.body.data).toEqual({ deleted: 1 });
      expect(fake.readersOf(REF)).toEqual([]);
    }
  });

  it("today: a word it does not know is skipped", async () => {
    const fake = play("today");
    const write = await raw("remember", rawEntry({ audience: "nobody" }));
    expect(write.status).toBe(200);
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("today: readers without object land in the brain of the company", async () => {
    const fake = play("today");
    await raw(
      "remember",
      rawEntry({ object: undefined, readers: [`user:${ANNA}`] }),
    );
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("the forget of a new store answers 503 until it is built there", async () => {
    const fake = play("target");
    await client().remember(JOB, entry());
    expect(await forgetMemory(ORG, { sourceRef: REF }, WHY)).toMatchObject({
      status: "failed",
      code: "UNREACHABLE",
    });
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("target: a forget with a reason erases, retention keeps", async () => {
    const fake = later();
    await client().remember(JOB, entry());
    expect(
      await forgetMemory(ORG, { sourceRef: REF }, { reason: "retention" }),
    ).toMatchObject({ status: "failed", code: "KEPT" });
    expect(fake.readersOf(REF)).toEqual(["company"]);
    expect(await forgetMemory(ORG, { sourceRef: REF }, WHY)).toEqual({
      status: "forgotten",
      deleted: 1,
    });
    expect(fake.readersOf(REF)).toEqual([]);
  });

  it("target: owner_deleted without the person who decided is refused", async () => {
    const fake = later();
    await client().remember(JOB, entry());
    const answer = await raw("forget", {
      sourceRef: REF,
      reason: "owner_deleted",
    });
    expect(answer.status).toBe(400);
    expect(answer.body.error?.details?.field).toBe("decidedByUserId");
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("a prefix takes what starts with it and no neighbour", async () => {
    const fake = play("today");
    for (const sourceRef of ["report:1:a", "report:1:b", "report:11:a"])
      await client().remember(JOB, entry({ sourceRef }));
    expect(
      await forgetMemory(ORG, { sourceRefPrefix: "report:1:" }, WHY),
    ).toEqual({ status: "forgotten", deleted: 2 });
    expect(fake.readersOf("report:1:a")).toEqual([]);
    expect(fake.readersOf("report:11:a")).toEqual(["company"]);
  });

  it("readers that only a job may name are refused from a person", async () => {
    later();
    const answer = await raw(
      "remember",
      rawEntry({ readers: [`user:${BEN}`] }),
      ANNA,
    );
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe("NOT_ALLOWED_FOR_CALLER");
  });
});

describe("narrowing in the old store leaves nothing for the old circle", () => {
  it.each<[BrainStore]>([["today"], ["target"]])(
    "%s: the narrowing of the client",
    async (store) => {
      const fake = play(store, { forgetBuilt: true });
      await client().remember(JOB, entry());
      const result = await client().narrow(JOB, {
        ...entry(),
        object: OF_ANNA,
      });
      expect(result.state).toBe("narrowed");
      expect(fake.readersOf(REF)).toEqual([`person:${ANNA}`]);
    },
  );

  it.each<[BrainStore]>([["today"], ["target"]])(
    "%s: writing again alone adds, so the old circle still reads",
    async (store) => {
      const fake = play(store);
      await client().remember(JOB, entry());
      await client().remember(JOB, entry({ object: OF_TEAM }));
      expect(fake.readersOf(REF)).toEqual(["company", `team:${TEAM}`]);
    },
  );

  it("today does not know replace: it adds all the same", async () => {
    const fake = play("today");
    await client().remember(JOB, entry());
    await client().remember(
      JOB,
      entry({ object: OF_ANNA, readersMode: "replace" }),
    );
    expect(fake.readersOf(REF)).toEqual(["company", `person:${ANNA}`]);
  });

  it("target: replace names the whole circle, readers and object together", async () => {
    const fake = play("target");
    await client().remember(JOB, entry());
    await client().remember(
      JOB,
      entry({
        object: OF_ANNA,
        readers: [`user:${BEN}`],
        readersMode: "replace",
      }),
    );
    expect(fake.readersOf(REF)).toEqual([`person:${ANNA}`, `person:${BEN}`]);
  });
});

describe("the same reference again", () => {
  it.each<[BrainStore]>([["today"], ["target"]])(
    "%s: the same write is unchanged, a new text is updated",
    async (store) => {
      play(store);
      const first = await client().remember(JOB, entry());
      const again = await client().remember(JOB, entry());
      const changed = await client().remember(
        JOB,
        entry({ content: "Another made sentence." }),
      );
      expect([first.status, again.status, changed.status]).toEqual([
        "created",
        "unchanged",
        "updated",
      ]);
      expect(again.id).toBe(first.id);
      expect(changed.id).toBe(first.id);
    },
  );

  it("target: a repeat stays unchanged after the entry got more readers", async () => {
    const fake = play("target");
    await client().remember(JOB, entry());
    const more = await client().remember(JOB, entry({ object: OF_TEAM }));
    const again = await client().remember(JOB, entry({ object: OF_TEAM }));
    expect([more.status, again.status]).toEqual(["reader_added", "unchanged"]);
    expect(fake.readersOf(REF)).toEqual(["company", `team:${TEAM}`]);
  });

  it("a lost answer: the write arrived, and the repeat changes nothing", async () => {
    const fake = play("today");
    fake.loseNextAnswer();
    const lost = await thrown(client().remember(JOB, entry()));
    expect(lost.code).toBe("UNREACHABLE");
    expect(fake.readersOf(REF)).toEqual(["company"]);
    expect((await client().remember(JOB, entry())).status).toBe("unchanged");
    expect(fake.sent).toHaveLength(2);
  });

  it("a lost answer to a forget: the entry is gone all the same", async () => {
    const fake = play("today");
    await client().remember(JOB, entry());
    fake.loseNextAnswer("forget");
    await client().remember(JOB, entry({ sourceRef: "note:two" }));
    expect(await forgetMemory(ORG, { sourceRef: REF }, WHY)).toMatchObject({
      status: "failed",
      code: "UNREACHABLE",
    });
    expect(fake.readersOf(REF)).toEqual([]);
  });
});

describe("the answers of the table", () => {
  /** What the real client and its queue advice make of each refusal. */
  const refusals: [ContractAnswer, string, string][] = [
    ["invalid", "VALIDATION", "drop"],
    ["migration_only", "VALIDATION", "drop"],
    ["unauthorized", "UNAUTHORIZED", "edge_broken"],
    ["token_required", "UNAUTHORIZED", "edge_broken"],
    ["not_allowed", "FORBIDDEN", "drop"],
    ["scope_missing", "FORBIDDEN", "drop"],
    ["level_violation", "level_violation", "drop"],
    ["organisation_suspended", "FORBIDDEN", "park"],
    ["not_found", "BRAIN_NOT_FOUND", "backoff"],
    ["one_store_required", "ONE_STORE_REQUIRED", "backoff"],
    ["moved_to_one_store", "MOVED_TO_ONE_STORE", "backoff"],
    ["no_brain", "NO_BRAIN", "backoff"],
    ["not_available", "NOT_AVAILABLE", "drop"],
    ["review_removed", "NOT_AVAILABLE", "drop"],
    ["too_large", "VALIDATION", "drop"],
    ["rate_limited", "RATE_LIMITED", "backoff"],
    ["store_migrating", "UNREACHABLE", "retry"],
    ["unavailable", "UNREACHABLE", "retry"],
    ["server_error", "UNREACHABLE", "retry"],
  ];

  it.each(refusals)("%s", async (name, code, action) => {
    const fake = play("today");
    fake.answerNext(name);
    const error = await thrown(client().remember(JOB, entry()));
    expect([error.code, retryAdvice(error).action]).toEqual([code, action]);
    expect(fake.readersOf(REF)).toEqual([]);
    // Once only: the next write gets through.
    expect((await client().remember(JOB, entry())).status).toBe("created");
  });

  it("429 and a move say how long to wait, the daily limit does not", async () => {
    const fake = play("target");
    fake.answerNext("rate_limited");
    const limited = await thrown(client().remember(JOB, entry()));
    expect(limited.retryAfterMs).toBe(60_000);
    fake.answerNext("store_migrating");
    const moving = await thrown(client().remember(JOB, entry()));
    expect(moving.retryAfterMs).toBe(30_000);
    fake.answerNext("daily_limit");
    const day = await thrown(client().remember(JOB, entry()));
    expect([day.code, day.serverCode, day.retryAfterMs]).toEqual([
      "RATE_LIMITED",
      "RATE_LIMITED",
      null,
    ]);
  });

  it("the daily limit of the old store is SOURCE_DAILY_CAP", async () => {
    const fake = play("today");
    fake.answerNext("daily_limit");
    const day = await thrown(client().remember(JOB, entry()));
    expect(day.code).toBe("SOURCE_DAILY_CAP");
  });

  it("flow_off is a done write that stored nothing", async () => {
    const fake = play("target");
    fake.answerNext("flow_off");
    expect(await client().remember(JOB, entry())).toMatchObject({
      id: null,
      brainId: null,
      status: "unchanged",
      noNodeBecause: "flow_off",
    });
    expect(fake.readersOf(REF)).toEqual([]);
  });

  it("with knowledge switched off a replace still takes away", async () => {
    const fake = play("target");
    await client().remember(JOB, entry());
    fake.answerNext("flow_off");
    await client().remember(
      JOB,
      entry({ object: OF_ANNA, readersMode: "replace" }),
    );
    expect(fake.readersOf(REF)).toEqual([]);
  });

  it.each<[ContractAnswer, string]>([
    ["waiting_for_platform", "waiting_for_platform"],
    ["journal_only", "too_short"],
  ])("%s is a line in the journal", async (name, because) => {
    const fake = play("target");
    fake.answerNext(name);
    const result = await client().remember(JOB, entry());
    expect(result).toMatchObject({ nodeId: null, noNodeBecause: because });
    expect(result.id).not.toBeNull();
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("an answer for a write waits for the write, past the forget before it", async () => {
    const fake = later();
    await client().remember(JOB, entry());
    fake.answerNext("reader_not_confirmed");
    const result = await client().narrow(JOB, {
      ...entry(),
      object: OF_ANNA,
      readers: [`user:${BEN}`],
    });
    expect(result.state).toBe("readers_pending");
    expect(result.notConfirmed).toEqual([`user:${BEN}`]);
    // Taken away is done, added is nobody (24z.26 a).
    expect(fake.readersOf(REF)).toEqual([]);
  });

  it("a reader who is not active is left out of the circle", async () => {
    const fake = later();
    fake.answerNext("reader_not_active");
    const result = await client().narrow(JOB, {
      ...entry(),
      object: OF_ANNA,
      readers: [`user:${BEN}`],
    });
    expect([result.state, result.notActive]).toEqual([
      "narrowed",
      [`user:${BEN}`],
    ]);
    expect(fake.readersOf(REF)).toEqual([`person:${ANNA}`]);
  });

  it("reader_added and a decider who is not confirmed are done writes", async () => {
    const fake = play("target");
    fake.answerNext("reader_added");
    expect((await client().remember(JOB, entry())).status).toBe("reader_added");
    fake.answerNext("decider_not_confirmed");
    const result = await client().remember(JOB, entry());
    expect(result.warnings).toEqual(["DECIDER_NOT_CONFIRMED"]);
  });

  it.each<[ContractAnswer, string]>([
    ["forget_kept", "KEPT"],
    ["not_allowed_to_delete", "KEPT"],
    ["forget_waiting", "WAITING_FOR_PLATFORM"],
  ])(
    "%s: nothing is erased and nothing counts as forgotten",
    async (name, code) => {
      const fake = later();
      await client().remember(JOB, entry());
      fake.answerNext(name);
      expect(await forgetMemory(ORG, { sourceRef: REF }, WHY)).toMatchObject({
        status: "failed",
        code,
      });
      expect(fake.readersOf(REF)).toEqual(["company"]);
    },
  );

  it.each<[ContractAnswer, object]>([
    ["forget_released", { deleted: 0, kept: 0, released: 1 }],
    ["forget_kept", { deleted: 0, kept: 1, released: 0 }],
    [
      "erasure_incomplete",
      { deleted: 0, kept: 1, released: 0, warnings: ["ERASURE_INCOMPLETE"] },
    ],
  ])("%s answers in the shape of The Brain", async (name, shape) => {
    const fake = later();
    await client().remember(JOB, entry());
    fake.answerNext(name);
    const answer = await client().forget(JOB, { sourceRef: REF, ...WHY });
    expect(answer).toEqual(shape);
    expect(fake.readersOf(REF)).toEqual(["company"]);
  });

  it("finished_after_switch erases and says so", async () => {
    const fake = later();
    await client().remember(JOB, entry());
    fake.answerNext("finished_after_switch");
    const answer = await client().forget(JOB, { sourceRef: REF, ...WHY });
    expect(answer).toMatchObject({
      deleted: 1,
      warnings: ["finished_after_switch"],
    });
    expect(fake.readersOf(REF)).toEqual([]);
  });
});

describe("the network", () => {
  it("what nobody plays is refused and counted", async () => {
    const fake = play("today");
    await expect(fetch(`${BRAIN}/api/memory/recall`)).rejects.toThrow(
      /nobody plays/,
    );
    await expect(fetch("https://elsewhere.test/x")).rejects.toThrow();
    expect(fake.refused).toEqual([
      "GET brain.test/api/memory/recall",
      "GET elsewhere.test/x",
    ]);
  });

  it("another door can be handed in", async () => {
    play("today", { rest: async () => new Response("mine") });
    expect(await (await fetch("https://elsewhere.test/x")).text()).toBe("mine");
  });

  it("uninstalling puts the fetch of before back", () => {
    play("today");
    expect(globalThis.fetch).not.toBe(network);
    restore?.();
    restore = null;
    expect(globalThis.fetch).toBe(network);
  });
});

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { SentToBrain } from "../support/fake-brain";

/**
 * The contract harness (tests/support/brain-contract.ts) with a thing that
 * stands under TWO addresses (Dev #453). The harness, the runner, the client and
 * the fake Brain are the real ones; the thing and its mark live in memory. The
 * request files of this run are written to a temporary folder and thrown away.
 */
const h = vi.hoisted(() => {
  const state = {
    org: "",
    anna: "",
    note: "",
    circle: "organisation" as "organisation" | "private",
    deleted: false,
    mark: null as null | {
      row: Record<string, unknown>;
      nextAt: number;
      attempts: number;
    },
  };
  /** Every `interval` of a piece of SQL, added up: how far from now it points. */
  const fromNow = (sql: string) =>
    [...sql.matchAll(/interval '(-?\d+) milliseconds'/g)].reduce(
      (sum, one) => sum + Number(one[1]),
      Date.now(),
    );
  const query = async (
    text: string,
    ...params: unknown[]
  ): Promise<unknown[]> => {
    const mark = state.mark;
    if (text.includes("WITH picked")) {
      const now = fromNow(/next_try_at <= (.*)/.exec(text)![1]);
      return mark !== null && mark.nextAt <= now
        ? [{ ...mark.row, attempts: mark.attempts }]
        : [];
    }
    if (text.includes("SET attempts = attempts + 1")) {
      const next = /next_try_at = ([\s\S]*?), parked_reason/.exec(text)![1];
      mark!.attempts += 1;
      mark!.row.parked_reason = params[5];
      mark!.nextAt = /'999[89]-01-01'/.test(next)
        ? Number.POSITIVE_INFINITY
        : fromNow(next);
      return [{}];
    }
    if (text.startsWith("DELETE FROM brain_marks")) {
      state.mark = null;
      return [{}];
    }
    if (text.startsWith("SELECT count(*)"))
      return [{ waiting: 0, parked: 0, kept: 0 }];
    if (text.includes("RETURNING 1")) return [{}];
    return [];
  };
  return { state, query };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: { $queryRawUnsafe: h.query } }));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: unknown) => Promise<unknown>) =>
    work({ query: h.query }),
}));
vi.mock("@/lib/access/jobs-wait", () => ({
  jobMayRun: async () => true,
  closedOrganisationIds: async () => [],
}));
vi.mock("@/lib/access/brain-target", () => ({
  brainTargetOf: () =>
    h.state.deleted
      ? null
      : h.state.circle === "organisation"
        ? { visibility: "organisation" }
        : { visibility: "private", ownerUserId: h.state.anna },
  brainTargetOfAll: () => null,
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<
    typeof import("@/lib/platform-client/core/access-list")
  >()),
  loadThing: async () => ({
    thing: {
      ownerUserId: h.state.anna,
      deletedAt: h.state.deleted ? new Date() : null,
      deletedBy: h.state.deleted ? h.state.anna : null,
    },
    parent: null,
  }),
}));
vi.mock("@/lib/access/hooks", async () => {
  const { brainHooks } = await import("@/lib/access/brain-marks");
  const addressesOf = async (_sql: unknown, { id }: { id: string }) => [
    `note:${id}`,
    `note:${id}#result`,
  ];
  const brainFollowers = {
    note: {
      addressesOf,
      entriesOf: async (_sql: unknown, { ref }: { ref: { id: string } }) =>
        (await addressesOf(null, ref)).map((sourceRef) => ({
          sourceRef,
          kind: "fact" as const,
          title: "The pilot boat",
          content: "Its hull is green.",
        })),
    },
  };
  return { brainFollowers, memoryHooks: brainHooks(brainFollowers) };
});
// The writer of request files asks git for a clean tree and a commit.
vi.mock("node:child_process", () => ({
  execFileSync: (_file: string, args: string[]) =>
    args[0] === "rev-parse" ? "0".repeat(40) : "",
}));

const { followMarks } = await import("@/lib/access/brain-follow");
const { addressProblems, defineBrainContract } =
  await import("../support/brain-contract");

const folder = join(tmpdir(), `brain-contract-addresses-${process.pid}`);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const change = (reason: "source_forbids" | "owner_deleted") => async () => {
  const { org, note } = h.state;
  h.state.mark = {
    row: {
      organisation_id: org,
      object_type: "note",
      object_id: note,
      source_refs: [`note:${note}`, `note:${note}#result`],
      generation: "1",
      forget_reason: reason,
    },
    nextAt: Date.now(),
    attempts: 0,
  };
};

const before = { ...process.env };
Object.assign(process.env, { BRAIN_CONTRACT_WRITE: "1", CI: "" });
defineBrainContract({
  about: "A made up thing with two addresses.",
  people: { anna: {}, ben: {} },
  requests: {
    today: join(folder, "today.json"),
    target: join(folder, "target.json"),
  },
  drain: (now) => followMarks({ now }),
  cases: [
    {
      name: "a thing with a result",
      arrange: async () => {
        const ids = {
          org: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          anna: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          ben: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          note: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        };
        Object.assign(h.state, ids, {
          circle: "organisation",
          deleted: false,
          mark: null,
        });
        return ids;
      },
      trigger: change("source_forbids"),
      narrow: async () => {
        h.state.circle = "private";
        await change("source_forbids")();
      },
      takeBack: async () => {
        h.state.deleted = true;
        await change("owner_deleted")();
      },
      sourceRef: "note:{note}",
      otherRefs: ["note:{note}#result"],
      finds: ["anna", "ben"],
      hidden: [],
      narrowed: { finds: ["anna"], hidden: ["ben"] },
    },
  ],
});
process.env.BRAIN_CONTRACT_WRITE = before.BRAIN_CONTRACT_WRITE ?? "";
process.env.CI = before.CI ?? "";

describe("what counts as a call for every address", () => {
  const forget = (sourceRef: string): SentToBrain => ({
    path: "forget",
    organisationId: "o",
    person: null,
    body: { sourceRef },
  });
  const problems = (...sent: string[]) =>
    addressProblems(sent.map(forget), "forget", ["a", "a#result"]);

  it("takes them in any order, also twice", () => {
    expect(problems("a#result", "a", "a")).toEqual([]);
  });

  it("a missing address is found", () => {
    expect(problems("a")).toEqual(["no forget for a#result"]);
    expect(problems()).toEqual(["no forget for a", "no forget for a#result"]);
  });

  it("an address the thing does not have is found", () => {
    expect(problems("a", "a#result", "b")).toEqual([
      "forget for b, which the thing does not have",
    ]);
  });
});

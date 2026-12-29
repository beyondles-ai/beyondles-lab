import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  mayHaveWritten,
  type BrainFollower,
  type Followers,
} from "@/lib/access/brain-marks";
import { COMPANY_KEYS } from "@/lib/access/company-keys";
import * as hooksFile from "@/lib/access/hooks";
import * as labPrincipalsFile from "@/lib/access/lab-principals";
import * as registryFile from "@/lib/access/registry";
import { nodeSourceFiles } from "@/lib/doors/readers/node-fs";
import * as platformAccess from "@/lib/platform/access";
import { FUNCTIONS } from "@/server/functions.manifest";

import {
  brainHookProblems,
  containerEntryProblems,
  madeFromProofProblems,
  noTablesProblems,
} from "../support/brain-wiring-check";
import { labGroupProblems } from "../support/lab-groups-check";

/**
 * What a Lab wires itself and can forget without a sign (Dev #453). A FRAME FILE,
 * unlike the parity test beside it: a Lab that takes the frame takes these checks
 * along (check block 18), and never edits them.
 */
vi.mock("server-only", () => ({}));

const { accessRegistry } = registryFile;
const { brainFollowers } = hooksFile;
const types = accessRegistry.types as Readonly<
  Record<string, { name: string; hooks?: object; sources?: unknown }>
>;
/** A Lab from before the option has no such constant, and then carries no such group. */
const options: { groupsWithoutPerson?: readonly string[] } =
  (platformAccess as { CALLER_OPTIONS?: object }).CALLER_OPTIONS ?? {};

const follower: BrainFollower = {
  addressesOf: async () => [],
  entriesOf: async () => [],
};

describe("what a Lab wires itself", () => {
  it("every type that The Brain follows has all the hooks for it", () => {
    expect(brainHookProblems(types, brainFollowers, FUNCTIONS)).toEqual([]);
  });

  it("one type with hooks does not speak for another one", () => {
    const run = async () => undefined;
    const all = {
      onNarrowed: run,
      onAccessChanged: run,
      onHidden: run,
      onShown: run,
      onPurge: run,
    };
    const asked = (
      hooks: object | undefined,
      followers: Followers,
      functions = {},
    ) =>
      brainHookProblems(
        { post: { name: "post", hooks: all }, page: { name: "page", hooks } },
        followers,
        functions,
      );
    const both = { post: follower, page: follower };
    expect(asked(all, both)).toEqual([]);
    expect(asked(undefined, both)).toEqual([
      expect.stringMatching(/^page has a follower .*onNarrowed/),
    ]);
    for (const name of Object.keys(all))
      expect(asked({ ...all, [name]: undefined }, both)).toEqual([
        expect.stringContaining(`miss ${name}:`),
      ]);
    // Something that is no type of the registry (a report) has no hooks to hang.
    expect(asked(all, { ...both, report: follower })).toEqual([]);

    const says = (kinds: string[]) => ({
      savePage: {
        access: { kind: "thing", type: "page" },
        memory: { writes: kinds, reads: false },
      },
    });
    const only = { post: follower };
    expect(asked(all, only, says(["fact"]))).toEqual([
      expect.stringMatching(/^savePage writes .*page has no follower/),
    ]);
    expect(asked(undefined, only, says([]))).toEqual([]);
    // A delivery of its own, without any follower: its own hooks forget.
    expect(asked(all, {}, says(["fact"]))).toEqual([]);
    expect(asked({ ...all, onPurge: undefined }, {}, says(["fact"]))).toEqual([
      expect.stringMatching(/^savePage writes .*miss onPurge$/),
    ]);
  });

  it("a type says that it never wrote only with a reason, and never beside what it writes", () => {
    const wrong = (followers: Followers) =>
      Object.keys(followers).filter(
        (name) =>
          followers[name].neverWrote !== undefined &&
          mayHaveWritten(followers[name]),
      );
    expect(wrong(brainFollowers)).toEqual([]);

    const quiet: BrainFollower = { addressesOf: async () => [] };
    const neverWrote = "No version of this Lab wrote one.";
    // Without the word a type may have written, and that is allowed to stand.
    expect(wrong({ page: quiet, post: follower })).toEqual([]);
    expect(wrong({ page: { ...quiet, neverWrote } })).toEqual([]);
    for (const page of [
      { ...follower, neverWrote },
      { ...quiet, neverWrote: "" },
      { ...quiet, neverWrote: "  " },
    ])
      expect(wrong({ page, post: { ...quiet, neverWrote } })).toEqual(["page"]);
  });

  it("whatever nobody spoke for may lie in The Brain", () => {
    const quiet: BrainFollower = { addressesOf: async () => [] };
    const neverWrote = "No version of this Lab wrote one.";
    expect(mayHaveWritten(undefined)).toBe(true);
    expect(mayHaveWritten(quiet)).toBe(true);
    expect(mayHaveWritten({ ...follower, neverWrote })).toBe(true);
    expect(mayHaveWritten({ ...quiet, neverWrote })).toBe(false);
  });

  it("the departure freezes the company keys in the table the other SQL reads", () => {
    const keys = accessRegistry.companyKeys;
    // A Lab whose registry declares none has nothing to hold together.
    if (keys === null || keys === undefined) return;
    const { table, organisationColumn, creatorColumn, frozenAtColumn } =
      COMPANY_KEYS;
    expect(keys).toEqual({
      table,
      organisationColumn,
      creatorColumn,
      frozenAtColumn,
    });
  });

  it("a container that stands on the list of what lies in it says that it uses it", () => {
    expect(containerEntryProblems(types)).toEqual([]);
    const box = { name: "box" };
    const usedThings = async () => [];
    // In the form of the registry: `parent` says which type, and over which column.
    const parent = {
      type: "box",
      column: "boxId",
      relation: "box",
      required: true,
    };
    const page = { name: "page", parent, containerEntry: "use" };
    expect(containerEntryProblems({ box, page })).toEqual([
      expect.stringMatching(/^page .*containerEntry.* box has no usedThings/),
    ]);
    expect(
      containerEntryProblems({ box: { ...box, usedThings }, page }),
    ).toEqual([]);
    // Another type that has it does not speak for the container.
    expect(
      containerEntryProblems({ box, page: { ...page, usedThings } }),
    ).toHaveLength(1);
    expect(
      containerEntryProblems({ box, page: { name: "page", parent } }),
    ).toEqual([]);
    // containerEntry on a thing that lies in nothing has nobody to ask.
    expect(
      containerEntryProblems({ page: { name: "page", containerEntry: "use" } }),
    ).toEqual([expect.stringContaining("its container has no usedThings")]);
  });

  it("a Lab that offers its groups in the search also guards them, and machines carry one list of names", () => {
    expect(
      labGroupProblems(labPrincipalsFile, {
        registry: accessRegistry,
        options,
      }),
    ).toEqual([]);
    expect(
      labGroupProblems({ labGroups: () => [] }, { registry: {}, options: {} }),
    ).toHaveLength(3);
  });

  it("the reason of a Lab without things stands only beside an empty registry", () => {
    expect(noTablesProblems(registryFile, types)).toEqual([]);
    const said = { NO_TABLES: "why" };
    expect(noTablesProblems(said, {})).toEqual([]);
    expect(noTablesProblems(said, { event: {} })).toEqual([
      expect.stringContaining("it has types: event"),
    ]);
  });

  describe("what is made from things is proven on real rows", () => {
    const files = nodeSourceFiles(path.resolve(__dirname, "..", ".."));
    const databaseTests = files
      .list("tests/db")
      .filter((file) => file.endsWith(".test.ts"))
      .map((file) => files.read(`tests/db/${file}`));
    const asked = `describe.skipIf(!url)("report", () => {
  it("is named by each source", async () => {
    expect(
      await madeFromGaps(sql, brainFollowers, {
        type: "report",
        id,
        organisationId: org.id,
      }),
    ).toEqual([]);
  });
});`;
    const madeFrom = async () => [];
    const report = { ...follower, madeFrom };

    it("in this Lab", () => {
      const withSources = Object.values(types)
        .filter(({ sources }) => sources !== undefined)
        .map(({ name }) => name);
      expect(databaseTests.length).toBeGreaterThan(0);
      expect(
        madeFromProofProblems(brainFollowers, withSources, databaseTests),
      ).toEqual([]);
    });

    it.each([
      ["with madeFrom", { note: follower, report }, []],
      ["with sources", { note: follower, report: follower }, ["report"]],
    ] as [string, Followers, string[]][])(
      "%s: an asserted call counts, everything else does not",
      (_name, followers, sources) => {
        expect(madeFromProofProblems(followers, sources, [asked])).toEqual([]);
        for (const tests of [
          [],
          [asked.replace("brainFollowers", "others")],
          [asked.replace(/^/gm, "// ")],
          // The type of another thing, with the right word elsewhere in the file.
          [asked.replace('type: "report"', 'type: "digest"')],
          [asked.replace(/\{\s*type[^}]*\}/, "ref")],
          // Called, but nobody looks at the answer.
          [
            asked
              .replace(/expect\(\s*await/, "await")
              .replace(/,\s*\)\.toEqual\(\[\]\)/, ""),
          ],
          [asked.replace(".toEqual([])", ".toBeDefined()")],
          // Never run.
          [asked.replace("it(", "it.skip(")],
          [asked.replace("it(", "it.concurrent.skip(")],
          [asked.replace("it(", "xit(")],
          [asked.replace("it(", "it.fails(")],
          [asked.replace("describe.skipIf(!url)", "describe.skip")],
          [asked.replace("skipIf(!url)", "skipIf(true)")],
          // The type in one file and the call in another prove nothing together.
          asked.split("type:"),
        ])
          expect(
            madeFromProofProblems(followers, sources, tests),
            tests.join("\n--\n"),
          ).toEqual([expect.stringContaining("report is made from")]);
      },
    );

    it("a Lab that writes nothing made from things owes nothing", () => {
      expect(madeFromProofProblems({ note: follower }, [], [])).toEqual([]);
      expect(
        madeFromProofProblems(
          { report: { ...report, entriesOf: undefined } },
          [],
          [],
        ),
      ).toEqual([]);
    });
  });
});

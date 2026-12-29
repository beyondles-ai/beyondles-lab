import type { Followers } from "@/lib/access/brain-marks";
import type { ThingParent } from "@/lib/platform-client/core/access-list";

import { withoutComments } from "./people-check";

/**
 * The Brain follows the lists only where a Lab wired it (Dev #453, docs/FRAME.md
 * 4a). A type whose hooks somebody forgot stays silent: taken off the list, in the
 * trash or erased, no mark is set, and what was written for the old circle stays
 * readable. So each type is asked on its own, on the loaded registry.
 *
 * A frame file, the same in every Lab, read by `tests/unit/access-wiring.test.ts`.
 */
interface TypeWithHooks {
  readonly name: string;
  readonly hooks?: object;
  readonly sources?: unknown;
}

/** What `src/server/functions.manifest.ts` says of one function, as far as it matters here. */
interface FunctionSays {
  readonly access?: { readonly kind: string; readonly type?: string };
  readonly memory?: object;
}

const FOLLOWING = [
  "onNarrowed",
  "onAccessChanged",
  "onHidden",
  "onShown",
  "onPurge",
] as const;

const missing = (type: TypeWithHooks, wanted: readonly string[]): string[] =>
  wanted.filter(
    (name) =>
      typeof (type.hooks as Record<string, unknown> | undefined)?.[name] !==
      "function",
  );

const writes = (one: FunctionSays): boolean => {
  const kinds = (one.memory as { writes?: readonly unknown[] } | undefined)
    ?.writes;
  return kinds !== undefined && kinds.length > 0;
};

interface TypeInContainer {
  readonly name: string;
  /** As the registry has it (`ThingParent`); `type` is the name of the container. */
  readonly parent?: Pick<ThingParent, "type">;
  readonly containerEntry?: unknown;
  readonly usedThings?: unknown;
}

/**
 * `containerEntry` lets a container stand on the list of what lies in it: it then
 * speaks from that thing. Whoever may open the container reaches the thing through
 * it, so the owner of the thing is asked when the container opens to more people,
 * and that question starts from `usedThings` of the container.
 */
export function containerEntryProblems(
  types: Readonly<Record<string, TypeInContainer>>,
): string[] {
  return Object.values(types)
    .filter(
      ({ containerEntry, parent }) =>
        containerEntry !== undefined &&
        (parent === undefined ||
          typeof types[parent.type]?.usedThings !== "function"),
    )
    .map(
      ({ name, parent }) =>
        `${name} has containerEntry, but ${parent?.type ?? "its container"} has no usedThings: nobody is asked when it opens to more people`,
    );
}

/** The types of the registry that would leave something in The Brain without a sign. */
export function brainHookProblems(
  types: Readonly<Record<string, TypeWithHooks>>,
  followers: Followers,
  functions: Readonly<Record<string, FunctionSays>>,
): string[] {
  const problems: string[] = [];
  for (const type of Object.values(types)) {
    if (Object.hasOwn(followers, type.name)) {
      const gone = missing(type, FOLLOWING);
      if (gone.length > 0)
        problems.push(
          `${type.name} has a follower in brainFollowers, but its hooks in the registry miss ${gone.join(", ")}: The Brain would keep what was written for the old circle (hooks: memoryHooks)`,
        );
      continue;
    }
    const writing = Object.entries(functions)
      .filter(([, one]) => one.access?.type === type.name && writes(one))
      .map(([id]) => id);
    if (writing.length === 0) continue;
    // A Lab with a delivery of its own registers no follower. Its own hooks have to forget all the same.
    if (Object.keys(followers).length === 0) {
      const gone = missing(type, ["onAccessChanged", "onHidden", "onPurge"]);
      if (gone.length === 0) continue;
      problems.push(
        `${writing.join(", ")} writes into The Brain about ${type.name}, but its hooks in the registry miss ${gone.join(", ")}`,
      );
      continue;
    }
    problems.push(
      `${writing.join(", ")} writes into The Brain about ${type.name}, but ${type.name} has no follower in brainFollowers: nothing would ever forget it`,
    );
  }
  return problems;
}

/**
 * That SOME follower names a made thing in `alsoMark` says nothing about the right
 * one. `madeFromGaps` asks on real rows, so a Lab that writes something made from
 * things into The Brain has a test in `tests/db` for each such type, in this form:
 *
 *   expect(await madeFromGaps(sql, brainFollowers, { type: "report", id, organisationId })).toEqual([]);
 *
 * The type stands in the call, the answer is asserted, and nothing in that file is
 * skipped but for a missing database.
 */
export function madeFromProofProblems(
  followers: Followers,
  withSources: readonly string[],
  databaseTests: readonly string[],
): string[] {
  const proofs = databaseTests.map(withoutComments).filter(
    (text) =>
      !/\b(?:it|test|describe|suite)(?:\s*\.\s*\w+)*\s*\.\s*(?:skip|todo|fails)\b/.test(
        text,
      ) &&
      !/\bx(?:it|test|describe)\s*\(/.test(text) &&
      // `runIf` and `skipIf` may ask for the database, and for nothing else.
      [...text.matchAll(/\.\s*(skipIf|runIf)\s*\(([^)]*)\)/g)].every(
        ([, , on]) => /^\s*!?\s*!?\s*(?:url|databaseUrl)\s*$/.test(on ?? ""),
      ),
  );
  const asserted = (name: string) =>
    new RegExp(
      String.raw`\bexpect\s*\(\s*await\s+madeFromGaps\s*\(\s*\w+\s*,\s*brainFollowers\s*,\s*\{[^{}]*\btype\s*:\s*["'\`]${name}["'\`][^{}]*\}\s*,?\s*\)\s*,?\s*\)\s*\.\s*toEqual\s*\(\s*\[\s*\]\s*\)`,
    );
  return Object.entries(followers)
    .filter(
      ([name, one]) =>
        one.entriesOf !== undefined &&
        (one.madeFrom !== undefined || withSources.includes(name)) &&
        !proofs.some((text) => asserted(name).test(text)),
    )
    .map(
      ([name]) =>
        `${name} is made from other things and written into The Brain, but no test in tests/db asserts madeFromGaps for it (tests/support/made-from-check.ts; docs/ACCESS-LISTS.md, "Things made from other things")`,
    );
}

/**
 * `NO_TABLES` is the written reason of a Lab without things. Next to a registry
 * with types it would switch checks off that this Lab needs.
 */
export function noTablesProblems(
  registryFile: Readonly<Record<string, unknown>>,
  types: Readonly<Record<string, unknown>>,
): string[] {
  const names = Object.keys(types);
  return registryFile.NO_TABLES !== undefined && names.length > 0
    ? [
        `src/lib/access/registry.ts exports NO_TABLES, but it has types: ${names.join(", ")}`,
      ]
    : [];
}

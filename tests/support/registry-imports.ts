import { withoutComments, type PeopleSources } from "./people-check";

/**
 * Scripts load the registry of a Lab: the move, the nightly jobs, the checks. So
 * nothing it imports may be a file for the server alone. The mistake that was made
 * twice: a rule for the public page taken from `public-switch.ts`, which needs the
 * registry itself and the database, instead of from `public-follows.ts`.
 *
 * A frame file, the same in every Lab, read by `tests/unit/parity.test.ts`.
 */
const ROOT = "src/lib/access/registry.ts";
const NEVER = "src/lib/access/public-switch.ts";

/** Imports and re-exports that are still there when the code runs. `await import()` waits for its call. */
const IMPORTS =
  /^\s*(?:import|export)\s+(?!type\b)(?:([\w$*\s{},]*?)\s*from\s*)?["']([^"']+)["']/gm;

/** `{ type A, type B }` leaves nothing behind. */
const onlyTypes = (names: string | undefined): boolean => {
  const inside = names?.match(/^\{([\s\S]*)\}$/)?.[1];
  if (inside === undefined) return false;
  const all = inside.split(",").filter((name) => name.trim() !== "");
  return all.length > 0 && all.every((name) => /^\s*type\s/.test(name));
};

function target(
  sources: PeopleSources,
  from: string,
  specifier: string,
): string | null {
  const base = specifier.startsWith("@/")
    ? `src/${specifier.slice(2)}`
    : specifier.startsWith(".")
      ? new URL(specifier, `file:///${from}`).pathname.slice(1)
      : null;
  if (base === null) return null;
  const plain = base.replace(/\.[cm]?[jt]sx?$/, "");
  return (
    [
      base,
      `${plain}.ts`,
      `${plain}.tsx`,
      `${plain}/index.ts`,
      `${plain}/index.tsx`,
    ].find((file) => Object.hasOwn(sources, file)) ?? null
  );
}

/** `sources`: path from the root of the repository, and the text. Each problem names the way there. */
export function registryImportProblems(sources: PeopleSources): string[] {
  const ways = new Map<string, string[]>([[ROOT, [ROOT]]]);
  const problems: string[] = [];
  // A Map hands out what is added while it is walked.
  for (const [file, way] of ways) {
    const text = withoutComments(sources[file] ?? "");
    for (const [, names, specifier = ""] of text.matchAll(IMPORTS)) {
      if (onlyTypes(names)) continue;
      const next = target(sources, file, specifier);
      if (specifier === "server-only" || next === NEVER)
        problems.push(
          `${[...way, next ?? specifier].join(" > ")}: scripts load the registry, so it imports nothing for the server alone`,
        );
      else if (next !== null && !ways.has(next)) ways.set(next, [...way, next]);
    }
  }
  return problems;
}

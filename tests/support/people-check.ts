/**
 * Nobody may ask through a browser what a colleague sees (Dev #453, contract
 * 24x.19 and 24x.21). `src/lib/access/people.ts` answers who has access, and
 * `ownJobCaller` is the Lab itself, so neither may be used by anything a request
 * reaches directly: a page, a route, a server action, a browser file.
 *
 * The same holds for `src/lib/access/hand-over.ts`: it names the things of a
 * person and gives them away without asking who asks. Only the services of a
 * hand-over and of a deletion use it.
 *
 * A frame file, the same in every Lab, read by `tests/unit/parity.test.ts`.
 */
export type PeopleSources = Readonly<Record<string, string>>;

/** Comments may name the file. `//` inside an address stays. */
export const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const importOf = (file: string): RegExp =>
  new RegExp(
    `(?:\\bfrom|\\bimport|\\bimport\\s*\\(|\\brequire\\s*\\()\\s*["'\`](?:@/lib/access/${file}|(?:\\.{1,2}/)+(?:[\\w-]+/)*${file})(?:\\.[cm]?[jt]s)?["'\`]`,
  );
const passedOn = (file: string): RegExp =>
  new RegExp(
    `\\bexport\\b[^;"'\`]*\\bfrom\\s*["'\`][^"'\`]*/${file}(?:\\.[cm]?[jt]s)?["'\`]`,
  );
const PEOPLE = importOf("people");
/** The files that answer about people, and what a request could do with one. */
const GUARDED = [
  {
    file: "people.ts",
    imports: PEOPLE,
    passes: passedOn("people"),
    harm: "it would tell a person what a colleague sees",
  },
  {
    file: "hand-over.ts",
    imports: importOf("hand-over"),
    passes: passedOn("hand-over"),
    harm: "it names or gives away what a person has, and asks nobody",
  },
] as const;

/** Whatever a browser can reach by itself: pages, routes, actions and what runs in it. */
function reachable(file: string, text: string): boolean {
  return (
    /^src\/(app|pages|server\/actions)\//.test(file) ||
    /^src\/middleware\.[jt]s$/.test(file) ||
    /^\s*(?:["']use strict["'];?\s*)?["']use (client|server)["']/.test(text)
  );
}

/** Does this file import `src/lib/access/people.ts`? */
export const importsPeople = (text: string): boolean =>
  PEOPLE.test(withoutComments(text));

/** `sources`: path from the root of the repository, and the text. */
export function peopleImportProblems(sources: PeopleSources): string[] {
  return Object.entries(sources).flatMap(([file, raw]) => {
    const text = withoutComments(raw);
    const open = reachable(file, text);
    return [
      ...GUARDED.filter(({ imports }) => open && imports.test(text)).map(
        (one) => `${file} imports ${one.file}: ${one.harm}`,
      ),
      ...(open && /\bownJobCaller\b/.test(text)
        ? [`${file} uses ownJobCaller: a request has a caller of its own`]
        : []),
      ...GUARDED.filter(({ passes }) => passes.test(text)).map(
        (one) => `${file} passes ${one.file} on under another name`,
      ),
    ];
  });
}

/**
 * Nobody may ask through a browser what a colleague sees (Dev #453, contract
 * 24x.19 and 24x.21). `src/lib/access/people.ts` answers who has access, and
 * `ownJobCaller` is the Lab itself, so neither may be used by anything a request
 * reaches directly: a page, a route, a server action, a browser file.
 *
 * A frame file, the same in every Lab, read by `tests/unit/parity.test.ts`.
 */
export type PeopleSources = Readonly<Record<string, string>>;

/** Comments may name the file. `//` inside an address stays. */
export const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const PEOPLE =
  /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*["'`](?:@\/lib\/access\/people|(?:\.{1,2}\/)+(?:[\w-]+\/)*people)(?:\.[cm]?[jt]s)?["'`]/;
const PASSED_ON =
  /\bexport\b[^;"'`]*\bfrom\s*["'`][^"'`]*\/people(?:\.[cm]?[jt]s)?["'`]/;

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
      ...(open && PEOPLE.test(text)
        ? [
            `${file} imports people.ts: it would tell a person what a colleague sees`,
          ]
        : []),
      ...(open && /\bownJobCaller\b/.test(text)
        ? [`${file} uses ownJobCaller: a request has a caller of its own`]
        : []),
      ...(PASSED_ON.test(text)
        ? [`${file} passes people.ts on under another name`]
        : []),
    ];
  });
}

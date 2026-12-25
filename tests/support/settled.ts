/**
 * What a client component shows once its data has arrived, without a browser.
 *
 * `render-page.tsx` renders like the server does: effects never run, so a list
 * stays in its loading state. This keeps the state of the ONE component with
 * hooks between two renderings and runs its effects in between. In the test:
 *
 *   vi.mock("react", async (original) => (await import("../support/settled")).keepingState(await original()));
 */

type React = typeof import("react");

const cells: unknown[] = [];
let next = 0;
let effects: (() => unknown)[] = [];

/** React, with the state in this module instead of the renderer. */
export function keepingState(react: React): React {
  const cell = <T>(first: () => T): { at: number; value: T } => {
    const at = next++;
    if (at >= cells.length) cells.push(first());
    return { at, value: cells[at] as T };
  };
  return {
    ...react,
    useState: ((first: unknown) => {
      const { at, value } = cell(() =>
        typeof first === "function" ? (first as () => unknown)() : first,
      );
      const set = (to: unknown): void => {
        cells[at] =
          typeof to === "function"
            ? (to as (known: unknown) => unknown)(cells[at])
            : to;
      };
      return [value, set];
    }) as React["useState"],
    useRef: ((first: unknown) =>
      cell(() => ({ current: first })).value) as React["useRef"],
    useEffect: (effect) => void effects.push(effect),
  };
}

/** Renders, lets the effects of that rendering finish, and renders what is there then. */
export async function settled(
  render: () => Promise<string>,
): Promise<{ first: string; html: string }> {
  cells.length = 0;
  next = 0;
  effects = [];
  const first = await render();
  for (const effect of effects.splice(0)) effect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  next = 0;
  const html = await render();
  return { first, html };
}

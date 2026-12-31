import * as React from "react";
import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The page of a thing opened with `?access=consent`, the link of the notice
 * that asks its owner for a yes (contract 24z.28, C24). This repo has no
 * browser to render into, so the three components between the address and the
 * block of questions run here on a small stand-in for React's four hooks. The
 * components, the hook `useAccessLink` and the endpoint are the real ones;
 * played are the browser's address and the network. That a person without a
 * level gets "not found" for the page itself is held by notes-pages.test.ts.
 */

const hooks = vi.hoisted(() => {
  interface Cell {
    value?: unknown;
    deps?: readonly unknown[];
    ran?: boolean;
    stop?: () => void;
  }
  interface Instance {
    cells: Cell[];
    due: (() => void)[];
  }
  let current: Instance = { cells: [], due: [] };
  let at = 0;
  const next = (first: () => Cell): Cell => {
    const index = at++;
    current.cells[index] ??= first();
    return current.cells[index];
  };
  const changed = (before?: readonly unknown[], after?: readonly unknown[]) =>
    !before ||
    !after ||
    before.length !== after.length ||
    before.some((value, index) => !Object.is(value, after[index]));

  return {
    state(initial: unknown) {
      const cell = next(() => ({
        value:
          typeof initial === "function" ? (initial as () => unknown)() : initial,
      }));
      return [
        cell.value,
        (value: unknown) => {
          cell.value =
            typeof value === "function"
              ? (value as (before: unknown) => unknown)(cell.value)
              : value;
        },
      ];
    },
    ref(initial: unknown) {
      return next(() => ({ value: { current: initial } })).value;
    },
    callback(work: unknown, deps: readonly unknown[]) {
      const cell = next(() => ({ value: work, deps }));
      if (changed(cell.deps, deps)) Object.assign(cell, { value: work, deps });
      return cell.value;
    },
    effect(run: () => unknown, deps?: readonly unknown[]) {
      const cell = next(() => ({}));
      if (cell.ran && !changed(cell.deps, deps)) return;
      cell.ran = true;
      cell.deps = deps;
      current.due.push(() => {
        cell.stop?.();
        const stop = run();
        cell.stop = typeof stop === "function" ? (stop as () => void) : undefined;
      });
    },
    /** One component on the page: it keeps its state from render to render. */
    mount() {
      const instance: Instance = { cells: [], due: [] };
      return <P, R>(component: (props: P) => R, props: P): R => {
        current = instance;
        at = 0;
        const output = component(props);
        for (const run of instance.due.splice(0)) run();
        return output;
      };
    },
  };
});

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.state,
  useRef: hooks.ref,
  useCallback: hooks.callback,
  useEffect: hooks.effect,
}));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({}),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));

import { ThingAccessButton } from "@/components/access/access-client";
import { AccessConsents } from "@/components/share/access/AccessConsents";
import { AccessDialog } from "@/components/share/access/AccessDialog";

// The test runner compiles JSX in classic mode; the components need React in scope.
(globalThis as { React?: typeof React }).React = React;

const ID = "5b9a3c52-1d0e-4a57-9a53-0f1f7c2b8e11";
const PAGE = `http://lab.localhost:8350/notes/${ID}`;

const QUESTION = {
  id: "consent-1",
  usedBy: { label: "Offer writer", ownerName: "Anna Berg" },
  circle: ["Sales"],
  givenAt: null,
  origin: "person",
  open: true,
};

const OWNER_STATE = {
  version: 1,
  kind: { type: "note", en: "Note", de: "Notiz" },
  title: "Budget",
  owner: { userId: "me", name: "Me", active: true },
  managedBy: null,
  myLevelVia: { kind: "owner" },
  humanPresent: true,
  myLevel: "owner",
  entries: [],
  hiddenEntries: 0,
  public: { level: null, offered: false },
  inherits: null,
  beyondParent: [],
  childrenWithOwnAccess: 0,
  levelsOffered: ["see", "change"],
  orgSharingAllowed: false,
  usedIn: null,
  usedThings: null,
  consents: [QUESTION],
  pending: [],
  requests: [],
  derived: null,
  actions: {
    share: true,
    public: false,
    inherits: false,
    transfer: true,
    trash: true,
    purge: false,
  },
};

const address = { location: new URL(PAGE) };
const network = vi.fn<(url: string) => Promise<Response>>();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const answers = (state: object) =>
  network.mockImplementation(async () => json({ success: true, data: state }));

/** Every element of this component in what another one rendered, with what is around it. */
function find(
  node: ReactNode,
  type: unknown,
  around: ReactElement[] = [],
): { element: ReactElement; around: ReactElement[] }[] {
  if (Array.isArray(node))
    return node.flatMap((one) => find(one as ReactNode, type, around));
  if (!React.isValidElement(node)) return [];
  if (node.type === type) return [{ element: node, around }];
  const { children } = node.props as { children?: ReactNode };
  return find(children, type, [...around, node]);
}

type Dialog = { open: boolean; part?: string | null };

/** The page of a thing is loaded: the button of the Lab, with the shared button in it. */
function loadPage() {
  const button = ThingAccessButton({ type: "note", id: ID, linkUrl: PAGE });
  const shared = button.type as (props: object) => ReactElement;
  const render = hooks.mount();
  return () => {
    const [dialog] = find(
      render(shared, button.props as object),
      AccessDialog,
    );
    return dialog.element as ReactElement<Dialog>;
  };
}

/** Time for the answer of the list to arrive. */
const settle = () => new Promise((done) => setTimeout(done, 20));

beforeEach(() => {
  network.mockReset();
  address.location = new URL(`${PAGE}?tab=a&access=consent`);
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("window", {
    get location() {
      return address.location;
    },
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, to: string) => {
        address.location = new URL(to, address.location);
      },
    },
  });
});

describe("the page of a thing opened from the notice that asks for a yes", () => {
  it("opens the dialog at the block of the questions and takes the word out of the address", async () => {
    answers(OWNER_STATE);
    const page = loadPage();

    expect(page().props.open).toBe(false);
    const dialog = await vi.waitFor(() => {
      const now = page();
      expect(now.props.open).toBe(true);
      return now;
    });
    expect(dialog.props.part).toBe("consent");
    expect(address.location.href).toBe(`${PAGE}?tab=a`);
    expect(network.mock.calls[0][0]).toBe(`/api/access/note/${ID}`);

    // What the open dialog shows once it has read the list.
    const opened = AccessDialog(
      dialog.props as Parameters<typeof AccessDialog>[0],
    ) as ReactElement;
    const inner = hooks.mount();
    const body = () =>
      inner(opened.type as (props: object) => ReactElement, opened.props as object);
    const block = await vi.waitFor(() => {
      const [found] = find(body(), AccessConsents);
      expect(found).toBeDefined();
      return found;
    });
    expect((block.element.props as { consents: unknown }).consents).toEqual([
      QUESTION,
    ]);
    // The block is the place the dialog was asked to start at.
    const place = block.around.at(-1) as ReactElement<{ tabIndex?: number }>;
    expect(place.props.tabIndex).toBe(-1);
  });

  it("does not open it again when the page is loaded again", async () => {
    answers(OWNER_STATE);
    const first = loadPage();
    first();
    await vi.waitFor(() => expect(first().props.open).toBe(true));
    network.mockClear();

    const again = loadPage();
    again();
    await settle();
    expect(again().props.open).toBe(false);
    expect(network).not.toHaveBeenCalled();
  });

  it.each([
    [
      "only reads the thing",
      () => answers({ ...OWNER_STATE, myLevel: "see", myRequest: null }),
    ],
    [
      "has no level on it",
      () =>
        network.mockImplementation(async () =>
          json({ success: false, error: { code: "NOT_FOUND" } }, 404),
        ),
    ],
  ])("opens nothing for a person who %s", async (_who, answer) => {
    answer();
    const page = loadPage();
    page();
    await settle();

    expect(network).toHaveBeenCalledTimes(1);
    expect(page().props.open).toBe(false);
    expect(address.location.search).toBe("?tab=a&access=consent");
  });
});

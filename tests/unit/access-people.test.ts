import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { OnBehalfClaimsAny } from "@/lib/doors/on-behalf";
import { accessRegistry } from "@/lib/access/registry";
import {
  callerFromClaims,
  levelOf,
  thingFromRow,
} from "@/lib/platform-client/core/access-list";
import type { AccessContext } from "@/lib/platform-client/core/types";
import {
  CALLER_OPTIONS,
  apiKeyAccessContext,
  ownJobCaller,
} from "@/lib/platform/access";

/**
 * Work without a person (Dev #453, contract 24x.10, 24x.11 and 24x.21): who may
 * import the answers about people, what this Lab itself sees, and the switch for
 * another product that asks without a person. On real rows:
 * tests/db/ask-again.db.test.ts.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";

type Sources = Readonly<Record<string, string>>;

/** Comments may name the file. `//` inside an address stays. */
const withoutComments = (text: string): string =>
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

function importProblems(sources: Sources): string[] {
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

const real = (): Sources =>
  Object.fromEntries(
    readdirSync("src", { recursive: true, encoding: "utf8" })
      .map((name) => `src/${name.replaceAll("\\", "/")}`)
      .filter((name) => /\.[cm]?[jt]sx?$/.test(name))
      .map((name) => [name, readFileSync(name, "utf8")]),
  );

describe("who may ask about people who are not here", () => {
  it("no page, route, action or browser file does", () => {
    const sources = real();
    expect(Object.keys(sources).length).toBeGreaterThan(200);
    // The rule reads the import that is right to be there.
    expect(PEOPLE.test(sources["src/lib/access/load.ts"])).toBe(true);
    expect(importProblems(sources)).toEqual([]);
  });

  it.each([
    [
      "src/app/api/v1/x/route.ts",
      `import { personsMay } from "@/lib/access/people";`,
    ],
    [
      "src/app/(app)/x/page.tsx",
      `const { whoHears } = await import("@/lib/access/people");`,
    ],
    ["src/app/x/route.ts", `import * as p from "../../lib/access/people";`],
    [
      "src/server/actions/x.ts",
      `import {\n  peopleBehind,\n} from '@/lib/access/people';`,
    ],
    [
      "src/components/x.tsx",
      `"use client";\nimport { principalMay } from "@/lib/access/people";`,
    ],
    [
      "src/lib/x.ts",
      `// an action\n"use server";\nimport "@/lib/access/people";`,
    ],
    ["src/lib/x.ts", `export { personsMay } from "@/lib/access/people";`],
    ["src/lib/access/x.ts", `export * from "./people";`],
    [
      "src/app/api/v1/x/route.ts",
      `import { ownJobCaller } from "@/lib/platform/access";`,
    ],
    [
      "src/server/actions/x.ts",
      `import * as access from "@/lib/platform/access"; access.ownJobCaller(org);`,
    ],
  ])("%s with %j is red", (file, text) => {
    expect(importProblems({ [file]: text })).toHaveLength(1);
  });

  it("a service and a job may, and a comment is no import", () => {
    expect(
      importProblems({
        "src/server/services/x.ts": `import { whoHears } from "@/lib/access/people";`,
        "src/server/jobs/x.ts": `import { ownJobCaller } from "@/lib/platform/access";`,
        "src/app/x/route.ts": `/* from "@/lib/access/people" */\n// ownJobCaller\nimport { people } from "@/lib/people";`,
      }),
    ).toEqual([]);
  });
});

/** A note with these entries, owned by Anna. */
const note = (...entries: string[]) =>
  thingFromRow(
    accessRegistry,
    "note",
    {
      id: "55555555-5555-4555-8555-555555555555",
      organisationId: ORG,
      ownerUserId: ANNA,
      managedBy: null,
      inherits: false,
      accessKeys: [`user:${ANNA}=own`, ...entries],
      accessVersion: 1,
      deletedAt: null,
      deletedBy: null,
      createdBy: ANNA,
      firstSharedAt: null,
      privateHistory: "known",
      createdAt: new Date(),
      title: "A title",
      purgeAfter: null,
      lockedAt: null,
    },
    ORG,
  );
const COMPANY = note(`org:${ORG}=change`);
const PRIVATE = note();

describe("this Lab at work, with nobody behind it", () => {
  const caller = ownJobCaller(ORG);

  it("carries its own name and nothing of the company", () => {
    expect(caller).toMatchObject({
      callerKind: "service",
      personUserId: null,
      keyId: null,
      humanPresent: false,
    });
    expect(caller.principals).toEqual([`runs:${ORG}`, `svc:examplelab:${ORG}`]);
    expect(levelOf(COMPANY, ORG, caller)).toBeNull();
    expect(levelOf(PRIVATE, ORG, caller)).toBeNull();
    expect(levelOf(note(`svc:examplelab:${ORG}=use`), ORG, caller)).toBe("use");
  });
});

describe("another product that asks without a person", () => {
  const ask = (over: object, oldSightWithoutPerson?: boolean) =>
    callerFromClaims(
      {
        org: ORG,
        cp: "summarizelab",
        iat: Math.floor(Date.now() / 1000),
        ...over,
      } as OnBehalfClaimsAny,
      {
        person: async (organisationId, createdByUserId) =>
          apiKeyAccessContext({
            organisationId,
            createdByUserId,
          }) as AccessContext,
        organisationHasProduct: async () => true,
      },
      {
        ...CALLER_OPTIONS,
        ...(oldSightWithoutPerson === undefined
          ? {}
          : { oldSightWithoutPerson }),
      },
    );
  const seen = async (over: object, old?: boolean) => {
    const caller = await ask(over, old);
    return [COMPANY, PRIVATE].map((one) => levelOf(one, ORG, caller));
  };

  it("sees no company things: the template leaves the switch off", async () => {
    expect(CALLER_OPTIONS.oldSightWithoutPerson).toBeUndefined();
    expect(await seen({})).toEqual([null, null]);
  });

  it("with the switch on it sees them again, and nothing private", async () => {
    expect(await seen({}, true)).toEqual(["change", null]);
  });

  it.each(["private", "collection", "organisation"] as const)(
    "the switch changes nothing for an agent (%s)",
    async (level) => {
      const agt = { id: AGENT, level, owner: ANNA, col: AGENT };
      expect(await ask({ agt }, true)).toEqual(await ask({ agt }, false));
    },
  );

  it("nor for a token that names a person", async () => {
    expect(await ask({ sub: ANNA }, true)).toEqual(
      await ask({ sub: ANNA }, false),
    );
  });
});

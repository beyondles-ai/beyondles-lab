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

import {
  importsPeople,
  peopleImportProblems,
  type PeopleSources,
} from "../support/people-check";

/**
 * Work without a person (Dev #453, contract 24x.10, 24x.11 and 24x.21): who may
 * import the answers about people, what this Lab itself sees, and the switch for
 * another product that asks without a person. On real rows:
 * tests/db/ask-again.db.test.ts.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";

const real = (): PeopleSources =>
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
    expect(importsPeople(sources["src/lib/access/load.ts"])).toBe(true);
    expect(peopleImportProblems(sources)).toEqual([]);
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
    expect(peopleImportProblems({ [file]: text })).toHaveLength(1);
  });

  it.each([
    [
      "src/app/api/v1/x/route.ts",
      `import { privateAccountsOf } from "@/lib/access/hand-over";`,
    ],
    [
      "src/app/(app)/x/page.tsx",
      `const { neverShared } = await import("@/lib/access/hand-over");`,
    ],
    [
      "src/server/actions/x.ts",
      `import * as h from "../../lib/access/hand-over";`,
    ],
    [
      "src/lib/x.ts",
      `"use server";\nimport { handOver } from "@/lib/access/hand-over";`,
    ],
    [
      "src/lib/x.ts",
      `export { privateAccountsOf } from "@/lib/access/hand-over";`,
    ],
    ["src/lib/access/x.ts", `export * from "./hand-over";`],
  ])(
    "%s with %j is red: it names what a person has and asks nobody",
    (file, text) => {
      expect(peopleImportProblems({ [file]: text })).toHaveLength(1);
    },
  );

  it("the services of a hand-over and of a deletion may, and a route that only says the word", () => {
    const sources = real();
    for (const file of [
      "src/server/services/platform-reassign.ts",
      "src/server/services/platform-delete-member.ts",
    ]) {
      expect(sources[file]).toContain("@/lib/access/hand-over");
      expect(peopleImportProblems({ [file]: sources[file]! })).toEqual([]);
    }
    expect(
      peopleImportProblems({
        "src/app/x/route.ts": `// see "@/lib/access/hand-over"\nconst text = "The hand-over failed.";`,
      }),
    ).toEqual([]);
  });

  it("a service and a job may, and a comment is no import", () => {
    expect(
      peopleImportProblems({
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

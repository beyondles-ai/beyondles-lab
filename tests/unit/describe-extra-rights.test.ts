import { describe, expect, it, vi } from "vitest";

/**
 * `GET /api/mcp/describe` with a Lab-owned extra right
 * (src/lib/describe-extra.ts, check 35l). A tool whose real call also needs a
 * right the scopes do not carry (for example a publish right that a token never
 * has) says `available: false` instead of being promised and then refused with
 * 403. The rule can only take availability away: it never opens a tool the
 * scopes do not cover, and a rule that throws counts as "no".
 */

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({ scopes: ["read", "write"] as string[], via: "api-key" as string }));

vi.mock("@/lib/api-auth", () => ({
  requireApiKey: async () => ({ scopes: h.scopes, via: h.via, kind: "user", createdByUserId: "u1", access: {} }),
  mcpEnabled: () => true,
  MCP_DISABLED_MESSAGE: "off",
}));
vi.mock("@/lib/mcp/server", () => ({ MCP_SERVER_VERSION: "1.0.0" }));
vi.mock("@/lib/describe-extra", () => ({
  TOOL_EXTRA_RIGHTS: {
    lab_publish_thing: (caller: { via: string }) => caller.via === "api-key",
    lab_broken: () => {
      throw new Error("boom");
    },
    lab_list_things: () => true,
  },
}));
vi.mock("@/server/functions.manifest", () => ({
  FUNCTIONS: {
    listThings: { service: "things", scopes: ["read"], mcp: { tool: "lab_list_things" } },
    publishThing: { service: "things", scopes: ["write"], mcp: { tool: "lab_publish_thing" } },
    broken: { service: "things", scopes: ["read"], mcp: { tool: "lab_broken" } },
  },
}));
vi.mock("@/lib/mcp/catalog", () => {
  const tool = (name: string, scope: string) => ({ name, scopes: [scope], access: "read", idempotent: true, title: { de: name, en: name }, description: name, inputSchema: { type: "object", properties: {} }, toCall: () => ({ method: "GET", path: "/" }) });
  const TOOL_DEFINITIONS = [tool("lab_list_things", "read"), tool("lab_publish_thing", "write"), tool("lab_broken", "read")];
  return { TOOL_DEFINITIONS, TOOLS_BY_NAME: new Map(TOOL_DEFINITIONS.map((t) => [t.name, t])) };
});

import { GET } from "@/app/api/mcp/describe/route";
import { describeExtraFindings } from "../../scripts/support/lab-extensions.mjs";

async function availability(): Promise<Record<string, boolean>> {
  const res = await GET(new Request("https://lab.test/api/mcp/describe"));
  const body = (await res.json()) as { tools: { name: string; available: boolean }[] };
  return Object.fromEntries(body.tools.map((t) => [t.name, t.available]));
}

describe("describe route and Lab-owned extra rights", () => {
  it("hides a tool whose extra right the caller lacks; a throwing rule says no", async () => {
    h.scopes = ["read", "write"];
    h.via = "on-behalf";
    expect(await availability()).toEqual({ lab_list_things: true, lab_publish_thing: false, lab_broken: false });
    h.via = "api-key";
    expect((await availability()).lab_publish_thing).toBe(true);
  });

  it("never opens a tool the scopes do not cover", async () => {
    h.scopes = [];
    h.via = "api-key";
    expect(Object.values(await availability())).toEqual([false, false, false]);
  });
});

describe("check 35l: describe-extra.ts", () => {
  const file = (text: string, rel = "src/lib/describe-extra.ts") => [{ rel, text }];

  it("passes a type-only import and plain predicates", () => {
    expect(
      describeExtraFindings(
        file(
          'import type { DescribeCaller } from "@/lib/api-auth";\nexport const TOOL_EXTRA_RIGHTS: Record<string, (c: DescribeCaller) => boolean> = {\n  lab_publish: (c) => c.via === "api-key",\n};\n',
        ),
      ),
    ).toEqual([]);
    expect(describeExtraFindings([])).toEqual([]);
  });

  it("fails imports, async rules, network or env reads, and readers outside the describe route", () => {
    const findings = describeExtraFindings([
      ...file('import { db } from "@/lib/db";\nexport const TOOL_EXTRA_RIGHTS = { a: async () => (await fetch("x")).ok, b: () => !!process.env.X };\n'),
      { rel: "src/server/services/x.ts", text: 'import { TOOL_EXTRA_RIGHTS } from "@/lib/describe-extra";\n' },
    ]).join("\n");
    expect(findings).toMatch(/imports @\/lib\/db/);
    expect(findings).toMatch(/async/);
    expect(findings).toMatch(/process\.env/);
    expect(findings).toMatch(/src\/server\/services\/x\.ts/);
    expect(describeExtraFindings(file("export const X = {};\n")).join()).toMatch(/TOOL_EXTRA_RIGHTS/);
  });

  it("fails imports hidden behind a comment, side-effect imports and the bracket form of process", () => {
    const ok = "export const TOOL_EXTRA_RIGHTS = {};\n";
    expect(describeExtraFindings(file('/**/ import { db } from "@/lib/db";\n' + ok)).join()).toMatch(/1: imports @\/lib\/db/);
    expect(describeExtraFindings(file('import "@/lib/db";\n' + ok)).join()).toMatch(/1: imports @\/lib\/db/);
    expect(describeExtraFindings(file('export const TOOL_EXTRA_RIGHTS = { t: () => process["env"].Y === "1" };\n')).join()).toMatch(/process/);
    expect(describeExtraFindings(file("export const TOOL_EXTRA_RIGHTS = { t: () => Boolean((globalThis as any).x) };\n")).join()).toMatch(/globalThis/);
  });
});

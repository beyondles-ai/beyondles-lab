import { describe, expect, it, vi } from "vitest";

/**
 * Legacy tools kept as SEPARATE catalogue entries with their own argument
 * shape (round 6, item e; docs/FRAME.md 7c, check 35e). `legacyOf` ties the
 * entry to the tool it stands for: `/api/mcp/describe` resolves its area
 * through that tool's manifest entry, the parity test leaves it to
 * `legacyToolProblems`, and every rule there holds in the real Lab.
 */

const h = vi.hoisted(() => ({ scopes: ["things:read"] as string[] }));

vi.mock("@/lib/api-auth", () => ({ requireApiKey: async () => ({ scopes: h.scopes }), mcpEnabled: () => true, MCP_DISABLED_MESSAGE: "off" }));
vi.mock("@/lib/mcp/server", () => ({ MCP_SERVER_VERSION: "1.0.0" }));
vi.mock("@/lib/describe-extra", () => ({ TOOL_EXTRA_RIGHTS: {} }));
vi.mock("@/server/functions.manifest", () => ({
  FUNCTIONS: {
    listSources: {
      service: "things",
      area: "things",
      scopes: ["read"],
      rest: { method: "GET", path: "/api/v1/things/{thingId}/sources" },
      mcp: { tool: "lab_source_list" },
    },
  },
}));
vi.mock("@/lib/mcp/catalog", () => {
  const tool = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    scopes: ["read"],
    access: "read",
    idempotent: true,
    title: { de: name, en: name },
    description: name,
    inputSchema: { type: "object", properties: {} },
    toCall: (a: Record<string, string>) => ({ method: "GET", path: `/api/v1/things/${a.thingId ?? a.id}/sources` }),
    ...extra,
  });
  const TOOL_DEFINITIONS = [
    tool("lab_source_list"),
    // The old tool: its own entry, `id` instead of `thingId`.
    tool("lab_thing_sources", { legacyOf: "lab_source_list" }),
    // No legacyOf: no entry, no area (fails closed, as before).
    tool("lab_orphan"),
  ];
  return { TOOL_DEFINITIONS, TOOLS_BY_NAME: new Map(TOOL_DEFINITIONS.map((t) => [t.name, t])) };
});

import { GET } from "@/app/api/mcp/describe/route";
import { TOOL_DEFINITIONS } from "@/lib/mcp/catalog";
import { legacyToolProblems, withoutLegacyTools } from "@/lib/mcp/legacy-tools";
import { FUNCTIONS } from "@/server/functions.manifest";

async function availability(): Promise<Record<string, boolean>> {
  const res = await GET(new Request("https://lab.test/api/mcp/describe"));
  const body = (await res.json()) as { tools: { name: string; available: boolean }[] };
  return Object.fromEntries(body.tools.map((t) => [t.name, t.available]));
}

describe("describe: a legacy tool that is its own entry", () => {
  it("resolves to its area through the manifest entry of the tool it stands for", async () => {
    h.scopes = ["things:read"];
    expect(await availability()).toEqual({ lab_source_list: true, lab_thing_sources: true, lab_orphan: false });
  });

  it("another area covers neither; broad read covers both", async () => {
    h.scopes = ["other:read"];
    expect(await availability()).toEqual({ lab_source_list: false, lab_thing_sources: false, lab_orphan: false });
    h.scopes = ["read"];
    expect(await availability()).toEqual({ lab_source_list: true, lab_thing_sources: true, lab_orphan: true });
  });

  it("the parity test sees the catalogue without legacy entries", () => {
    expect(withoutLegacyTools(TOOL_DEFINITIONS).map((t) => t.name)).toEqual(["lab_source_list", "lab_orphan"]);
  });

  it("the fixture passes the rules", () => {
    expect(legacyToolProblems(TOOL_DEFINITIONS, FUNCTIONS)).toEqual([]);
  });
});

describe("legacyToolProblems: what still fails", () => {
  const base = TOOL_DEFINITIONS[0]!;
  const call = base.toCall;
  const legacy = (extra: Record<string, unknown>) => [base, { ...base, name: "lab_old", legacyOf: "lab_source_list", ...extra }];

  it("an unknown target, wider or narrower scopes, a weaker access, another route, aliases", () => {
    expect(legacyToolProblems(legacy({ legacyOf: "lab_nothing" }), FUNCTIONS)).toEqual([
      "legacy tool lab_old: legacyOf lab_nothing is no tool of the catalogue",
      "legacy tool lab_old: legacyOf lab_nothing is no tool of the functions manifest",
    ]);
    expect(legacyToolProblems(legacy({ scopes: [] }), FUNCTIONS)).toEqual([
      "legacy tool lab_old: declares scopes [], its function [read]",
    ]);
    expect(legacyToolProblems([{ ...base, access: "write" }, { ...base, name: "lab_old", legacyOf: "lab_source_list" }], FUNCTIONS)).toEqual([
      "legacy tool lab_old: access read is weaker than write of lab_source_list",
    ]);
    expect(
      legacyToolProblems(legacy({ toCall: () => ({ method: "DELETE", path: "/api/v1/things/x" }) }), FUNCTIONS),
    ).toEqual(["legacy tool lab_old: calls DELETE /api/v1/things/x, not GET /api/v1/things/{thingId}/sources of lab_source_list"]);
    expect(legacyToolProblems(legacy({ aliases: ["lab_older"] }), FUNCTIONS)).toEqual([
      "legacy tool lab_old: carries aliases; a legacy entry has none",
    ]);
    expect(call).toBeTypeOf("function");
  });

  it("a legacy entry of a legacy entry, or one that is a manifest tool itself", () => {
    const chain = [base, { ...base, name: "lab_old", legacyOf: "lab_source_list" }, { ...base, name: "lab_older", legacyOf: "lab_old" }];
    expect(legacyToolProblems(chain, FUNCTIONS)).toContain("legacy tool lab_older: legacyOf lab_old is a legacy tool itself");
    expect(legacyToolProblems([{ ...base, legacyOf: "lab_source_list" }], FUNCTIONS)).toContain(
      "legacy tool lab_source_list: legacyOf names itself",
    );
  });
});

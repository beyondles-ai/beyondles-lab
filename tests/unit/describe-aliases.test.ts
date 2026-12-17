import { describe, expect, it, vi } from "vitest";

/**
 * `GET /api/mcp/describe` with a Lab whose tool keeps a legacy name in
 * `aliases` on its catalogue entry (the one place for it, check 35e): the
 * alias is listed as its own tool "(old name)" and belongs to the same
 * function, so an area scope covers it exactly as it covers the tool. A tool
 * without any manifest entry stays unavailable to an area scope (fails closed).
 */

const h = vi.hoisted(() => ({ scopes: ["things:read"] as string[] }));

vi.mock("@/lib/api-auth", () => ({ requireApiKey: async () => ({ scopes: h.scopes }), mcpEnabled: () => true, MCP_DISABLED_MESSAGE: "off" }));
vi.mock("@/lib/mcp/server", () => ({ MCP_SERVER_VERSION: "1.0.0" }));
vi.mock("@/server/functions.manifest", () => ({
  FUNCTIONS: {
    listThings: { service: "things", area: "things", scopes: ["read"], mcp: { tool: "lab_list_things" } },
    getThing: { service: "things", area: "things", scopes: ["read"], mcp: { tool: "lab_get_thing" } },
    hidden: { service: "things", area: "things", scopes: ["read"], mcp: { excluded: "screen only" } },
  },
}));
vi.mock("@/lib/mcp/catalog", () => {
  const tool = (name: string, aliases?: string[]) => ({ name, ...(aliases ? { aliases } : {}), scopes: ["read"], access: "read", idempotent: true, title: { de: name, en: name }, description: name, inputSchema: { type: "object", properties: {} }, toCall: () => ({ method: "GET", path: "/" }) });
  // "lab_get_thing" as an alias of another tool is never listed twice (the real tool wins).
  const TOOL_DEFINITIONS = [tool("lab_list_things", ["lab_old_list_things", "lab_get_thing"]), tool("lab_get_thing"), tool("lab_orphan")];
  return { TOOL_DEFINITIONS, TOOLS_BY_NAME: new Map(TOOL_DEFINITIONS.map((t) => [t.name, t])) };
});

import { GET } from "@/app/api/mcp/describe/route";

async function described(): Promise<{ name: string; available: boolean; title?: { en?: string } }[]> {
  const res = await GET(new Request("https://lab.test/api/mcp/describe"));
  return ((await res.json()) as { tools: { name: string; available: boolean; title?: { en?: string } }[] }).tools;
}
async function availability(): Promise<Record<string, boolean>> {
  return Object.fromEntries((await described()).map((t) => [t.name, t.available]));
}

describe("describe route and MCP aliases", () => {
  it("an area scope covers a tool and its catalogue alias alike; a tool without an entry stays closed", async () => {
    h.scopes = ["things:read"];
    expect(await availability()).toEqual({
      lab_list_things: true,
      lab_old_list_things: true,
      lab_get_thing: true,
      lab_orphan: false,
    });
    expect((await described()).filter((t) => t.name === "lab_get_thing")).toHaveLength(1);
  });

  it("an area scope of another area covers none of them", async () => {
    h.scopes = ["other:read"];
    expect(Object.values(await availability())).toEqual([false, false, false, false]);
  });
});

import { MCP_DISABLED_MESSAGE, mcpEnabled, requireApiKey, type DescribeCaller } from "@/lib/api-auth";
import { TOOL_EXTRA_RIGHTS } from "@/lib/describe-extra";
import { ApiError, apiJson, withErrorEnvelope } from "@/lib/api-errors";
import { LAB_KEY, LAB_NAME, TOOL_PREFIX } from "@/lib/lab";
import { TOOLS_BY_NAME, TOOL_DEFINITIONS } from "@/lib/mcp/catalog";
import { hasScopesFor } from "@/lib/scopes";
import { FUNCTIONS, type FunctionEntry } from "@/server/functions.manifest";
import { MCP_SERVER_VERSION } from "@/lib/mcp/server";
import { describeToolDoor } from "@/lib/tool-door/describe";

/**
 * `GET /api/mcp/describe` — what this Lab's tool door offers, in one answer
 * (connection layer contract, stage 6, 2.4): every tool with its title in
 * German and English, what it does (`access`, `idempotent`, `capability`) and
 * whether the caller's credential covers it (`available`).
 *
 * Same credential and checks as `POST /api/mcp` (an `x-api-key` of this Lab
 * or a Beyondles key, release gate included, or an on-behalf token for this
 * Lab). Errors come in
 * the Lab's own JSON envelope (`src/lib/api-errors.ts`). The middleware lets
 * it through as part of `/api/mcp`.
 */
export const dynamic = "force-dynamic";

/**
 * Tool name -> its manifest entry, so availability uses the same check as the
 * REST door (`requireScope`): the tool's scopes with the function's area
 * (card #495). The parity test keeps tool and manifest scopes equal. A Lab
 * that keeps legacy tool names lists them as `mcp.aliases` of the entry; an
 * alias belongs to the same function and area as its tool. A tool name with no
 * entry has no area, so an area scope never covers it (fails closed).
 */
const ENTRY_BY_TOOL = new Map<string, FunctionEntry>(
  Object.values(FUNCTIONS as Record<string, FunctionEntry>).flatMap((entry) => {
    if (!("tool" in entry.mcp)) return [];
    const aliases = (entry.mcp as { aliases?: unknown }).aliases;
    const names = [entry.mcp.tool, ...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === "string") : [])];
    return names.map((name) => [name, entry] as const);
  }),
);

/** No rule = allowed; a rule that throws or answers anything but `true` = no. */
function extraRightAllows(name: string, caller: DescribeCaller): boolean {
  if (!Object.prototype.hasOwnProperty.call(TOOL_EXTRA_RIGHTS, name)) return true;
  try {
    return TOOL_EXTRA_RIGHTS[name](caller) === true;
  } catch {
    // A broken rule must not promise a tool: fail closed.
    return false;
  }
}

export async function GET(request: Request): Promise<Response> {
  return withErrorEnvelope(async () => {
    if (!mcpEnabled()) throw new ApiError(503, "mcp_disabled", MCP_DISABLED_MESSAGE);
    const key = await requireApiKey(request);
    return apiJson(
      describeToolDoor({
        product: LAB_KEY,
        name: LAB_NAME,
        version: MCP_SERVER_VERSION,
        toolPrefix: TOOL_PREFIX,
        appUrl: process.env.NEXT_PUBLIC_APP_URL ?? null,
        tools: TOOL_DEFINITIONS,
        // Available = the caller's credential covers the tool's scopes, with the
        // area substitution of its manifest entry (#495), as at the REST door.
        // AND the Lab's extra right (src/lib/describe-extra.ts, check 35l):
        // it can only take availability away.
        isAvailable: (name) =>
          hasScopesFor(key.scopes, {
            scopes: TOOLS_BY_NAME.get(name)?.scopes ?? [],
            area: ENTRY_BY_TOOL.get(name)?.area,
          }) && extraRightAllows(name, key),
      }),
    );
  });
}

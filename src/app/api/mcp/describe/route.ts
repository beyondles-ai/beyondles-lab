import { MCP_DISABLED_MESSAGE, mcpEnabled, requireApiKey, type DescribeCaller } from "@/lib/api-auth";
import { TOOL_EXTRA_RIGHTS } from "@/lib/describe-extra";
import { ApiError, apiJson, withErrorEnvelope } from "@/lib/api-errors";
import { LAB_KEY, LAB_NAME, TOOL_PREFIX } from "@/lib/lab";
import { TOOLS_BY_NAME, TOOL_DEFINITIONS, type ToolDefinition } from "@/lib/mcp/catalog";
import { manifestToolOf } from "@/lib/mcp/legacy-tools";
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
 * (card #495). The parity test keeps tool and manifest scopes equal. Legacy
 * tool names live in one place, `aliases` on the catalogue entry (check 35e):
 * each is described as its own tool "(old name)", as in `tools/list`, and
 * belongs to the same function, scopes and area as its tool. An alias equal to
 * a real tool name is never listed (the real tool wins). A legacy tool kept
 * as its own entry (`legacyOf`, src/lib/mcp/legacy-tools.ts) belongs to the
 * entry of the tool it stands for, and that tool's extra right applies too.
 * A tool name with no entry has no area, so an area scope never covers it
 * (fails closed).
 */
const ENTRY_BY_TOOL = new Map<string, FunctionEntry>(
  Object.values(FUNCTIONS as Record<string, FunctionEntry>).flatMap((entry) =>
    "tool" in entry.mcp ? [[entry.mcp.tool, entry] as const] : [],
  ),
);
const REAL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));
/** Every described name (tool or alias) -> the tool it runs. */
const TOOL_BY_NAME = new Map<string, ToolDefinition>([
  ...TOOL_DEFINITIONS.flatMap((t) => (t.aliases ?? []).filter((a) => !REAL_NAMES.has(a)).map((a) => [a, t] as const)),
  ...TOOLS_BY_NAME,
]);
const DESCRIBED_TOOLS: ToolDefinition[] = TOOL_DEFINITIONS.flatMap((t) => [
  t,
  ...(t.aliases ?? [])
    .filter((a) => !REAL_NAMES.has(a))
    .map((a) => ({ ...t, name: a, aliases: undefined, title: { de: `${t.title.de} (alter Name)`, en: `${t.title.en} (old name)` } })),
]);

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
        tools: DESCRIBED_TOOLS,
        // Available = the caller's credential covers the tool's scopes, with the
        // area substitution of its manifest entry (#495), as at the REST door.
        // AND the Lab's extra right (src/lib/describe-extra.ts, check 35l):
        // it can only take availability away.
        isAvailable: (name) => {
          const tool = TOOL_BY_NAME.get(name);
          if (!tool) return false;
          return (
            hasScopesFor(key.scopes, { scopes: tool.scopes, area: ENTRY_BY_TOOL.get(manifestToolOf(tool))?.area }) &&
            extraRightAllows(manifestToolOf(tool), key) &&
            extraRightAllows(tool.name, key) &&
            extraRightAllows(name, key)
          );
        },
      }),
    );
  });
}

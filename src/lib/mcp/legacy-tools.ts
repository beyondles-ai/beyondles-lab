import { isExcluded } from "@/lib/doors/manifest";
import { matchesTemplate } from "@/lib/doors/parity";

/**
 * Legacy tools that are SEPARATE catalogue entries (docs/FRAME.md 7c,
 * check 35e). A tool an older agent still calls under an old name with its
 * OWN argument shape cannot be a plain alias (an alias runs the new tool with
 * the new arguments). It stays its own entry in `src/lib/mcp/catalog.ts` and
 * names the tool it stands for in `legacyOf`. It then belongs to that tool's
 * manifest entry: same function, same area, same scopes, same route. It is
 * never a manifest entry of its own and never carries aliases.
 *
 * `legacyToolProblems` is the run-time half of the rule (a frame test runs it
 * on every Lab); check 35e is the text half.
 */

interface CatalogueTool {
  name: string;
  legacyOf?: string;
  aliases?: readonly string[];
  scopes: readonly string[];
  access?: string;
  toCall?: (args: never) => { method: string; path: string };
}

interface ManifestEntry {
  scopes: readonly string[];
  area?: string;
  rest: unknown;
  mcp: unknown;
}

/** The manifest tool name a catalogue entry belongs to: its own, or the one it is a legacy entry of. */
export function manifestToolOf(tool: { name: string; legacyOf?: string }): string {
  return tool.legacyOf ?? tool.name;
}

/** The catalogue without legacy entries: what the parity test compares with the manifest. */
export function withoutLegacyTools<T extends { legacyOf?: string }>(definitions: readonly T[]): T[] {
  return definitions.filter((tool) => tool.legacyOf === undefined);
}

const ACCESS_RANK: Record<string, number> = { read: 0, write: 1, destructive: 2 };

/** Every argument a `toCall` reads is a uuid-shaped sample, so a path can be built. */
const SAMPLE_ARGS = new Proxy({}, { get: () => "00000000-0000-4000-8000-000000000000" });

/** What is wrong with the legacy entries of a catalogue; empty = fine. */
export function legacyToolProblems(
  definitions: readonly CatalogueTool[],
  functions: Readonly<Record<string, ManifestEntry>>,
): string[] {
  const out: string[] = [];
  const byName = new Map(definitions.map((t) => [t.name, t]));
  const entryByTool = new Map<string, ManifestEntry>();
  for (const entry of Object.values(functions)) {
    const mcp = entry.mcp as { tool?: unknown };
    if (!isExcluded(entry.mcp) && typeof mcp?.tool === "string") entryByTool.set(mcp.tool, entry);
  }
  const aliasNames = new Set(definitions.flatMap((t) => [...(t.aliases ?? [])]));

  for (const tool of definitions) {
    if (tool.legacyOf === undefined) continue;
    const where = `legacy tool ${tool.name}`;
    const target = byName.get(tool.legacyOf);
    const entry = entryByTool.get(tool.legacyOf);
    if (tool.legacyOf === tool.name) out.push(`${where}: legacyOf names itself`);
    if (!target) out.push(`${where}: legacyOf ${tool.legacyOf} is no tool of the catalogue`);
    else if (target.legacyOf !== undefined) out.push(`${where}: legacyOf ${tool.legacyOf} is a legacy tool itself`);
    if (!entry) {
      out.push(`${where}: legacyOf ${tool.legacyOf} is no tool of the functions manifest`);
      continue;
    }
    if (entryByTool.has(tool.name)) out.push(`${where}: is a manifest tool itself; a legacy entry has none`);
    if (aliasNames.has(tool.name)) out.push(`${where}: is also an alias; use one of the two`);
    if ((tool.aliases ?? []).length > 0) out.push(`${where}: carries aliases; a legacy entry has none`);
    const want = [...entry.scopes].sort().join(",");
    const have = [...tool.scopes].sort().join(",");
    if (want !== have) out.push(`${where}: declares scopes [${have}], its function [${want}]`);
    if (target && (ACCESS_RANK[tool.access ?? ""] ?? -1) < (ACCESS_RANK[target.access ?? ""] ?? 0)) {
      out.push(`${where}: access ${String(tool.access)} is weaker than ${String(target.access)} of ${target.name}`);
    }
    const rest = entry.rest as { method?: unknown; path?: unknown };
    if (!isExcluded(entry.rest) && typeof rest.path === "string" && tool.toCall) {
      let call: { method: string; path: string } | null = null;
      try {
        call = tool.toCall(SAMPLE_ARGS as never);
      } catch {
        out.push(`${where}: its call could not be built from sample arguments`);
      }
      if (call && (call.method !== rest.method || !matchesTemplate(rest.path, call.path))) {
        out.push(`${where}: calls ${call.method} ${call.path}, not ${String(rest.method)} ${rest.path} of ${tool.legacyOf}`);
      }
    }
  }
  return out;
}

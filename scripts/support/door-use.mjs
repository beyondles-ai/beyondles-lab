/**
 * Blocks 25, 26 and 27 of the frame check: how a Lab uses the platform's AI
 * door (docs/FRAME.md 5.2).
 *
 *  25  token floor: `maxTokens` / `max_tokens` below 1024 fails. Reasoning
 *      models spend part of the budget before they answer; a small cap returns
 *      an empty or cut answer. Ask for a short answer in the prompt instead.
 *  26  no model ids: the platform picks provider and model from `useCase` and
 *      `level`. A literal model id in code or in .env.example pins a model the
 *      platform may retire. (`whisper-` is deliberately not listed: the
 *      speech stack is self-hosted.)
 *  27  door calls only from src/lib/platform/: (a) no literal platform AI,
 *      media, embeddings or mail path in src/ or mcp/ outside the door
 *      client; (b) a page, a layout or a GET-only route never imports a
 *      paying function of the door client (complete, postDoor,
 *      generateImage, transcribe, embed; `import type` and constants pass): a
 *      page view or a crawler would spend money. A route that also exports
 *      POST is not decidable and passes. An indirect call (a page calls a
 *      service that calls complete()) is covered by review, not by this
 *      block. Developer tools under scripts/ (a fake door, a simulation)
 *      serve or probe the paths on purpose and are covered by review.
 *
 * Unit tests next to the code (`*.test.ts`) are left out of 25, 26 and 27:
 * they mock the door's answer, model name included.
 */
import { codeFilesIn, codeLines, grepCode, isTestFile } from "./driver.mjs";

export const TOKEN_FLOOR = 1024;

/**
 * The one Lab-owned file that may probe the platform edge raw (item B1,
 * docs/FRAME.md 7c): it calls only the paths in CONTRACT_PROBE_EDGES
 * (src/lib/platform/door.ts), asks for at most PROBE_MAX_TOKENS, and calls
 * contractProbeAllowed() so it never runs in production unless the contract
 * script sets CONTRACT_CHECK=1.
 */
export const CONTRACT_CHECK_FILE = "src/lib/contract-check.ts";
export const PROBE_MAX_TOKENS = 8;
// /api/llm/route is the free routing question (GET, no generation, no cost).
export const CONTRACT_PROBE_EDGES = ["/api/llm/complete", "/api/embeddings", "/api/llm/route"];

export function tokenFloorFindings(ctx) {
  const out = [];
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/).filter(
    (f) => !isTestFile(f),
  )) {
    for (const { line, n } of codeLines(ctx.read(rel)))
      for (const m of line.matchAll(
        /\b(maxTokens|max_tokens)\s*:\s*([\d_]+)\b/g,
      )) {
        const value = Number(m[2].replace(/_/g, ""));
        if (rel === CONTRACT_CHECK_FILE && value >= 1 && value <= PROBE_MAX_TOKENS)
          continue;
        if (value < TOKEN_FLOOR)
          out.push(
            `${rel}:${n}: ${m[1]}: ${value} is below ${TOKEN_FLOOR}; reasoning models then answer empty or cut. Set at least ${TOKEN_FLOOR} and ask for a short answer in the prompt`,
          );
      }
  }
  return out;
}

/** Model families as they start a model id ("claude-access" as an HTML id is not one). */
const MODELS = String.raw`gpt-\d|gpt-4o|o[1-9]-(?:mini|preview)|claude-(?:\d|opus|sonnet|haiku|instant)|gemini-\d|mistral-|deepseek-|llama-?\d|veo-\d|imagen-\d|dall-e`;
export const MODEL_ID = new RegExp(`["'\`](?:${MODELS})`);
const MODEL_VALUE = new RegExp(
  `^\\s*[A-Z][A-Z0-9_]*\\s*=\\s*["']?(?:${MODELS})`,
);

export function modelIdFindings(ctx) {
  const out = grepCode(
    ctx,
    codeFilesIn(ctx, ["src", "scripts"], /\.(ts|tsx|js|mjs|cjs)$/).filter(
      (f) => !isTestFile(f),
    ),
    (l) => MODEL_ID.test(l),
  ).map(
    ({ rel, n, line }) =>
      `${rel}:${n}: a model id in code (${line}); send { useCase, level } and let the platform choose the model`,
  );
  if (ctx.files.includes(".env.example"))
    for (const { line, n } of codeLines(ctx.read(".env.example"), "sh"))
      if (MODEL_VALUE.test(line))
        out.push(
          `.env.example:${n}: a model id as a setting (${line.trim()}); the platform chooses the model`,
        );
  return out;
}

const DOOR_PATH = /\/api\/(llm\/|media\/|embeddings\b|mail\/send\b)/;
/**
 * The frame's own probes of the door contract call the paths on purpose (they
 * test the door itself); both are pinned by block 18.
 */
export const DOOR_PROBES = [
  "src/server/jobs/contract-edges.ts",
  "scripts/simulate.ts",
];
/** The functions of the door client that spend money; constants, types and helpers do not. */
export const PAYING_FUNCTIONS = [
  "complete",
  "postDoor",
  "generateImage",
  "transcribe",
  "generateSpeech",
  "generateMusic",
  "startVideo",
  "embed",
];
/** The door client's paid modules, by alias or relative path. */
const PAID_MODULE =
  /^(?:@\/lib\/platform\/|(?:\.\.?\/)+(?:[\w-]+\/)*?(?:lib\/)?platform\/)(llm|media|embeddings)$/;

/**
 * Does `code` import a paying function of the door client? `import type`
 * passes; a named import passes unless it names a paying function; a default,
 * namespace or dynamic import of a paid module fails (it reaches all of them).
 */
export function importsPayingFunction(code, rel = "") {
  const resolves = (spec) => {
    if (PAID_MODULE.test(spec)) {
      if (spec.startsWith("@/")) return true;
      // A relative path counts when it lands in src/lib/platform/.
      const base = rel.split("/").slice(0, -1);
      for (const part of spec.split("/")) {
        if (part === "..") base.pop();
        else if (part !== ".") base.push(part);
      }
      return /^src\/lib\/platform\/(llm|media|embeddings)$/.test(
        base.join("/"),
      );
    }
    return false;
  };
  for (const m of code.matchAll(
    /\bimport\s+(type\s+)?([^;]*?)\s+from\s*["']([^"']+)["']/g,
  )) {
    if (m[1] || !resolves(m[3])) continue;
    const clause = m[2];
    const named = /\{([^}]*)\}/.exec(clause);
    const rest = clause.replace(/\{[^}]*\}/, "").replace(/[\s,]/g, "");
    if (rest) return true; // default or namespace import
    const names = (named?.[1] ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p && !/^type\s/.test(p))
      .map((p) => p.split(/\s+as\s+/)[0].trim());
    if (names.some((n) => PAYING_FUNCTIONS.includes(n))) return true;
  }
  for (const m of code.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g))
    if (resolves(m[1])) return true;
  return false;
}
const METHODS = "GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS";

/** The HTTP handlers a route file exports. */
export function exportedMethods(code) {
  const found = new Set();
  for (const m of code.matchAll(
    new RegExp(`export\\s+(?:async\\s+)?function\\s+(${METHODS})\\b`, "g"),
  ))
    found.add(m[1]);
  for (const m of code.matchAll(
    new RegExp(`export\\s+(?:const|let|var)\\s+(${METHODS})\\b`, "g"),
  ))
    found.add(m[1]);
  for (const m of code.matchAll(/export\s*\{([^}]*)\}/g))
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name && new RegExp(`^(${METHODS})$`).test(name)) found.add(name);
    }
  return found;
}

export function doorCallFindings(ctx) {
  const out = [];
  const files = codeFilesIn(ctx, ["src", "mcp"], /\.(ts|tsx|js|mjs|cjs)$/).filter(
    (rel) =>
      !rel.startsWith("src/lib/platform/") &&
      !DOOR_PROBES.includes(rel) &&
      !isTestFile(rel),
  );
  if (files.includes(CONTRACT_CHECK_FILE)) {
    const code = codeLines(ctx.read(CONTRACT_CHECK_FILE))
      .map((l) => l.line)
      .join(" ");
    if (!/\bcontractProbeAllowed\s*\(/.test(code))
      out.push(
        `${CONTRACT_CHECK_FILE}: the contract probe never calls contractProbeAllowed() from src/lib/platform/door.ts; without it the probe could spend money in production`,
      );
  }
  const probeLine = (rel, line) =>
    rel === CONTRACT_CHECK_FILE &&
    [...line.matchAll(/\/api\/[\w/-]+/g)].every((m) =>
      CONTRACT_PROBE_EDGES.includes(m[0]),
    );
  for (const { rel, n, line } of grepCode(ctx, files, (l) => DOOR_PATH.test(l))) {
    if (probeLine(rel, line)) continue;
    if (rel === CONTRACT_CHECK_FILE) {
      out.push(
        `${rel}:${n}: probes a door path that is not in CONTRACT_PROBE_EDGES (${line}); the contract probe may call only ${CONTRACT_PROBE_EDGES.join(", ")}`,
      );
      continue;
    }
    out.push(
      `${rel}:${n}: calls the platform door path directly (${line}); use src/lib/platform/llm.ts, media.ts, embeddings.ts or mail.ts`,
    );
  }
  for (const rel of codeFilesIn(ctx, ["src/app"], /\.(ts|tsx)$/)) {
    const base = rel.split("/").pop();
    const code = codeLines(ctx.read(rel))
      .map((l) => l.line)
      .join("\n");
    if (!importsPayingFunction(code, rel)) continue;
    if (/^(page|layout)\.tsx?$/.test(base))
      out.push(
        `${rel}: a page or layout imports a paid door module (llm, media, embeddings); a page view must never spend money. Call it from a server action or a POST route`,
      );
    else if (/^route\.ts$/.test(base)) {
      const methods = exportedMethods(code);
      if (
        methods.size > 0 &&
        [...methods].every((m) => m === "GET" || m === "HEAD")
      )
        out.push(
          `${rel}: a GET-only route imports a paid door module (llm, media, embeddings); a GET must never spend money. Use POST`,
        );
    }
  }
  return out;
}

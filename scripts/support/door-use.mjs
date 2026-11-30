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
 *      media, embeddings or mail path elsewhere; (b) a page, a layout or a
 *      GET-only route never imports the paid door modules (llm, media,
 *      embeddings): a page view or a crawler would spend money. A route that
 *      also exports POST is not decidable and passes.
 */
import { codeFilesIn, codeLines, grepCode } from "./driver.mjs";

export const TOKEN_FLOOR = 1024;

export function tokenFloorFindings(ctx) {
  const out = [];
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/)) {
    for (const { line, n } of codeLines(ctx.read(rel)))
      for (const m of line.matchAll(
        /\b(maxTokens|max_tokens)\s*:\s*([\d_]+)\b/g,
      )) {
        const value = Number(m[2].replace(/_/g, ""));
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
    codeFilesIn(ctx, ["src", "scripts"], /\.(ts|tsx|js|mjs|cjs)$/),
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
const PAID_IMPORT =
  /from\s*["']@\/lib\/platform\/(llm|media|embeddings)["']|import\(\s*["']@\/lib\/platform\/(llm|media|embeddings)["']\s*\)/;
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
  const files = codeFilesIn(
    ctx,
    ["src", "scripts", "mcp"],
    /\.(ts|tsx|js|mjs|cjs)$/,
  ).filter(
    (rel) => !rel.startsWith("src/lib/platform/") && !DOOR_PROBES.includes(rel),
  );
  for (const { rel, n, line } of grepCode(ctx, files, (l) => DOOR_PATH.test(l)))
    out.push(
      `${rel}:${n}: calls the platform door path directly (${line}); use src/lib/platform/llm.ts, media.ts, embeddings.ts or mail.ts`,
    );
  for (const rel of codeFilesIn(ctx, ["src/app"], /\.(ts|tsx)$/)) {
    const base = rel.split("/").pop();
    const code = codeLines(ctx.read(rel))
      .map((l) => l.line)
      .join("\n");
    if (!PAID_IMPORT.test(code)) continue;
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

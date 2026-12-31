/**
 * Block 3 of the frame check: the CI workflows.
 *
 *   every .github/workflows/*.yml   no `continue-on-error: true`, no `if: false`
 *                                   (a gate that cannot fail is no gate)
 *   ci.yml                          calls beyondles-ci quality-gates@v1, job
 *                                   "Quality Gates · app"; runs on every
 *                                   pull_request (no `branches:` filter, so a
 *                                   stacked PR gets CI too); jobs `app` and
 *                                   `migrations` exist; `app` runs typecheck,
 *                                   lint, unit tests, build and check:frame;
 *                                   the step of the shared check names the
 *                                   Node of package.json (`node:`).
 *
 * An indentation reader, not a YAML parser: comment lines are ignored and only
 * the keys under `on.pull_request` and `jobs` are looked at.
 */
import { codeLines } from "./driver.mjs";

const indentOf = (line) => line.match(/^ */)[0].length;

/** `[{ line, n }]` of the block below the key on line index `i` (deeper indented lines). */
function childLines(lines, i) {
  const base = indentOf(lines[i].line);
  const out = [];
  for (let j = i + 1; j < lines.length; j += 1) {
    const { line } = lines[j];
    if (!line.trim()) continue;
    if (indentOf(line) <= base) break;
    out.push(lines[j]);
  }
  return out;
}

/**
 * The shell commands of every `run:` in `bodyLines` (`run: x`, `- run: x`,
 * `run: |` blocks), split on `&&`, `||`, `;` and new lines, trimmed. `echo`
 * and `printf` lines are dropped, so printing a step never counts as running
 * it.
 */
export function runCommands(bodyLines) {
  const scripts = [];
  for (let i = 0; i < bodyLines.length; i += 1) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(bodyLines[i]);
    if (!m) continue;
    const value = m[2].trim();
    if (/^[|>][-+]?$/.test(value)) {
      const own = indentOf(bodyLines[i]);
      const block = [];
      for (let j = i + 1; j < bodyLines.length; j += 1) {
        if (bodyLines[j].trim() && indentOf(bodyLines[j]) <= own) break;
        block.push(bodyLines[j]);
      }
      scripts.push(block.join("\n"));
    } else scripts.push(value.replace(/^["']|["']$/g, ""));
  }
  return scripts
    .flatMap((s) => s.split(/&&|\|\||;|\n/))
    .map((c) => c.replace(/\s+#.*$/, "").trim())
    .filter((c) => c && !/^(echo|printf)\b/.test(c));
}

export const APP_STEPS = [
  "npm run typecheck",
  "npm run lint",
  "npm test",
  "npm run build",
  "npm run check:frame",
];

/** The first number of `engines.node` in package.json, with the text itself; null when there is none. */
function engineNode(ctx) {
  if (!ctx.exists("package.json")) return null;
  try {
    const range = JSON.parse(ctx.read("package.json"))?.engines?.node;
    const major = /\d+/.exec(String(range ?? ""))?.[0];
    return major ? { major, range } : null;
  } catch {
    return null; // block 19 reports a package.json without engines
  }
}

/**
 * The step of the shared check names the Node of production (`node:`), the
 * same major as package.json: without it the action looks for no function that
 * this Node does not have.
 */
function sharedNodeFindings(ctx, rel, lines) {
  const out = [];
  const engine = engineNode(ctx);
  for (let i = 0; i < lines.length; i += 1) {
    if (!/\buses:\s*["']?beyondles-ai\/beyondles-shared\/check@/.test(lines[i].line))
      continue;
    // The step: from its `- ` to the next line that is not indented deeper.
    let start = i;
    while (
      start > 0 &&
      !(/^\s*-\s/.test(lines[start].line) && indentOf(lines[start].line) <= indentOf(lines[i].line))
    )
      start -= 1;
    const step = [lines[start], ...childLines(lines, start)].map((l) => l.line).join("\n");
    const named = /(?:^[ \t]*(?:-[ \t]+)?|[{,][ \t]*)node:[ \t]*["']?([^\s"',}]*)/m.exec(step)?.[1];
    const at = `${rel}:${lines[i].n}: the shared check step`;
    if (!named)
      out.push(
        `${at} names no Node: add \`with: { node: "${engine?.major ?? "22"}" }\`, so it finds calls that the Node of production does not have`,
      );
    else if (engine && /^\d*/.exec(named)[0] !== engine.major)
      out.push(
        `${at} runs with node "${named}", package.json engines.node is "${engine.range}": use node: "${engine.major}"`,
      );
  }
  return out;
}

export function ciFindings(ctx) {
  const out = [];
  for (const rel of ctx.under(".github/workflows", /\.ya?ml$/)) {
    for (const { line, n } of codeLines(ctx.read(rel), "sh")) {
      if (
        /^\s*-?\s*continue-on-error:\s*(true|["']?\$\{\{\s*true\s*\}\}["']?)\s*$/.test(
          line,
        )
      )
        out.push(
          `${rel}:${n}: continue-on-error: true turns a failing step into a pass; remove it`,
        );
      if (
        /^\s*-?\s*if:\s*(false|["']?\$\{\{\s*false\s*\}\}["']?)\s*$/.test(line)
      )
        out.push(
          `${rel}:${n}: if: false switches a job or step off; remove the job or the condition`,
        );
    }
  }

  const rel = ".github/workflows/ci.yml";
  if (!ctx.exists(rel)) return out; // block 1 reports the missing file
  const lines = codeLines(ctx.read(rel), "sh");
  const code = lines.map((l) => l.line).join("\n");
  if (!code.includes("beyondles-ai/beyondles-ci/quality-gates@v1"))
    out.push(`${rel} does not call beyondles-ai/beyondles-ci/quality-gates@v1`);
  if (!/^\s*name:\s*Quality Gates · app\s*$/m.test(code))
    out.push(
      `${rel}: job is not named "Quality Gates · app" (required-check context)`,
    );
  out.push(...sharedNodeFindings(ctx, rel, lines));

  // on: pull_request without a branch filter.
  const onIndex = lines.findIndex(({ line }) => /^["']?on["']?:/.test(line));
  if (onIndex === -1)
    out.push(`${rel} has no top-level "on:"; it must run on pull_request`);
  else {
    const inline = lines[onIndex].line.replace(/^["']?on["']?:/, "").trim();
    if (inline) {
      if (!/\bpull_request\b/.test(inline))
        out.push(
          `${rel}:${lines[onIndex].n}: "on: ${inline}" does not run on pull_request`,
        );
    } else {
      const children = childLines(lines, onIndex);
      const firstIndent = children.length ? indentOf(children[0].line) : 0;
      const pr = children.find(
        ({ line }) =>
          indentOf(line) === firstIndent && /^\s*pull_request:/.test(line),
      );
      if (!pr)
        out.push(
          `${rel}:${lines[onIndex].n}: "on:" has no pull_request trigger; every PR needs CI`,
        );
      else {
        const prIndex = lines.indexOf(pr);
        const prInline = pr.line.replace(/^\s*pull_request:/, "").trim();
        const filtered =
          /\bbranches(-ignore)?\s*:/.test(prInline) ||
          childLines(lines, prIndex).some(({ line }) =>
            /^\s*branches(-ignore)?\s*:/.test(line),
          );
        if (filtered)
          out.push(
            `${rel}:${pr.n}: pull_request has a branches filter; a stacked PR (base is another feature branch) then gets no CI. Remove "branches:" under pull_request`,
          );
      }
    }
  }

  // jobs app and migrations; the app job runs every gate.
  const jobsIndex = lines.findIndex(({ line }) => /^jobs:\s*$/.test(line));
  if (jobsIndex === -1) out.push(`${rel} has no "jobs:"`);
  else {
    const children = childLines(lines, jobsIndex);
    const jobIndent = children.length ? indentOf(children[0].line) : 0;
    const jobs = children.filter(
      ({ line }) =>
        indentOf(line) === jobIndent && /^\s*[A-Za-z0-9_-]+:\s*$/.test(line),
    );
    const id = (l) => l.line.trim().replace(/:$/, "");
    for (const want of ["app", "migrations"])
      if (!jobs.some((j) => id(j) === want))
        out.push(`${rel}: job "${want}" is missing (required check)`);
    const app = jobs.find((j) => id(j) === "app");
    if (app) {
      const commands = runCommands(
        childLines(lines, lines.indexOf(app)).map((l) => l.line),
      );
      for (const step of APP_STEPS)
        if (
          !commands.some((c) => c === step || c.startsWith(`${step} `))
        )
          out.push(
            `${rel}: job "app" does not run \`${step}\`; add it as a step (run: ${step})`,
          );
    }
  }
  return out;
}

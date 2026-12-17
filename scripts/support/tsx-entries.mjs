/**
 * Block 36 of check-frame (docs/FRAME.md 7, "TypeScript entries outside
 * Next"): every place a Lab starts TypeScript through tsx names the scripts
 * tsconfig, and every long-running tsx entry is load-tested.
 *
 * The frame's platform clients import the `server-only` marker. Only Next
 * resolves it. A process started through tsx (worker, scheduler, scripts,
 * seeds, jobs) gets the stand-in (scripts/support/server-only.ts) only through
 * `--tsconfig scripts/tsconfig.json`; a plain `tsx <file>` crashes at start
 * with "Cannot find module 'server-only'". Unit tests run under vitest, which
 * has its own alias, so they never see the crash.
 *
 * Rule 1 (36a): a tsx call on a `.ts`, `.mts` or `.cts` file names
 * `--tsconfig scripts/tsconfig.json` (or `--tsconfig=...`, `./scripts/...`)
 * before the file. Read in: package.json scripts, shell scripts under
 * scripts/ and ops/, Compose files (docker/, compose files at the root),
 * Dockerfiles, CI workflows. Comments are ignored; `tsx --version`, a
 * JavaScript file and a `.tsx` file name in a path are not calls on a
 * TypeScript entry.
 *
 * Rule 2 (36b): every tsx entry a Compose service's command starts (directly
 * or through `npm run <script>`), and the template's jobs runner
 * scripts/run-job.ts, is named in a test under tests/ that uses the load-test
 * helper tests/support/tsx-entry-load.ts. That test starts the entry with the
 * image's command and fails on "Cannot find module".
 *
 * Text rules on purpose (no parser).
 */

export const SCRIPTS_TSCONFIG = "scripts/tsconfig.json";
export const LOAD_HELPER = "tsx-entry-load";
export const JOBS_RUNNER = "scripts/run-job.ts";

const WHY =
  "the frame's platform clients import `server-only`, which only Next resolves; scripts/tsconfig.json maps it to a stand-in, and without it the process crashes at start with \"Cannot find module 'server-only'\"";

/** A tsx command word: not part of a file name (`page.tsx`) or another word. */
const TSX_WORD = /(?:^|[\s"'`;&|(=])(?:\S*\/)?tsx(?=\s|$)/g;
const TS_FILE = /^(?:\.\/)?[^\s"'`]*\.(?:ts|mts|cts)$/;
const TSCONFIG_ARG = /--tsconfig(?:\s+|=)(?:\.\/)?scripts\/tsconfig\.json(?=\s|$)/;

/** Blanks `#` comments (whole-line or after whitespace) in sh, yml and Dockerfiles. */
export function stripHashComments(line) {
  if (/^\s*#/.test(line)) return "";
  return line.replace(/\s#.*$/, "");
}

/** Exec-form arrays (`["npx", "tsx", "a.ts"]`) and quotes turned into plain words. */
function normalise(line) {
  return line.replace(/"\s*,\s*"/g, " ").replace(/[[\]"']/g, " ");
}

/**
 * The tsx calls on a TypeScript file in one command line:
 * `[{ file, hasTsconfig }]`. Commands are split at `&&`, `||`, `;` and `|`.
 */
export function tsxCalls(line) {
  const calls = [];
  for (const segment of normalise(line).split(/&&|\|\||;|\|/)) {
    TSX_WORD.lastIndex = 0;
    const m = TSX_WORD.exec(segment);
    if (!m) continue;
    const words = segment.slice(m.index + m[0].length).trim().split(/\s+/).filter(Boolean);
    let seen = "";
    for (const word of words) {
      if (TS_FILE.test(word) && !/\.d\.[mc]?ts$/.test(word)) {
        calls.push({ file: word.replace(/^\.\//, ""), hasTsconfig: TSCONFIG_ARG.test(seen + " ") });
        break;
      }
      seen += ` ${word}`;
    }
  }
  return calls;
}

/** Which tracked files are read, and how each line is prepared. */
export function tsxSourceKind(rel) {
  if (rel === "package.json") return "package";
  if (/^(scripts|ops)\/.+\.sh$/.test(rel)) return "hash";
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(rel)) return "hash";
  if (/^docker\/[^/]+\.ya?ml$/.test(rel) || /^(docker-)?compose[^/]*\.ya?ml$/.test(rel)) return "hash";
  if (/(^|\/)Dockerfile[^/]*$/.test(rel) && !rel.startsWith("node_modules/")) return "hash";
  return null;
}

/** Package scripts as `{ name: command }` (an unreadable package.json gives none). */
function packageScripts(text) {
  try {
    return JSON.parse(text).scripts ?? {};
  } catch {
    return {};
  }
}

/**
 * Rule 36a: `files` is `[{ rel, text }]` of the sources `tsxSourceKind` names.
 */
export function tsxTsconfigFindings(files) {
  const findings = [];
  for (const { rel, text } of files) {
    const kind = tsxSourceKind(rel);
    if (kind === "package") {
      const lines = text.split(/\r?\n/);
      for (const [name, command] of Object.entries(packageScripts(text))) {
        for (const call of tsxCalls(String(command))) {
          if (call.hasTsconfig) continue;
          const at = lines.findIndex((l) => l.includes(`"${name}"`)) + 1;
          findings.push(
            `[36a] package.json:${at}: script "${name}" starts ${call.file} through tsx without \`--tsconfig ${SCRIPTS_TSCONFIG}\`. Add it (tsx --tsconfig ${SCRIPTS_TSCONFIG} ${call.file}): ${WHY}.`,
          );
        }
      }
      continue;
    }
    if (kind !== "hash") continue;
    text.split(/\r?\n/).forEach((raw, i) => {
      for (const call of tsxCalls(stripHashComments(raw))) {
        if (call.hasTsconfig) continue;
        findings.push(
          `[36a] ${rel}:${i + 1}: starts ${call.file} through tsx without \`--tsconfig ${SCRIPTS_TSCONFIG}\`. Add it (tsx --tsconfig ${SCRIPTS_TSCONFIG} ${call.file}): ${WHY}.`,
        );
      }
    });
  }
  return findings;
}

/** `command:` values of Compose services (inline, folded and list forms): `[{ line, text }]`. */
export function composeCommands(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:command|entrypoint):\s*(.*)$/.exec(stripHashComments(lines[i]));
    if (!m) continue;
    const indent = m[1].length;
    const parts = [m[2]];
    let j = i + 1;
    while (j < lines.length) {
      const next = stripHashComments(lines[j]);
      if (next.trim() === "") {
        j++;
        continue;
      }
      if (/^(\s*)/.exec(next)[1].length <= indent) break;
      parts.push(next.trim().replace(/^-\s*/, ""));
      j++;
    }
    out.push({ line: i + 1, text: parts.join(" ").trim().replace(/^[>|]-?\s*/, "") });
  }
  return out;
}

/** The tsx entry files one command starts, `npm run <script>` resolved once. */
export function entriesOfCommand(command, scripts) {
  const files = tsxCalls(command).map((c) => c.file);
  for (const m of normalise(command).matchAll(/\bnpm\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) {
    const script = scripts[m[1]];
    if (typeof script === "string") files.push(...tsxCalls(script).map((c) => c.file));
  }
  return files;
}

/**
 * Rule 36b: every tsx entry a Compose service starts, and the jobs runner, is
 * named in a test that uses the load-test helper.
 * `io` = `{ files: [{ rel, text }] (compose files), tests: [{ rel, text }], pkgText, exists }`.
 */
export function tsxLoadTestFindings({ files, tests, pkgText, exists }) {
  const scripts = packageScripts(pkgText ?? "{}");
  const loadTests = tests.filter(({ text }) => text.includes(LOAD_HELPER));
  const covered = (file) => loadTests.some(({ text }) => text.includes(`"${file}"`) || text.includes(`'${file}'`));
  const findings = [];
  const seen = new Set();
  const need = (file, where) => {
    if (seen.has(file) || covered(file)) return;
    seen.add(file);
    findings.push(
      `[36b] ${where}: the tsx entry ${file} has no load test. Name it in a test under tests/ that uses tests/support/${LOAD_HELPER}.ts (expectEntryLoads with the image's command), and let the entry exit after loading when TSX_ENTRY_LOAD_CHECK=1 (docs/BUILDING.md): unit tests never start the process, so a missing module only shows when the container crash-loops.`,
    );
  };
  for (const { rel, text } of files) {
    if (!/\.ya?ml$/.test(rel) || rel.startsWith(".github/")) continue;
    for (const { line, text: command } of composeCommands(text)) {
      for (const file of entriesOfCommand(command, scripts)) need(file, `${rel}:${line}`);
    }
  }
  if (exists(JOBS_RUNNER)) need(JOBS_RUNNER, "toolchain image (npm run job)");
  return findings;
}

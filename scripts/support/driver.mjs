/**
 * The driver of `scripts/check-frame.mjs` (profile lab): the context every
 * block reads, and the run of the blocks with one status each.
 *
 * Statuses: `ok`, `FAIL` (with findings) or `skipped` (with a reason).
 * Skipped is never passed: the pass line names every skipped block.
 *
 * Files: a block scans the files git tracks when `--root` is a git work tree
 * (`git ls-files`), so an ignored or untracked local file (`.env`, shell
 * leftovers) never fails a run, and a committed one always does. A folder that
 * is not a git checkout (an exported copy of a Lab) is scanned as a whole tree.
 * Every path a block sees and prints uses "/" as separator, on Windows too.
 *
 * Plain Node, no dependencies.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

/**
 * A pull request into `main` (GitHub sets GITHUB_BASE_REF on pull_request
 * runs): the release-only rules run as with `--release`. A CI variable, not a
 * Lab setting, so it lives here and not in .env.example.
 */
export const isReleasePullRequest = (env = process.env) =>
  env.GITHUB_BASE_REF === "main";

/** Thrown by a block that cannot apply here; the driver prints the reason. */
export class Skip extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** `skip("template repo")` inside a block. */
export function skip(reason) {
  throw new Skip(reason);
}

/** "a\\b/c" -> "a/b/c". */
export const toPosix = (p) => String(p).split("\\").join("/");

const WALK_SKIP = new Set(["node_modules", ".git", ".next", "coverage"]);

/** Every file below `root`, relative, with "/" (the non-git fallback). */
export function walkFiles(root, rel = "", out = []) {
  const dir = rel ? path.join(root, rel) : root;
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (WALK_SKIP.has(entry.name)) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFiles(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

const samePath = (a, b) => {
  const norm = (p) => {
    let real = p;
    try {
      real = realpathSync.native(p);
    } catch {
      real = path.resolve(p);
    }
    const posix = toPosix(path.resolve(real)).replace(/\/+$/, "");
    return process.platform === "win32" ? posix.toLowerCase() : posix;
  };
  return norm(a) === norm(b);
};

/**
 * `{ files, git }`: the tracked files that exist on disk when `root` is the
 * top of a git work tree, otherwise every file of the tree.
 */
export function listFiles(root) {
  const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (
    top.status === 0 &&
    top.stdout.trim() &&
    samePath(top.stdout.trim(), root)
  ) {
    const ls = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (ls.status === 0) {
      const files = ls.stdout
        .split("\0")
        .filter(Boolean)
        .map(toPosix)
        .filter((rel) => {
          try {
            return statSync(path.join(root, rel)).isFile();
          } catch {
            return false; // deleted in the work tree, not yet in the index
          }
        });
      return { files: [...new Set(files)].sort(), git: true };
    }
  }
  return { files: walkFiles(root).sort(), git: false };
}

/** The `dest` folders of `.beyondles-shared.json`, each ending in "/". */
export function sharedDestsOf(manifest) {
  return (manifest?.modules ?? [])
    .map((m) =>
      typeof m?.dest === "string"
        ? toPosix(m.dest).replace(/\/+$/, "") + "/"
        : null,
    )
    .filter(Boolean);
}

/**
 * Code of a text with comments blanked and line numbers kept. `kind` "js"
 * blanks block comments (only where `/*` starts a line or follows white
 * space, so `"src/**\/*.ts"` and `"/api/*"` stay code), full-line `//` and `*`
 * comment lines, and a trailing ` // ...`. `kind` "sh" (also YAML, Dockerfile,
 * .env) blanks full-line `#` comments. A string that contains " // " loses its
 * tail: a rule then misses that line, it never invents a finding.
 */
export function codeOnly(text, kind = "js") {
  const blank = (chunk) => chunk.replace(/[^\n]/g, " ");
  if (kind === "sh")
    return text.replace(/\r\n/g, "\n").replace(/^[ \t]*#.*$/gm, blank);
  return text
    .replace(/\r\n/g, "\n")
    .replace(
      /(^|[ \t{(;,])\/\*[\s\S]*?\*\//gm,
      (m, lead) => lead + blank(m.slice(lead.length)),
    )
    .replace(/^[ \t]*(\/\/|\*|\/\*).*$/gm, blank)
    .replace(
      /([ \t;{}()])\/\/(?!\/).*$/gm,
      (m, lead) => lead + blank(m.slice(lead.length)),
    );
}

/** Lines of `text` with their 1-based number, after `codeOnly`. */
export function codeLines(text, kind = "js") {
  return codeOnly(text, kind)
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }));
}

/** The frame check's own files: they name every rule they enforce, so the rules do not scan them. */
export const isFrameCheck = (rel) =>
  rel === "scripts/check-frame.mjs" || rel.startsWith("scripts/support/");

/** Files no text rule reads. */
export const isBinary = (rel) =>
  /\.(png|ico|jpe?g|gif|webp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|age|dump|wasm)$/i.test(
    rel,
  );

/** The comment syntax of a file for `codeOnly`. */
export const kindOf = (rel) =>
  /\.(sh|ya?ml|toml)$/i.test(rel) ||
  /(^|\/)Dockerfile[^/]*$/.test(rel) ||
  /(^|\/)\.env[^/]*$/.test(rel)
    ? "sh"
    : "js";

/**
 * Tracked code files below `dirs` matching `ext`, without the generated shared
 * copies and without the frame check's own files.
 */
export function codeFilesIn(ctx, dirs, ext) {
  return dirs
    .flatMap((d) => ctx.under(d, ext))
    .filter(
      (rel) => !ctx.isGenerated(rel) && !isFrameCheck(rel) && !isBinary(rel),
    );
}

/**
 * `[{ rel, n, line }]` of every code line (comments blanked) in `files` that
 * `test(line, rel)` accepts.
 */
export function grepCode(ctx, files, test) {
  const out = [];
  for (const rel of files) {
    for (const { line, n } of codeLines(ctx.read(rel), kindOf(rel)))
      if (test(line, rel)) out.push({ rel, n, line: line.trim() });
  }
  return out;
}

/**
 * The context every block reads. `root` is absolute. `options.files` replaces
 * the file list (tests).
 */
export function createContext(root, options = {}) {
  const listed = options.files
    ? { files: options.files.map(toPosix), git: options.git ?? false }
    : listFiles(root);
  const abs = (rel) => path.join(root, ...toPosix(rel).split("/"));
  const exists = (rel) => existsSync(abs(rel));
  const read = (rel) => {
    try {
      return readFileSync(abs(rel), "utf8");
    } catch {
      return "";
    }
  };
  const readBuffer = (rel) => {
    try {
      return readFileSync(abs(rel));
    } catch {
      return null;
    }
  };
  const tryJson = (rel) => {
    try {
      return JSON.parse(read(rel));
    } catch {
      return null;
    }
  };
  const pkg = tryJson("package.json") ?? {};
  const sharedManifest = tryJson(".beyondles-shared.json");
  const sharedDests = sharedDestsOf(sharedManifest);
  const labTs = read("src/lib/lab.ts");
  const labKey =
    (labTs.match(/LAB_KEY\s*=\s*"([^"]+)"/) ?? [])[1] ??
    (typeof pkg.name === "string" ? pkg.name : "");
  const labName = (labTs.match(/LAB_NAME\s*=\s*"([^"]+)"/) ?? [])[1] ?? "";
  // The literals are assembled so that `npm run rename` cannot rewrite them.
  const templateKey = ["example", "lab"].join("");
  const isTemplate =
    pkg.name === templateKey && /\btemplate\b/.test(pkg.description ?? "");
  const isGenerated = (rel) => sharedDests.some((d) => rel.startsWith(d));
  const files = listed.files;
  return {
    root,
    git: listed.git,
    files,
    abs,
    exists,
    read,
    readBuffer,
    tryJson,
    pkg,
    sharedManifest,
    sharedDests,
    isGenerated,
    labKey,
    labName,
    templateKey,
    isTemplate,
    release: Boolean(options.release),
    /** Tracked files below `dir` ("src", "ops/deploy"), optionally filtered by extension regex. */
    under(dir, ext) {
      const prefix = toPosix(dir).replace(/\/+$/, "") + "/";
      return files.filter((f) => f.startsWith(prefix) && (!ext || ext.test(f)));
    },
  };
}

/**
 * Runs `blocks` (`[{ id, title, run(ctx) }]`) and returns
 * `[{ id, title, status: "ok" | "fail" | "skipped", findings, reason }]`. A
 * block that throws something other than `Skip` is a FAIL with the error, so
 * a crash never reads as a pass.
 */
export function runBlocks(ctx, blocks) {
  return blocks.map(({ id, title, run }) => {
    try {
      const findings = (run(ctx) ?? []).filter(Boolean);
      return {
        id,
        title,
        status: findings.length > 0 ? "fail" : "ok",
        findings,
        reason: null,
      };
    } catch (error) {
      if (error instanceof Skip)
        return {
          id,
          title,
          status: "skipped",
          findings: [],
          reason: error.reason,
        };
      return {
        id,
        title,
        status: "fail",
        findings: [
          `block ${id} crashed: ${error?.message ?? String(error)} (a bug in the frame check; report it to Beyondles)`,
        ],
        reason: null,
      };
    }
  });
}

/** Text report: one line per block, then the familiar summary. `{ out, err, exitCode }`. */
export function formatReport(results, ctx) {
  const out = [];
  if (!ctx.git)
    out.push(
      `note: ${toPosix(ctx.root)} is not a git checkout, scanning the whole tree`,
    );
  for (const r of results) {
    if (r.status === "ok") out.push(`[${r.id}] ok`);
    else if (r.status === "skipped") out.push(`[${r.id}] skipped: ${r.reason}`);
    else out.push(`[${r.id}] FAIL (${r.findings.length})`);
  }
  const failed = results.filter((r) => r.status === "fail");
  const skipped = results
    .filter((r) => r.status === "skipped")
    .map((r) => r.id);
  if (failed.length > 0) {
    const lines = failed.flatMap((r) =>
      r.findings.map((f) => `  - [${r.id}] ${f}`),
    );
    return {
      out: out.join("\n"),
      err: "Frame check FAILED:\n" + lines.join("\n"),
      exitCode: 1,
    };
  }
  out.push(
    skipped.length > 0
      ? `Frame check passed (skipped: ${skipped.join(", ")}).`
      : "Frame check passed.",
  );
  return { out: out.join("\n"), err: "", exitCode: 0 };
}

/** The `--json` report. */
export function jsonReport(results, ctx, profile = "lab") {
  return JSON.stringify(
    {
      root: toPosix(ctx.root),
      profile,
      git: ctx.git,
      release: ctx.release,
      passed: results.every((r) => r.status !== "fail"),
      blocks: results.map(({ id, title, status, findings, reason }) => ({
        id,
        title,
        status,
        findings,
        reason,
      })),
    },
    null,
    2,
  );
}

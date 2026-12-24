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
 * Symbolic links: a tracked symlink is never read (it could point outside the
 * Lab, and findings print the matched line). `listFiles` drops it and names
 * it in `symlinks`; block 2 fails on it. Every read resolves the real path
 * and refuses one outside `root`, so a symlinked folder is not followed
 * either.
 *
 * Plain Node, no dependencies.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A pull request into `main` (GitHub sets GITHUB_BASE_REF on pull_request
 * runs): the release-only rules run as with `--release`. A CI variable, not a
 * Lab setting, so it lives here and not in .env.example.
 */
export const isReleasePullRequest = (env = process.env) =>
  env.GITHUB_BASE_REF === "main";

/**
 * Is the module at `metaUrl` the script Node was started with? Node resolves
 * the main module's real path, so both sides are compared as real paths: a
 * start through a symlink or a junction still runs the CLI (and never exits
 * 0 with no output).
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const norm = (p) => {
    const posix = toPosix(real(p));
    return process.platform === "win32" ? posix.toLowerCase() : posix;
  };
  return norm(path.resolve(argv1)) === norm(fileURLToPath(metaUrl));
}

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
 * `{ files, git, symlinks }`: the tracked files that exist on disk when `root`
 * is the top of a git work tree, otherwise every file of the tree. `symlinks`
 * are the tracked paths that are symbolic links (never in `files`).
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
      const symlinks = [];
      const files = ls.stdout
        .split("\0")
        .filter(Boolean)
        .map(toPosix)
        .filter((rel) => {
          let stat;
          try {
            stat = lstatSync(path.join(root, rel));
          } catch {
            return false; // deleted in the work tree, not yet in the index
          }
          if (stat.isSymbolicLink()) {
            symlinks.push(rel);
            return false;
          }
          return stat.isFile();
        });
      return {
        files: [...new Set(files)].sort(),
        git: true,
        symlinks: [...new Set(symlinks)].sort(),
      };
    }
  }
  return { files: walkFiles(root).sort(), git: false, symlinks: [] };
}

/**
 * The shared modules a Lab may declare in `.beyondles-shared.json`, each with
 * its one fixed destination. Only these folders count as generated (and are
 * left out of the code rules); any other name or dest fails block 5e. The
 * list follows the product modules of beyondles-shared (its README names each
 * one with its default dest; `web-design` is for public sites, not Labs).
 */
export const SHARED_MODULE_DESTS = {
  doors: "src/lib/doors",
  "app-shell": "src/components/app-shell",
  "platform-client": "src/lib/platform-client",
  "brain-client": "src/lib/brain-client",
  "share-ui": "src/components/share",
  notifications: "src/lib/notifications",
  "advisor-chat": "src/components/advisor-chat",
  "oauth-door": "src/lib/oauth-door",
  "standards-client": "src/lib/standards-client",
  // The leak suite and the migration kit of the access lists: tests and scripts only, never the bundle.
  "access-kit": "tests/access-kit",
};

/**
 * The `dest` folders of `.beyondles-shared.json` that are a known module at
 * its fixed destination, each ending in "/". An unknown module or a moved
 * dest is not generated: its code is checked like the Lab's own.
 */
export function sharedDestsOf(manifest) {
  return (manifest?.modules ?? [])
    .map((m) => {
      if (typeof m?.dest !== "string") return null;
      const dest = toPosix(m.dest).replace(/\/+$/, "");
      return Object.hasOwn(SHARED_MODULE_DESTS, String(m.name)) &&
        SHARED_MODULE_DESTS[m.name] === dest
        ? dest + "/"
        : null;
    })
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

/**
 * Every module a file loads, after `codeOnly` (comments blanked, strings
 * kept, so a comment in front of an import hides nothing): `import ... from`,
 * `export ... from`, a bare `import "x"`, `import("x")` and `require("x")`.
 * `typeOnly` is true for `import type` / `export type`; `line` is 1-based.
 * A dynamic `import(` or `require(` without a literal yields spec `null`.
 */
export function importsOf(text) {
  const code = codeOnly(text);
  const out = [];
  const lineAt = (i) => code.slice(0, i).split("\n").length;
  for (const m of code.matchAll(/\b(import|export)\s+(type\s+)?(?:[\w$*{},\s]+?\s+)?from\s*["'`]([^"'`]+)["'`]/g))
    out.push({ spec: m[3], typeOnly: Boolean(m[2]), line: lineAt(m.index) });
  for (const m of code.matchAll(/\bimport\s*["'`]([^"'`]+)["'`]/g)) out.push({ spec: m[1], typeOnly: false, line: lineAt(m.index) });
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*(?:["'`]([^"'`]+)["'`])?/g))
    out.push({ spec: m[1] ?? null, typeOnly: false, line: lineAt(m.index) });
  return out.sort((a, b) => a.line - b.line);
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

/**
 * A unit test next to the code (`*.test.ts`, `*.spec.tsx`): it mocks door
 * answers and addresses on purpose, so the rules about what production code
 * sends (blocks 25, 26, 29) leave it out.
 */
export const isTestFile = (rel) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);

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

/** The template's own repository on GitHub. */
export const TEMPLATE_REPOSITORY = "beyondles-ai/beyondles-lab";

/**
 * Is `root` a checkout of the template repository itself? A Lab cannot copy
 * this by leaving its package.json unrenamed: in GitHub Actions the
 * repository name decides (GITHUB_REPOSITORY), elsewhere the git remote
 * `origin` of `root`. A folder without git (an exported copy) is never the
 * template.
 */
export function isTemplateRepository(root, env = process.env) {
  // The CI variables describe the checkout in GITHUB_WORKSPACE only, never a
  // `--root` folder elsewhere (a test fixture, another Lab).
  if (
    env.GITHUB_ACTIONS === "true" &&
    env.GITHUB_REPOSITORY &&
    env.GITHUB_WORKSPACE &&
    samePath(root, env.GITHUB_WORKSPACE)
  )
    return env.GITHUB_REPOSITORY.toLowerCase() === TEMPLATE_REPOSITORY;
  const r = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], {
    encoding: "utf8",
  });
  if (r.status !== 0) return false;
  const url = r.stdout
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "");
  return (
    url.endsWith(`/${TEMPLATE_REPOSITORY}`) ||
    url.endsWith(`:${TEMPLATE_REPOSITORY}`)
  );
}

/**
 * The context every block reads. `root` is absolute. `options.files` replaces
 * the file list (tests); `options.template` forces the template detection
 * (tests) and `options.env` replaces process.env for it.
 */
export function createContext(root, options = {}) {
  const listed = options.files
    ? { files: options.files.map(toPosix), git: options.git ?? false }
    : listFiles(root);
  const abs = (rel) => path.join(root, ...toPosix(rel).split("/"));
  let realRoot;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    realRoot = path.resolve(root);
  }
  /** The real path of `rel` when it lies inside `root`, else null (missing, or a link out of the Lab). */
  const insideCache = new Map();
  const inside = (rel) => {
    const key = toPosix(rel);
    if (insideCache.has(key)) return insideCache.get(key);
    let real = null;
    try {
      real = realpathSync.native(abs(rel));
      const back = path.relative(realRoot, real);
      if (back !== "" && (back.startsWith("..") || path.isAbsolute(back)))
        real = null;
    } catch {
      real = null;
    }
    insideCache.set(key, real);
    return real;
  };
  const exists = (rel) => inside(rel) !== null;
  const read = (rel) => {
    const real = inside(rel);
    if (!real) return "";
    try {
      return readFileSync(real, "utf8");
    } catch {
      return "";
    }
  };
  const readBuffer = (rel) => {
    const real = inside(rel);
    if (!real) return null;
    try {
      return readFileSync(real);
    } catch {
      return null;
    }
  };
  // A Windows editor may save JSON with a byte order mark; npm accepts it.
  const tryJson = (rel) => {
    try {
      return JSON.parse(read(rel).replace(/^﻿/, ""));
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
  const declaredKey = (labTs.match(/LAB_KEY\s*=\s*"([^"]+)"/) ?? [])[1];
  const isTemplate =
    options.template ??
    (pkg.name === templateKey &&
      declaredKey === templateKey &&
      /\btemplate\b/.test(pkg.description ?? "") &&
      isTemplateRepository(root, options.env ?? process.env));
  const isGenerated = (rel) => sharedDests.some((d) => rel.startsWith(d));
  const files = listed.files;
  return {
    root,
    git: listed.git,
    symlinks: listed.symlinks ?? [],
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

/** The only blocks that may skip (docs/FRAME.md 10); a skip anywhere else is a FAIL. */
export const MAY_SKIP = ["8", "10b"];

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
      if (error instanceof Skip && !MAY_SKIP.includes(id))
        return {
          id,
          title,
          status: "fail",
          findings: [
            `block ${id} may not skip (only ${MAY_SKIP.join(" and ")} may); it said: ${error.reason} (a bug in the frame check; report it to Beyondles)`,
          ],
          reason: null,
        };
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
      passed: results.every(
        (r) =>
          r.status === "ok" ||
          (r.status === "skipped" && MAY_SKIP.includes(r.id)),
      ),
      skipped: results.filter((r) => r.status === "skipped").map((r) => r.id),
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

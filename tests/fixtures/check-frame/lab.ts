import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createContext } from "../../../scripts/support/driver.mjs";

/**
 * Small Lab folders for the frame check's unit tests, written to a temporary
 * folder per test. `lab({...})` returns the folder; `ctxOf({...})` the driver
 * context over it (no git: the whole tree is scanned). Call `cleanLabs()` in
 * afterEach.
 */

export const repoRoot = path.resolve(__dirname, "..", "..", "..");
export const checkScript = path.join(repoRoot, "scripts", "check-frame.mjs");

const dirs: string[] = [];

export function lab(
  files: Record<string, string | Buffer>,
  prefix = "frame-check-",
): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

export function ctxOf(
  files: Record<string, string | Buffer>,
  options: { release?: boolean; template?: boolean } = {},
) {
  return createContext(lab(files), options);
}

/** A fixture that is a git repository with `committed` in its index and `untracked` beside it. */
export function gitLab(
  committed: Record<string, string>,
  untracked: Record<string, string> = {},
): string {
  const root = lab(committed, "frame-git-");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q");
  git("add", "-A");
  for (const [rel, text] of Object.entries(untracked)) {
    const full = path.join(root, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

export function runCheck(root: string, ...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [checkScript, "--root", root, ...args],
    { encoding: "utf8" },
  );
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    out: `${r.stdout}${r.stderr}`,
  };
}

export function cleanLabs() {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
}

/**
 * The template's own names, built at run time: `npm run rename` would turn a
 * literal into the Lab's name, and block 8 reads a literal as a template
 * leftover. Fixtures that must name the TEMPLATE use these.
 */
export const TEMPLATE_KEY = ["example", "lab"].join("");
export const TEMPLATE_NAME = ["Example", "Lab"].join("");
export const TEMPLATE_UPPER = TEMPLATE_KEY.toUpperCase();

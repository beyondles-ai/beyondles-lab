/**
 * Load test for tsx entries (docs/FRAME.md 7, block 36b; docs/BUILDING.md).
 *
 * Unit tests run under vitest, which resolves `server-only` through its own
 * alias. A process the image starts through tsx (worker, scheduler, jobs
 * runner) only gets the stand-in through `--tsconfig scripts/tsconfig.json`.
 * Without it the container crash-loops with "Cannot find module" and no unit
 * test notices. This helper starts the entry the way the image does, with
 * `TSX_ENTRY_LOAD_CHECK=1`: the entry loads all its modules, prints
 * `tsx-entry-loaded <file>` and exits 0 before any real work.
 *
 * A Lab calls it with its own long-running entries:
 *
 *   expectEntryLoads({ file: "scripts/worker.ts", command: "npm run worker" });
 *
 * and makes each entry check the variable after its imports.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

export const LOAD_CHECK_ENV = "TSX_ENTRY_LOAD_CHECK";
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export type TsxEntry = {
  /** The entry file, as the image's command names it ("scripts/run-job.ts"). */
  file: string;
  /** The exact command the image or the cron line runs ("npm run job -- heartbeat"). */
  command: string;
};

export type LoadResult = { status: number | null; output: string };

/** Starts `command` in a child process with the load switch on. */
export function loadEntry(command: string, env: Record<string, string> = {}): LoadResult {
  const result = spawnSync(command, {
    cwd: repoRoot,
    shell: true,
    encoding: "utf8",
    timeout: 90_000,
    env: {
      ...process.env,
      // Never a real database: the entry must stop before it connects.
      DATABASE_URL: "postgresql://load:check@127.0.0.1:1/load_check",
      [LOAD_CHECK_ENV]: "1",
      ...env,
    },
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

/** Fails on "Cannot find module", a non-zero exit or a missing load line. */
export function expectEntryLoads(entry: TsxEntry): void {
  const { status, output } = loadEntry(entry.command);
  expect(output, `${entry.file} does not load (${entry.command})`).not.toMatch(/Cannot find module/);
  expect(
    output,
    `${entry.file} did not print "tsx-entry-loaded ${entry.file}": check ${LOAD_CHECK_ENV} after the imports and exit`,
  ).toContain(`tsx-entry-loaded ${entry.file}`);
  expect(status, output).toBe(0);
}

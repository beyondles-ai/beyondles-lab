import path from "node:path";

import { describe, expect, it } from "vitest";

import { expectEntryLoads, loadEntry } from "../support/tsx-entry-load";

/**
 * A Lab whose nightly jobs of the access lists run in a worker of its own
 * (src/server/jobs/access-jobs.ts) starts that process through tsx. Loading
 * alone is tried here; the run itself in tests/db/jobs-wait-column.db.test.ts.
 */
const ENTRY = "tests/fixtures/tsx-entry/worker-entry.ts";
const tsx = path.join("node_modules", ".bin", "tsx");

describe("the access jobs in a worker outside Next", () => {
  it("load in a process that is not Next, and only with the scripts tsconfig", () => {
    expect(loadEntry(`${tsx} ${ENTRY}`).output).toMatch(
      /Cannot find module 'server-only'/,
    );
    expectEntryLoads({
      file: ENTRY,
      command: `${tsx} --tsconfig scripts/tsconfig.json ${ENTRY}`,
    });
  }, 120_000);
});

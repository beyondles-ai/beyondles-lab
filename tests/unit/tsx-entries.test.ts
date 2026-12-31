import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  composeCommands,
  tsxCalls,
  tsxLoadTestFindings,
  tsxTsconfigFindings,
} from "../../scripts/support/tsx-entries.mjs";
import { expectEntryLoads, loadEntry, repoRoot } from "../support/tsx-entry-load";

/**
 * Block 36 of check-frame (docs/FRAME.md 7): every tsx entry names
 * scripts/tsconfig.json, which maps `server-only` to a stand-in, and every
 * long-running entry is load-tested. Origin: a worker container crash-looped
 * with "Cannot find module 'server-only'" because its tsx call had no
 * tsconfig, and no unit test starts the process.
 */

const run = (files: Record<string, string>) =>
  tsxTsconfigFindings(Object.entries(files).map(([rel, text]) => ({ rel, text })));

describe("36a: tsx calls name the scripts tsconfig", () => {
  it("passes calls with the tsconfig in every source", () => {
    expect(
      run({
        "package.json": JSON.stringify({
          scripts: {
            worker: "tsx --tsconfig scripts/tsconfig.json scripts/worker.ts",
            seed: "npx tsx --tsconfig=./scripts/tsconfig.json prisma/seed.mts",
            watch: "tsx watch --tsconfig scripts/tsconfig.json scripts/worker.ts",
          },
        }),
        "scripts/run.sh": "npx tsx --tsconfig scripts/tsconfig.json scripts/a.ts && echo ok",
        "ops/cron/job.sh": "docker compose run --rm toolchain npm run job -- heartbeat",
        "docker/docker-compose.yml": '    command: ["npx", "tsx", "--tsconfig", "scripts/tsconfig.json", "scripts/worker.ts"]',
        "docker/Dockerfile": 'CMD ["npx", "tsx", "--tsconfig", "scripts/tsconfig.json", "scripts/worker.ts"]',
        ".github/workflows/ci.yml": "        run: npx tsx --tsconfig scripts/tsconfig.json scripts/check.ts",
      }),
    ).toEqual([]);
  });

  it("does not take a .tsx path, a comment, --version or a JavaScript file for a call", () => {
    expect(
      run({
        "package.json": JSON.stringify({
          scripts: { v: "tsx --version", js: "tsx scripts/a.mjs", lint: "eslint src/app/page.tsx" },
        }),
        "scripts/a.sh": "# tsx scripts/old.ts was the old way\ncp src/app/page.tsx /tmp/x.ts",
        "docker/Dockerfile": "# RUN npx tsx scripts/seed.ts\nRUN node scripts/start.mjs",
        "docker/docker-compose.yml": "    command: node server.js # not tsx scripts/w.ts",
      }),
    ).toEqual([]);
    expect(tsxCalls("node_modules/.bin/tsx --tsconfig scripts/tsconfig.json a.d.ts")).toEqual([]);
  });

  it("fails every call without the tsconfig, naming file, line and the reason", () => {
    const findings = run({
      "package.json": '{\n  "scripts": {\n    "worker": "tsx scripts/worker.ts"\n  }\n}',
      "scripts/seed.sh": "set -e\nnpx tsx prisma/seed.ts",
      "ops/cron/w.sh": "node_modules/.bin/tsx scripts/w.mts",
      "docker/docker-compose.yml": '    command: ["npx", "tsx", "scripts/worker.ts"]',
      "docker/Dockerfile": 'CMD ["npx", "tsx", "scripts/worker.ts"]',
      ".github/workflows/ci.yml": "      - run: echo a && npx tsx scripts/check.ts",
      "compose.yml": "    entrypoint: tsx --tsconfig other.json scripts/w.ts",
    });
    expect(findings).toHaveLength(7);
    expect(findings[0]).toContain("package.json:3");
    expect(findings[0]).toContain('script "worker"');
    expect(findings[1]).toContain("scripts/seed.sh:2");
    expect(findings.every((f) => f.includes("Cannot find module 'server-only'"))).toBe(true);
  });

  it("reads Compose commands in inline, list and folded form", () => {
    expect(
      composeCommands("  worker:\n    command:\n      - npm\n      - run\n      - worker\n    restart: always\n").map((c) => c.text),
    ).toEqual(["npm run worker"]);
  });
});

describe("36b: long-running tsx entries are load-tested", () => {
  const pkgText = JSON.stringify({ scripts: { worker: "tsx --tsconfig scripts/tsconfig.json scripts/worker.ts" } });
  const compose = { rel: "docker/docker-compose.yml", text: "  worker:\n    command: npm run worker\n" };

  it("fails a Compose service's tsx entry that no load test names", () => {
    const findings = tsxLoadTestFindings({ files: [compose], tests: [], pkgText, exists: () => false });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("scripts/worker.ts");
    expect(findings[0]).toContain("docker/docker-compose.yml:2");
  });

  it("passes when a test using the helper names it, and requires the jobs runner", () => {
    const test = { rel: "tests/unit/w.test.ts", text: 'import "../support/tsx-entry-load";\n"scripts/worker.ts"' };
    expect(tsxLoadTestFindings({ files: [compose], tests: [test], pkgText, exists: () => false })).toEqual([]);
    expect(tsxLoadTestFindings({ files: [compose], tests: [test], pkgText, exists: () => true })[0]).toContain(
      "scripts/run-job.ts",
    );
  });
});

describe("load test of the template's own tsx entries", () => {
  it("the jobs runner loads with the toolchain's command", () => {
    // The toolchain image runs `npm run job -- <name>` from the host's cron.
    expectEntryLoads({ file: "scripts/run-job.ts", command: "npm run job -- heartbeat" });
  }, 120_000);

  it("the access kit loads: an operator starts it minutes before a switch", () => {
    expectEntryLoads({ file: "tests/access-migration/run.ts", command: "npm run access:kit -- migrate --org x" });
  }, 120_000);

  it("would have caught the incident: a server-only entry fails without the tsconfig and loads with it", () => {
    const fixture = "tests/fixtures/tsx-entry/server-only-entry.ts";
    const tsx = path.join("node_modules", ".bin", "tsx");
    expect(loadEntry(`${tsx} ${fixture}`).output).toMatch(/Cannot find module 'server-only'/);
    expectEntryLoads({ file: fixture, command: `${tsx} --tsconfig scripts/tsconfig.json ${fixture}` });
  }, 120_000);

  it("every tsx script of the template names the tsconfig", () => {
    const pkg = readFileSync(path.join(repoRoot, "package.json"), "utf8");
    expect(tsxTsconfigFindings([{ rel: "package.json", text: pkg }])).toEqual([]);
  });
});

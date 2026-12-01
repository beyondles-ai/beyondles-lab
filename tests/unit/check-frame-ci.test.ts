import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ciFindings } from "../../scripts/support/ci-rules.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/** Block 3: CI gates that can fail, on every pull request. */

afterEach(cleanLabs);

const CI = `name: CI Gates
# pull_request: branches: [main]   <- a comment, never read
on:
  pull_request:
  push:
    branches: [develop]
jobs:
  app:
    name: Quality Gates · app
    runs-on: ubuntu-latest
    steps:
      - run: npm ci
      - run: npm run typecheck
      - run: npm run lint
      - name: Unit tests
        run: npm test
      - run: npm run build
      - run: npm run check:frame
  shared:
    steps:
      - uses: beyondles-ai/beyondles-ci/quality-gates@v1
  migrations:
    name: Migrations · postgres
    steps:
      - run: npx prisma migrate deploy
`;

const check = (ci: string, extra: Record<string, string> = {}) =>
  ciFindings(ctxOf({ ".github/workflows/ci.yml": ci, ...extra }));

describe("block 3", () => {
  it("passes a complete ci.yml", () => {
    expect(check(CI)).toEqual([]);
  });

  it("passes the template's own workflows", () => {
    const files = ["ci.yml", "contract-check.yml", "relock.yml"].map((n) => [
      `.github/workflows/${n}`,
      readFileSync(path.join(repoRoot, ".github", "workflows", n), "utf8"),
    ]);
    expect(ciFindings(ctxOf(Object.fromEntries(files)))).toEqual([]);
  });

  it("fails a branches filter under pull_request, in block and inline form", () => {
    const block = check(
      CI.replace(
        "  pull_request:\n",
        "  pull_request:\n    branches: [develop, main]\n",
      ),
    );
    expect(block).toEqual([
      expect.stringMatching(
        /^\.github\/workflows\/ci\.yml:4: pull_request has a branches filter/,
      ),
    ]);
    const inline = check(
      CI.replace(
        "  pull_request:\n",
        "  pull_request: { branches-ignore: [x] }\n",
      ),
    );
    expect(inline).toEqual([
      expect.stringContaining("pull_request has a branches filter"),
    ]);
  });

  it("fails a workflow without a pull_request trigger", () => {
    expect(check(CI.replace("  pull_request:\n", ""))).toEqual([
      expect.stringContaining("has no pull_request trigger"),
    ]);
    expect(
      check(CI.replace(/on:\n {2}pull_request:\n/, "on: [push]\n")),
    ).toEqual([
      expect.stringContaining('"on: [push]" does not run on pull_request'),
    ]);
  });

  it("fails continue-on-error and if: false in any workflow", () => {
    const out = check(CI, {
      ".github/workflows/other.yml":
        "jobs:\n  x:\n    if: ${{ false }}\n    steps:\n      - run: a\n        continue-on-error: true\n",
    });
    expect(out).toEqual([
      ".github/workflows/other.yml:3: if: false switches a job or step off; remove the job or the condition",
      ".github/workflows/other.yml:6: continue-on-error: true turns a failing step into a pass; remove it",
    ]);
  });

  it("fails a missing gate step and a missing job", () => {
    expect(
      check(
        CI.replace("        run: npm test\n", "        run: echo skipped\n"),
      ),
    ).toEqual([
      '.github/workflows/ci.yml: job "app" does not run `npm test`; add it as a step (run: npm test)',
    ]);
    expect(check(CI.replace(/ {2}migrations:[\s\S]*$/, ""))).toEqual([
      '.github/workflows/ci.yml: job "migrations" is missing (required check)',
    ]);
  });

  it("keeps the two old rules: shared gates and the required-check name", () => {
    const out = check(
      CI.replace("quality-gates@v1", "quality-gates@v2").replace(
        "Quality Gates · app",
        "Gates",
      ),
    );
    expect(out).toEqual([
      ".github/workflows/ci.yml does not call beyondles-ai/beyondles-ci/quality-gates@v1",
      '.github/workflows/ci.yml: job is not named "Quality Gates · app" (required-check context)',
    ]);
  });
});

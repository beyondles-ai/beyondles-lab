import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ciFindings } from "../../scripts/support/ci-rules.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * Block 3: the shared check names the Node of production, so that it also finds
 * a call of a function that this Node does not have. It is the same major as
 * `engines.node` of package.json.
 */

afterEach(cleanLabs);

const template = (rel: string) => readFileSync(path.join(repoRoot, ...rel.split("/")), "utf8");
const PACKAGE = JSON.stringify({ engines: { node: ">=22 <23" } });
const SHARED = "uses: beyondles-ai/beyondles-shared/check@v1.19.0";

const workflow = (step: string) => `name: CI Gates
on:
  pull_request:
jobs:
  shared:
    steps:
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
${step}
      - run: echo done
`;

const nodeFindings = (step: string, extra: Record<string, string> = { "package.json": PACKAGE }) =>
  ciFindings(ctxOf({ ".github/workflows/ci.yml": workflow(step), ...extra })).filter((f: string) =>
    f.includes("the shared check step"),
  );

describe("block 3: the Node of the shared check", () => {
  it("fails a shared check step without node", () => {
    expect(nodeFindings(`      - name: Shared code is unchanged\n        ${SHARED}`)).toEqual([
      '.github/workflows/ci.yml:10: the shared check step names no Node: add `with: { node: "22" }`, so it finds calls that the Node of production does not have',
    ]);
  });

  it("does not take node-version, a comment or the node of another step for it", () => {
    for (const step of [
      `      - ${SHARED}\n        with: { node-version: 22 }`,
      `      - ${SHARED}\n        # with: { node: "22" }`,
      `      - ${SHARED}\n      - uses: some/other@v1\n        with: { node: "22" }`,
    ])
      expect(nodeFindings(step), step).toEqual([expect.stringContaining("names no Node")]);
  });

  it("fails Node 20 in a Lab whose package says 22", () => {
    expect(nodeFindings(`      - ${SHARED}\n        with:\n          node: "20"`)).toEqual([
      '.github/workflows/ci.yml:9: the shared check step runs with node "20", package.json engines.node is ">=22 <23": use node: "22"',
    ]);
  });

  it("passes the same major, in both forms and with the key before the uses", () => {
    for (const step of [
      `      - ${SHARED}\n        with:\n          node: "22"`,
      `      - ${SHARED}\n        with: { node: 22 }`,
      `      - with: { path: app, node: '22' }\n        ${SHARED}`,
    ])
      expect(nodeFindings(step), step).toEqual([]);
  });

  it("asks nothing of a workflow without the shared check", () => {
    expect(nodeFindings("      - run: npm test")).toEqual([]);
  });

  it("holds the template's own workflow to the Node of its package", () => {
    const ci = template(".github/workflows/ci.yml");
    const files = { "package.json": template("package.json") };
    expect(
      ciFindings(ctxOf({ ".github/workflows/ci.yml": ci, ...files })).filter((f: string) =>
        f.includes("the shared check step"),
      ),
    ).toEqual([]);
    // The block may carry comment lines that say why.
    const without = ci.replace(/^ +with:\r?\n(?: +#.*\r?\n)* +node: .*\r?\n/m, "");
    expect(without).not.toBe(ci);
    expect(
      ciFindings(ctxOf({ ".github/workflows/ci.yml": without, ...files })).filter((f: string) =>
        f.includes("the shared check step"),
      ),
    ).toEqual([expect.stringContaining("names no Node")]);
  });
});

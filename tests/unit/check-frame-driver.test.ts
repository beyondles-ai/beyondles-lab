import { afterEach, describe, expect, it } from "vitest";

import {
  codeOnly,
  createContext,
  formatReport,
  jsonReport,
  listFiles,
  runBlocks,
  skip,
  toPosix,
} from "../../scripts/support/driver.mjs";
import { cleanLabs, gitLab, lab, runCheck } from "../fixtures/check-frame/lab";

/**
 * The driver of the frame check (block 0): one status per block, skipped is
 * never passed, findings name block, file and line, paths use "/", and a git
 * checkout is read through its index.
 */

afterEach(cleanLabs);

describe("block statuses", () => {
  const ctx = createContext(lab({ "package.json": "{}" }), { files: [] });

  it("prints ok for every block and the plain pass line", () => {
    const results = runBlocks(ctx, [
      { id: "1", title: "a", run: () => [] },
      { id: "2", title: "b", run: () => [] },
    ]);
    const report = formatReport(results, { ...ctx, git: true });
    expect(report.exitCode).toBe(0);
    expect(report.out).toBe("[1] ok\n[2] ok\nFrame check passed.");
  });

  it("prints FAIL with the count and lists every finding with its block", () => {
    const results = runBlocks(ctx, [
      { id: "1", title: "a", run: () => [] },
      { id: "13", title: "b", run: () => ["src/x.tsx:3: raw hex colour"] },
    ]);
    const report = formatReport(results, { ...ctx, git: true });
    expect(report.exitCode).toBe(1);
    expect(report.out).toContain("[13] FAIL (1)");
    expect(report.err).toBe(
      "Frame check FAILED:\n  - [13] src/x.tsx:3: raw hex colour",
    );
  });

  it("names skipped blocks in the pass line: skipped is never passed", () => {
    const results = runBlocks(ctx, [
      { id: "8", title: "a", run: () => skip("template repo") },
      { id: "9", title: "b", run: () => [] },
    ]);
    const report = formatReport(results, { ...ctx, git: true });
    expect(report.out).toContain("[8] skipped: template repo");
    expect(report.out).toContain("Frame check passed (skipped: 8).");
  });

  it("turns a crashing block into a FAIL, never a pass", () => {
    const [result] = runBlocks(ctx, [
      {
        id: "4",
        title: "a",
        run: () => {
          throw new Error("boom");
        },
      },
    ]);
    expect(result.status).toBe("fail");
    expect(result.findings[0]).toMatch(/block 4 crashed: boom/);
  });

  it("writes a JSON report a script can read", () => {
    const results = runBlocks(ctx, [{ id: "1", title: "a", run: () => ["x"] }]);
    const parsed = JSON.parse(jsonReport(results, ctx));
    expect(parsed.profile).toBe("lab");
    expect(parsed.passed).toBe(false);
    expect(parsed.blocks).toEqual([
      { id: "1", title: "a", status: "fail", findings: ["x"], reason: null },
    ]);
  });
});

describe("the command line", () => {
  it("runs a non-git folder without crashing and says it scans the whole tree", () => {
    const r = runCheck(lab({ "package.json": '{"name":"x"}' }));
    expect(r.status).toBe(1);
    expect(r.out).toMatch(
      /note: .* is not a git checkout, scanning the whole tree/,
    );
    expect(r.out).toMatch(/\[1\] FAIL \(\d+\)/);
    expect(r.out).not.toMatch(/at .*check-frame\.mjs|SyntaxError|TypeError/);
  });

  it("prints parseable JSON with --json", () => {
    const r = runCheck(lab({ "package.json": '{"name":"x"}' }), "--json");
    const parsed = JSON.parse(r.stdout);
    expect(parsed.blocks.find((b: { id: string }) => b.id === "1").status).toBe(
      "fail",
    );
    expect(
      parsed.blocks.find((b: { id: string }) => b.id === "10b").status,
    ).toBe("skipped");
  });

  it("refuses an unknown argument with exit code 2", () => {
    expect(runCheck(lab({}), "--waiver").status).toBe(2);
  });
});

describe("tracked files only in a git checkout", () => {
  it("ignores an untracked junk file at the root, fails a committed one", () => {
    const clean = gitLab(
      { "package.json": "{}" },
      { "f.endsWith('.sql')).sort()": "" },
    );
    expect(listFiles(clean)).toEqual({ files: ["package.json"], git: true });
    const out = runCheck(clean).out;
    expect(out).not.toContain("unexpected file at the repo root");
    expect(out).not.toMatch(/note: .* not a git checkout/);

    const dirty = gitLab({ "package.json": "{}", "0)": "x" });
    expect(runCheck(dirty).out).toContain(
      '[2] unexpected file at the repo root: "0)"',
    );
  });

  it("ignores an untracked .env, fails a committed one", () => {
    expect(
      runCheck(gitLab({ "package.json": "{}" }, { ".env": "A=1" })).out,
    ).not.toContain("forbidden file in repo: .env");
    expect(
      runCheck(gitLab({ "package.json": "{}", ".env.production": "A=1" })).out,
    ).toContain("forbidden file in repo: .env.production");
  });
});

describe("helpers", () => {
  it("normalises Windows separators", () => {
    expect(toPosix("src\\lib\\x.ts")).toBe("src/lib/x.ts");
  });

  it("blanks comments and keeps line numbers and strings", () => {
    const text =
      'const a = "src/**/*.ts"; // note\n/* block\n comment */ const b = "/api/*";\n  // whole line\nconst c = 1;';
    const code = codeOnly(text).split("\n");
    expect(code).toHaveLength(5);
    expect(code[0]).toContain('"src/**/*.ts";');
    expect(code[0]).not.toContain("note");
    expect(code[1].trim()).toBe("");
    expect(code[2]).toContain('const b = "/api/*";');
    expect(code[3].trim()).toBe("");
    expect(code[4]).toBe("const c = 1;");
  });

  it("reads the Lab's identity from src/lib/lab.ts, else package.json", () => {
    const withLab = createContext(
      lab({
        "src/lib/lab.ts":
          'export const LAB_KEY = "samplelab";\nexport const LAB_NAME = "SampleLab";\n',
      }),
    );
    expect([withLab.labKey, withLab.labName]).toEqual([
      "samplelab",
      "SampleLab",
    ]);
    const older = createContext(lab({ "package.json": '{"name":"oldlab"}' }));
    expect(older.labKey).toBe("oldlab");
  });
});

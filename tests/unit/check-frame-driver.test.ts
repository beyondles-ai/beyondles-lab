import { spawnSync } from "node:child_process";
import { mkdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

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
import {
  cleanLabs,
  gitLab,
  lab,
  repoRoot,
  runCheck,
  TEMPLATE_KEY,
  TEMPLATE_NAME,
} from "../fixtures/check-frame/lab";

/**
 * The driver of the frame check (block 0): one status per block, skipped is
 * never passed, findings name block, file and line, paths use "/", and a git
 * checkout is read through its index.
 */

afterEach(cleanLabs);

/** Removes a symlink or junction, never what it points at. */
function removeLink(link: string) {
  try {
    unlinkSync(link);
  } catch {
    rmdirSync(link);
  }
}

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

  it("lets only blocks 8 and 10b skip; any other skip is a FAIL", () => {
    const results = runBlocks(ctx, [
      { id: "8", title: "a", run: () => skip("template repo") },
      { id: "icon", title: "b", run: () => skip("template repo") },
    ]);
    expect(results.map((r: { status: string }) => r.status)).toEqual([
      "skipped",
      "fail",
    ]);
    expect(results[1].findings[0]).toMatch(/block icon may not skip/);
    const parsed = JSON.parse(jsonReport(results.slice(0, 1), ctx));
    expect(parsed).toMatchObject({ passed: true, skipped: ["8"] });
  });

  it("writes a JSON report a script can read", () => {
    const results = runBlocks(ctx, [{ id: "1", title: "a", run: () => ["x"] }]);
    const parsed = JSON.parse(jsonReport(results, ctx));
    expect(parsed.profile).toBe("lab");
    expect(parsed.passed).toBe(false);
    expect(parsed.skipped).toEqual([]);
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
    expect(listFiles(clean)).toEqual({
      files: ["package.json"],
      git: true,
      symlinks: [],
    });
    const out = runCheck(clean).out;
    expect(out).not.toContain("unexpected file at the repo root");
    expect(out).not.toMatch(/note: .* not a git checkout/);

    const dirty = gitLab({ "package.json": "{}", "0)": "x" });
    expect(runCheck(dirty).out).toContain(
      '[2] unexpected file at the repo root: "0)"',
    );
  });

  it("never reads a tracked symlink that points outside the Lab, and fails it in block 2", () => {
    const outside = lab({ "secret.env": "ANTHROPIC_API_KEY=sk-ant-outside\n" });
    const root = gitLab({ "package.json": "{}" });
    const link = path.join(root, "src", "config.ts");
    mkdirSync(path.dirname(link), { recursive: true });
    try {
      symlinkSync(path.join(outside, "secret.env"), link, "file");
    } catch {
      return; // no symlink rights on this machine (Windows without developer mode)
    }
    spawnSync("git", ["-C", root, "add", "-A"]);
    const listed = listFiles(root);
    expect(listed.files).not.toContain("src/config.ts");
    expect(listed.symlinks).toEqual(["src/config.ts"]);
    const ctx = createContext(root);
    expect(ctx.read("src/config.ts")).toBe("");
    expect(ctx.exists("src/config.ts")).toBe(false);
    const out = runCheck(root).out;
    expect(out).toContain("[2] tracked symlink: src/config.ts");
    expect(out).not.toContain("sk-ant-outside");
  });

  it("does not follow a symlinked folder out of the Lab for a fixed-path read", () => {
    const outside = lab({ "Dockerfile": "FROM leak\n" });
    const root = lab({ "package.json": "{}" });
    try {
      symlinkSync(outside, path.join(root, "docker"), "junction");
    } catch {
      return;
    }
    try {
      const ctx = createContext(root, { files: ["package.json"] });
      expect(ctx.read("docker/Dockerfile")).toBe("");
    } finally {
      removeLink(path.join(root, "docker"));
    }
  });

  it("runs the CLI when started through a junction or symlink (never exit 0 with no output)", () => {
    const parent = lab({});
    const link = path.join(parent, "tpl");
    try {
      symlinkSync(repoRoot, link, "junction");
    } catch {
      return;
    }
    try {
      const r = spawnSync(
        process.execPath,
        [
          path.join(link, "scripts", "check-frame.mjs"),
          "--root",
          lab({ "package.json": "{}" }),
        ],
        { encoding: "utf8" },
      );
      expect(`${r.stdout}${r.stderr}`).toContain("[1] ");
      expect(r.status).toBe(1);
    } finally {
      // Remove the link itself before the temporary folder is cleaned up.
      removeLink(link);
    }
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

  it("reads a package.json saved with a byte order mark", () => {
    const ctx = createContext(
      lab({ "package.json": '﻿{"name":"bomlab","engines":{"node":">=22"}}' }),
    );
    expect(ctx.pkg.name).toBe("bomlab");
    expect(ctx.labKey).toBe("bomlab");
  });

  it("counts only the known shared modules at their fixed destination as generated", () => {
    const ctx = createContext(
      lab({
        ".beyondles-shared.json": JSON.stringify({
          version: "1.14.0",
          modules: [
            { name: "doors", dest: "src/lib/doors" },
            { name: "x", dest: "src/server" },
            { name: "brain-client", dest: "src/lib/elsewhere" },
          ],
        }),
      }),
    );
    expect(ctx.isGenerated("src/lib/doors/index.ts")).toBe(true);
    expect(ctx.isGenerated("src/server/a.ts")).toBe(false);
    expect(ctx.isGenerated("src/lib/elsewhere/a.ts")).toBe(false);
  });

  it("is the template only in the template repository, never because of package.json", () => {
    const files = {
      "package.json": JSON.stringify({
        name: TEMPLATE_KEY,
        description: `${TEMPLATE_NAME}, built from the beyondles-lab template.`,
      }),
      "src/lib/lab.ts": `export const LAB_KEY = "${TEMPLATE_KEY}";\n`,
    };
    const root = lab(files);
    const ci = { GITHUB_ACTIONS: "true", GITHUB_WORKSPACE: root };
    expect(
      createContext(root, {
        env: { ...ci, GITHUB_REPOSITORY: "beyondles-ai/beyondles-lab" },
      }).isTemplate,
    ).toBe(true);
    expect(
      createContext(root, {
        env: { ...ci, GITHUB_REPOSITORY: "beyondles-ai/samplelab" },
      }).isTemplate,
    ).toBe(false);
    // The template's CI checking another folder (a fixture, a Lab) does not
    // make that folder the template.
    expect(
      createContext(lab(files), {
        env: { ...ci, GITHUB_REPOSITORY: "beyondles-ai/beyondles-lab" },
      }).isTemplate,
    ).toBe(false);
    // A folder without git and outside CI is a Lab.
    expect(createContext(lab(files), { env: {} }).isTemplate).toBe(false);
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

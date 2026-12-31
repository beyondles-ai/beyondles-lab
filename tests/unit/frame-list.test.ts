import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createContext } from "../../scripts/support/driver.mjs";
import {
  ALLOWED_EDITS,
  NOT_RENAMED,
  computeFrameManifest,
  frameFileStates,
  frameIntegrityFindings,
  normaliseText,
  sha256,
  textWithLabNames,
} from "../../scripts/support/frame-manifest.mjs";
import {
  TEMPLATE_KEY,
  TEMPLATE_NAME,
  TEMPLATE_UPPER,
  cleanLabs,
  ctxOf,
  lab,
  repoRoot,
} from "../fixtures/check-frame/lab";

/**
 * Before a Lab takes the frame: which files are missing or differ, and how
 * the template's file reads with the Lab's name (need N19). A list, not a
 * check: it writes nothing and never says something else than block 18.
 */
afterEach(cleanLabs);

const NAMES = { labKey: "samplelab", labName: "Sample Lab" };
const LAB_TS = `export const LAB_KEY = "${NAMES.labKey}";\nexport const LAB_NAME = "${NAMES.labName}";\n`;
const script = path.join(repoRoot, "scripts", "support", "frame-manifest.mjs");
const template = (rel: string) =>
  readFileSync(path.join(repoRoot, ...rel.split("/")), "utf8");

/** Only the template can show its text: in a Lab's copy of this test the names are the Lab's. */
const IN_TEMPLATE = new RegExp(
  String.raw`LAB_KEY\s*=\s*"${TEMPLATE_KEY}"`,
).test(template("src/lib/lab.ts"));

/** What the manifest says once it is written over the files of today. */
const support = readdirSync(path.join(repoRoot, "scripts", "support")).map(
  (name) => `scripts/support/${name}`,
);
const manifest = computeFrameManifest(repoRoot, { supportFiles: support });
const files = Object.keys(manifest.files);

const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const linesOf = (out: string) =>
  Object.fromEntries(
    out
      .trimEnd()
      .split("\n")
      .map((line) => /^(same|changed|missing|allowed edit) +(\S+)$/.exec(line)!)
      .map((hit) => [hit[2], hit[1]]),
  );
/** Every file below a folder with its content. */
const snapshot = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile())
    .map((one) => path.join(one.parentPath, one.name))
    .sort()
    .map((file) => `${file} ${sha256(readFileSync(file, "latin1"))}`);
/** A Lab that carries the frame of today under its own name. */
const wholeLab = (over: Record<string, string> = {}) => ({
  "package.json": '{ "name": "samplelab" }\n',
  "src/lib/lab.ts": LAB_TS,
  ...Object.fromEntries(
    files.map((rel) => [rel, textWithLabNames(template(rel), NAMES)]),
  ),
  ...over,
});

describe.runIf(IN_TEMPLATE)("the template's text with the Lab's names", () => {
  it("turns back into the template's text, for every frame file", () => {
    for (const rel of files)
      expect(
        normaliseText(textWithLabNames(template(rel), NAMES), NAMES) ===
          normaliseText(template(rel)),
        rel,
      ).toBe(true);
  });

  it("puts all three spellings in, literally, and leaves the template's own alone", () => {
    const text = `${TEMPLATE_NAME} ${TEMPLATE_KEY} ${TEMPLATE_UPPER}_URL\r\n`;
    expect(textWithLabNames(text, NAMES)).toBe(
      "Sample Lab samplelab SAMPLELAB_URL\n",
    );
    expect(
      textWithLabNames(TEMPLATE_NAME, {
        labKey: "samplelab",
        labName: "A$&Lab",
      }),
    ).toBe("A$&Lab");
    expect(
      textWithLabNames(text, { labKey: TEMPLATE_KEY, labName: TEMPLATE_NAME }),
    ).toBe(text.replace("\r\n", "\n"));
  });

  it("is what `npm run rename` writes, file by file", () => {
    const root = lab({
      ".beyondles-shared.json": template(".beyondles-shared.json"),
    });
    for (const rel of files) {
      const to = path.join(root, ...rel.split("/"));
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(path.join(repoRoot, ...rel.split("/")), to);
    }
    const renamed = spawnSync(
      process.execPath,
      [
        path.join(root, "scripts", "rename-lab.mjs"),
        NAMES.labKey,
        NAMES.labName,
      ],
      { encoding: "utf8" },
    );
    expect(renamed.status, renamed.stderr).toBe(0);
    for (const rel of files) {
      const written = readFileSync(
        path.join(root, ...rel.split("/")),
        "utf8",
      ).replace(/\r\n/g, "\n");
      const shown = NOT_RENAMED.includes(rel)
        ? template(rel).replace(/\r\n/g, "\n")
        : textWithLabNames(template(rel), NAMES);
      expect(shown === written, rel).toBe(true);
    }
  });
});

describe("the state of each frame file", () => {
  const TEXT = `// ${TEMPLATE_NAME}\n`;
  const small = {
    files: { "a.ts": sha256(TEXT), "b.ts": sha256(TEXT), "c.ts": sha256(TEXT) },
  };

  it("names one missing and one changed file, in the order of the names", () => {
    const ctx = ctxOf({
      "src/lib/lab.ts": LAB_TS,
      "a.ts": "// Sample Lab\r\n",
      "c.ts": "// something else\n",
    });
    expect(frameFileStates(ctx, small)).toEqual([
      { file: "a.ts", state: "same" },
      { file: "b.ts", state: "missing" },
      { file: "c.ts", state: "changed" },
    ]);
  });

  it.runIf(IN_TEMPLATE)(
    "a Lab without member events may leave one block out: an allowed edit, for both",
    () => {
      const rel = "src/instrumentation.ts";
      const without = ALLOWED_EDITS[rel].reduce(normaliseText(template(rel)));
      const lessOne = {
        files: { [rel]: manifest.files[rel] },
        allowedEdits: manifest.allowedEdits,
      };
      const ctx = ctxOf({
        "src/lib/lab.ts": LAB_TS,
        [rel]: textWithLabNames(without, NAMES),
      });
      expect(frameFileStates(ctx, lessOne)).toEqual([
        { file: rel, state: "allowed edit" },
      ]);
      expect(frameIntegrityFindings(ctx, lessOne)).toEqual([]);
    },
  );

  it.runIf(IN_TEMPLATE)(
    "block 18 is green exactly when nothing is missing or changed",
    () => {
      const green = ctxOf(wholeLab());
      expect(frameIntegrityFindings(green, manifest)).toEqual([]);
      expect(
        new Set(frameFileStates(green, manifest).map((one) => one.state)),
      ).toEqual(new Set(["same"]));

      const red = createContext(
        lab(wholeLab({ "src/lib/auth.ts": "// mine\n" })),
      );
      rmSync(red.abs("src/lib/rbac.ts"));
      const listed = frameFileStates(red, manifest).filter(
        (one) => one.state !== "same",
      );
      expect(listed).toEqual([
        { file: "src/lib/auth.ts", state: "changed" },
        { file: "src/lib/rbac.ts", state: "missing" },
      ]);
      expect(frameIntegrityFindings(red, manifest)).toHaveLength(listed.length);
    },
  );
});

describe.runIf(IN_TEMPLATE)("--list", { timeout: 60_000 }, () => {
  it("prints one line per frame file, ends with 0 and leaves the folder as it was", () => {
    const root = lab({
      ...wholeLab({ "src/lib/auth.ts": "// mine\n" }),
      ".env": "SECRET=never-read-this\n",
    });
    rmSync(path.join(root, "src", "lib", "rbac.ts"));
    const before = snapshot(root);

    const plain = run("--list", "--root", root);
    expect(plain.status, plain.err).toBe(0);
    const states = linesOf(plain.out);
    expect(states["src/lib/auth.ts"]).toBe("changed");
    expect(states["src/lib/rbac.ts"]).toBe("missing");
    expect(states["src/lib/api-auth.ts"]).toBe("same");

    const json = run("--list", "--root", root, "--json");
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.out);
    expect(parsed).toMatchObject({
      labKey: "samplelab",
      labName: "Sample Lab",
    });
    expect(
      Object.fromEntries(
        parsed.files.map((one: { file: string; state: string }) => [
          one.file,
          one.state,
        ]),
      ),
    ).toEqual(states);

    const shown = run("--list", "--root", root, "--show", "src/lib/auth.ts");
    expect(shown.status).toBe(0);
    expect(shown.out).toBe(
      textWithLabNames(template("src/lib/auth.ts"), NAMES),
    );
    expect(snapshot(root)).toEqual(before);
  });

  it("opens nothing in the Lab but the frame files, its name and its package file", () => {
    const root = lab({
      ...wholeLab(),
      ".env": "SECRET=never-read-this\n",
      "src/server/own.ts": "own\n",
    });
    const spy = path.join(
      lab({
        "spy.mjs": [
          'import fs from "node:fs";',
          'import { syncBuiltinESMExports } from "node:module";',
          "const opened = [];",
          'for (const name of ["readFileSync", "openSync", "readdirSync", "writeFileSync", "copyFileSync", "createReadStream"]) {',
          "  const real = fs[name];",
          "  fs[name] = (file, ...rest) => (opened.push(`${name} ${file}`), real(file, ...rest));",
          "}",
          "syncBuiltinESMExports();",
          'process.on("exit", () => console.error(JSON.stringify(opened)));',
        ].join("\n"),
      }),
      "spy.mjs",
    );
    const r = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(spy).href, script, "--list", "--root", root],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    const inLab = (JSON.parse(r.stderr.trim().split("\n").at(-1)!) as string[])
      .map((one) => /^(\w+) (.*)$/.exec(one)!)
      .map(([, how, file]) => ({
        how,
        rel: path
          .relative(realpathSync.native(root), file)
          .split(path.sep)
          .join("/"),
      }))
      .filter(({ rel }) => !rel.startsWith("..") && !path.isAbsolute(rel));
    const allowed = new Set([
      ...files,
      "src/lib/lab.ts",
      "package.json",
      ".beyondles-shared.json",
    ]);
    expect(inLab.length).toBeGreaterThan(files.length - 1);
    expect(
      inLab.filter(
        ({ how, rel }) => how !== "readFileSync" || !allowed.has(rel),
      ),
    ).toEqual([]);
  });

  it("refuses a folder that is no Lab", () => {
    const folders: Record<string, string>[] = [
      { "package.json": "{}" },
      { "src/lib/lab.ts": "export const X = 1;\n" },
    ];
    for (const folder of folders) {
      const r = run("--list", "--root", lab(folder));
      expect(r.status).toBe(1);
      expect(r.err).toContain("src/lib/lab.ts");
      expect(r.out).toBe("");
    }
    expect(run("--list").status).toBe(2);
  });

  it("shows no file outside the list, however it is written", () => {
    const root = lab({ "src/lib/lab.ts": LAB_TS });
    for (const file of [
      "src/lib/scopes.ts",
      ".env.example",
      "../package.json",
      "src/lib/../../package.json",
      "./src/lib/auth.ts",
      path.join(repoRoot, "package.json"),
      "constructor",
      "",
    ]) {
      const r = run("--list", "--root", root, "--show", file);
      expect(r.status, file).toBe(1);
      expect(r.out, file).toBe("");
      expect(r.err, file).toContain("no frame file");
    }
  });

  it("refuses to run from a Lab's own copy: only the template can show the template", () => {
    const root = lab(
      wholeLab({
        "scripts/support/frame-manifest.json": JSON.stringify(manifest),
      }),
    );
    const r = spawnSync(
      process.execPath,
      [
        path.join(root, "scripts", "support", "frame-manifest.mjs"),
        "--list",
        "--root",
        root,
      ],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/only the template/);
  });
});

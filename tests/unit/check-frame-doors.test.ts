import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  compareVersions,
  doorsPinFindings,
  loadDoorsPins,
  newestDoorsVersion,
  pinSetFor,
  sharedVersionFindings,
} from "../../scripts/support/doors-pin.mjs";
import { walkFiles } from "../../scripts/support/driver.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * Blocks 5d and 5e: the copy of doors is byte for byte the digest set of the
 * version the Lab DECLARES, and every module, the manifest and CI name one
 * shared version. The pin table here is synthetic: three sets, the last one
 * open-ended, as the real table is.
 */

afterEach(cleanLabs);

const sha = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const OLD = {
  "a.ts": "export const a = 1;\n",
  "b.ts": "export const b = 1;\n",
};
const MID = {
  "a.ts": "export const a = 2;\n",
  "b.ts": "export const b = 1;\n",
};
const NEW = {
  "a.ts": "export const a = 3;\n",
  "b.ts": "export const b = 1;\n",
};
const digests = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)]));
const PINS = {
  sets: [
    { from: "1.5.1", to: "1.7.0", ts: digests(OLD), "ts+.js": {}, cjs: {} },
    { from: "1.8.0", to: "1.13.0", ts: digests(MID), "ts+.js": {}, cjs: {} },
    { from: "1.14.0", to: null, ts: digests(NEW), "ts+.js": {}, cjs: {} },
  ],
};

function doorsCopy(version: string, files: Record<string, string>) {
  const entries: Record<string, string> = {
    "src/lib/doors/.shared-version": `${version}\n`,
  };
  for (const [name, text] of Object.entries(files))
    entries[`src/lib/doors/${name}`] = text;
  const ctx = ctxOf(entries);
  const io = {
    read: ctx.read,
    exists: ctx.exists,
    list: () => ctx.files.filter((f: string) => f.startsWith("src/lib/doors/")),
  };
  return doorsPinFindings(io, "src/lib/doors", "ts", { pins: PINS });
}

describe("block 5d: doors follow the declared version", () => {
  it("passes a copy equal to its range (declared 1.9.2, content of 1.8.0 to 1.13.0)", () => {
    expect(doorsCopy("1.9.2", MID)).toEqual([]);
  });

  it("passes a later release that did not change doors (open set)", () => {
    expect(doorsCopy("1.15.0", NEW)).toEqual([]);
  });

  it("fails a copy whose content belongs to another version", () => {
    const out = doorsCopy("1.9.2", OLD);
    expect(out).toEqual([
      expect.stringContaining(
        "src/lib/doors/a.ts differs from doors 1.8.0 to 1.13.0",
      ),
    ]);
    expect(out[0]).toContain("sync doors again from beyondles-shared 1.9.2");
  });

  it("fails one edited file and names the open set's hint", () => {
    const out = doorsCopy("1.14.0", {
      ...NEW,
      "b.ts": "export const b = 2;\n",
    });
    expect(out).toEqual([
      expect.stringContaining(
        "src/lib/doors/b.ts differs from doors 1.14.0 or later",
      ),
    ]);
    expect(out[0]).toContain(
      "take the template's scripts/support/doors-pins.json, never edit it",
    );
  });

  it("fails an extra file and a missing file", () => {
    expect(doorsCopy("1.9.2", { ...MID, "c.ts": "x" })).toEqual([
      expect.stringContaining(
        "src/lib/doors/c.ts is not part of doors 1.8.0 to 1.13.0",
      ),
    ]);
    expect(doorsCopy("1.9.2", { "a.ts": MID["a.ts"] })).toEqual([
      expect.stringContaining(
        "src/lib/doors/b.ts of doors 1.8.0 to 1.13.0 is missing",
      ),
    ]);
  });

  it("fails a version older than every set, and a version that is not one", () => {
    expect(doorsCopy("1.4.0", OLD)).toEqual([
      expect.stringContaining(
        "doors 1.4.0 is older than every version this frame check knows",
      ),
    ]);
    expect(doorsCopy("latest", OLD)).toEqual([
      expect.stringContaining('says "latest", not a version'),
    ]);
  });

  it("normalises CRLF before hashing", () => {
    expect(
      doorsCopy("1.9.2", {
        "a.ts": MID["a.ts"].replace(/\n/g, "\r\n"),
        "b.ts": MID["b.ts"],
      }),
    ).toEqual([]);
  });

  it("picks sets by range", () => {
    expect(pinSetFor(PINS, "1.7.0")?.from).toBe("1.5.1");
    expect(pinSetFor(PINS, "1.8.0")?.from).toBe("1.8.0");
    expect(pinSetFor(PINS, "2.0.0")?.from).toBe("1.14.0");
    expect(pinSetFor(PINS, "1.5.0")).toBeNull();
    expect(compareVersions("1.10.0", "1.9.2")).toBeGreaterThan(0);
  });
});

describe("the real pin table", () => {
  it("has consecutive ranges with one open set at the end", () => {
    const pins = loadDoorsPins();
    expect(pins.sets.at(-1).to).toBeNull();
    for (const set of pins.sets.slice(0, -1)) expect(set.to).not.toBeNull();
    expect(newestDoorsVersion(pins)).toBe(pins.sets.at(-1).from);
  });

  it("accepts the template's own copy of doors", () => {
    const read = (rel: string) =>
      readFileSync(path.join(repoRoot, ...rel.split("/")), "utf8");
    const doors = walkFiles(repoRoot, "src/lib/doors");
    const io = {
      read,
      exists: (rel: string) => rel === "src/lib/doors" || doors.includes(rel),
      list: () => doors,
    };
    expect(doorsPinFindings(io, "src/lib/doors", "ts")).toEqual([]);
  });
});

describe("block 5e: one shared version", () => {
  const manifest = (version: string) => ({
    version,
    modules: [
      { name: "doors", dest: "src/lib/doors" },
      { name: "app-shell", dest: "src/components/app-shell" },
    ],
  });

  it("passes when manifest, every module and CI agree", () => {
    const ctx = ctxOf({
      "src/lib/doors/.shared-version": "1.14.0\n",
      "src/components/app-shell/.shared-version": "1.14.0\n",
    });
    expect(
      sharedVersionFindings({
        manifest: manifest("1.14.0"),
        read: ctx.read,
        exists: ctx.exists,
        workflows: [
          {
            rel: ".github/workflows/ci.yml",
            text: "      - uses: beyondles-ai/beyondles-shared/check@v1.14.0\n",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("fails one module on another version", () => {
    const ctx = ctxOf({
      "src/lib/doors/.shared-version": "1.9.2\n",
      "src/components/app-shell/.shared-version": "1.5.1\n",
    });
    expect(
      sharedVersionFindings({
        manifest: manifest("1.9.2"),
        read: ctx.read,
        exists: ctx.exists,
        workflows: [],
      }),
    ).toEqual([
      "src/components/app-shell/.shared-version says 1.5.1, .beyondles-shared.json says 1.9.2: every module comes from ONE shared release; sync again",
    ]);
  });

  it("fails CI that runs the shared check at another version", () => {
    const ctx = ctxOf({
      "src/lib/doors/.shared-version": "1.14.0\n",
      "src/components/app-shell/.shared-version": "1.14.0\n",
    });
    const out = sharedVersionFindings({
      manifest: manifest("1.14.0"),
      read: ctx.read,
      exists: ctx.exists,
      workflows: [
        {
          rel: ".github/workflows/ci.yml",
          text: "jobs:\n  x:\n    steps:\n      - uses: beyondles-ai/beyondles-shared/check@v1.5.1\n",
        },
      ],
    });
    expect(out).toEqual([
      ".github/workflows/ci.yml:4: runs beyondles-shared/check@v1.5.1, .beyondles-shared.json says 1.14.0: use check@v1.14.0",
    ]);
  });

  describe("a shared state without a release tag yet", () => {
    const COMMIT = "0123456789abcdef0123456789abcdef01234567";
    const pins = {
      sets: [
        { from: "1.13.0", to: "1.13.2", ts: {} },
        { from: "1.14.0", to: null, commit: COMMIT, ts: {} },
      ],
    };
    const findings = (ref: string, version = "1.14.0", table = pins) => {
      const ctx = ctxOf({
        "src/lib/doors/.shared-version": `${version}\n`,
        "src/components/app-shell/.shared-version": `${version}\n`,
      });
      return sharedVersionFindings({
        manifest: manifest(version),
        read: ctx.read,
        exists: ctx.exists,
        workflows: [
          {
            rel: ".github/workflows/ci.yml",
            text: `      - uses: beyondles-ai/beyondles-shared/check@${ref}\n`,
          },
        ],
        pins: table,
      });
    };

    it("lets CI name the one commit the digest table was made from, or already the tag", () => {
      expect(findings(COMMIT)).toEqual([]);
      expect(findings("v1.14.0")).toEqual([]);
    });

    it.each([
      ["another commit", COMMIT.replace("0", "f")],
      ["the commit cut short", COMMIT.slice(0, 7)],
      ["a branch", "develop"],
      ["another release", "v1.13.2"],
    ])("fails %s", (_name, ref) => {
      expect(findings(ref)).toEqual([
        `.github/workflows/ci.yml:1: runs beyondles-shared/check@${ref}, .beyondles-shared.json says 1.14.0: use check@v1.14.0 (until that tag exists: check@${COMMIT})`,
      ]);
    });

    it("fails the commit for every other version, and once the table comes from the tag", () => {
      expect(findings(COMMIT, "1.15.0")).toHaveLength(1);
      expect(findings(COMMIT, "1.13.0")).toHaveLength(1);
      expect(
        findings(COMMIT, "1.14.0", {
          sets: [{ from: "1.14.0", to: null, ts: {} }] as never,
        }),
      ).toHaveLength(1);
    });
  });

  it("holds the template's own CI to its own digest table", () => {
    const text = readFileSync(
      path.join(repoRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    );
    const refs = [
      ...text.matchAll(/uses: beyondles-ai\/beyondles-shared\/check@(\S+)/g),
    ].map((m) => m[1]);
    const last = loadDoorsPins().sets.at(-1);
    expect(refs).toEqual([last.commit ?? `v${last.from}`]);
  });
});

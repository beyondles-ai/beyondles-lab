import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import { runCommands } from "../../scripts/support/ci-rules.mjs";
import { runBlocks } from "../../scripts/support/driver.mjs";
import {
  frameIntegrityFindings,
  normaliseText,
  sha256,
} from "../../scripts/support/frame-manifest.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * Fixes from the review of the frame check (template PR for card 496): each
 * real Lab construct that a new rule wrongly failed is a passing fixture
 * here, next to the failing case the rule exists for.
 */

afterEach(cleanLabs);

function block(
  id: string,
  files: Record<string, string | Buffer>,
  manifest: object | null = null,
) {
  const [result] = runBlocks(
    ctxOf(files),
    labBlocks(manifest).filter((b: { id: string }) => b.id === id),
  );
  return result;
}

describe("block 2: the repo root", () => {
  it("passes common tool settings (real Lab roots)", () => {
    expect(
      block("2", {
        "playwright.config.ts": "",
        "vitest.integration.config.ts": "",
        "tsconfig.worker.json": "{}",
        "components.json": "{}",
        ".nvmrc": "22\n",
      }).findings,
    ).toEqual([]);
  });

  it("sends a root document to docs/ and still fails an unknown file", () => {
    expect(
      block("2", { "DEPLOYMENT.md": "# x\n", "notes.txt": "x" }).findings,
    ).toEqual([
      "unexpected document at the repo root: DEPLOYMENT.md; documents live in docs/ (move it there and date it)",
      expect.stringContaining('unexpected file at the repo root: "notes.txt"'),
    ]);
  });
});

describe("block 7: no empty text", () => {
  it("fails an empty text in one language", () => {
    expect(
      block("7", {
        "messages/de.json": '{"a":{"b":""}}',
        "messages/en.json": '{"a":{"b":"Saved."}}',
      }).findings,
    ).toEqual([
      expect.stringMatching(/^the German messages have an empty text: a\.b/),
    ]);
  });
});

describe("blocks 7 and 7b read each Lab's own messages", () => {
  it("judges a second Lab in the same process by its own texts", () => {
    const clean = {
      "messages/de.json": '{"a":{"b":"Gespeichert."}}',
      "messages/en.json": '{"a":{"b":"Saved."}}',
    };
    const bad = {
      "messages/de.json": '{"a":{"b":"Kannst du das?"}}',
      "messages/en.json": '{"a":{"c":"Can you?"}}',
    };
    const blocks = labBlocks(null).filter((b: { id: string }) =>
      ["7", "7b"].includes(b.id),
    );
    const first = runBlocks(ctxOf(clean), blocks);
    const second = runBlocks(ctxOf(bad), blocks);
    expect(first.map((r: { status: string }) => r.status)).toEqual([
      "ok",
      "ok",
    ]);
    expect(second.map((r: { status: string }) => r.status)).toEqual([
      "fail",
      "fail",
    ]);
  });
});

describe("block 5e: only the known shared modules", () => {
  it("fails an invented module that would hide a folder from the code rules", () => {
    const findings = block("5e", {
      ".beyondles-shared.json": JSON.stringify({
        version: "1.14.0",
        modules: [
          { name: "doors", dest: "src/lib/doors" },
          { name: "x", dest: "src/server" },
        ],
      }),
      "src/lib/doors/.shared-version": "1.14.0\n",
      "src/server/.shared-version": "1.14.0\n",
    }).findings;
    expect(findings).toEqual([
      expect.stringMatching(
        /^\.beyondles-shared\.json declares \{"name":"x","dest":"src\/server"\}: only doors -> src\/lib\/doors/,
      ),
    ]);
  });

  it("checks the code of an invented module like the Lab's own", () => {
    const findings = block("9", {
      ".beyondles-shared.json": JSON.stringify({
        version: "1.14.0",
        modules: [{ name: "x", dest: "src/server" }],
      }),
      "src/server/a.ts": "try { go(); } catch {}\n",
    }).findings;
    expect(findings).toHaveLength(1);
  });
});

describe("block 18: frame integrity", () => {
  const ci = readFileSync(
    path.join(repoRoot, ".github", "workflows", "ci.yml"),
    "utf8",
  );

  it("accepts ci.yml on another shared release (5e keeps the version one)", () => {
    const other = ci.replace(
      /beyondles-shared\/check@v\d+\.\d+\.\d+/g,
      "beyondles-shared/check@v1.15.0",
    );
    expect(other).not.toBe(ci);
    const manifest = {
      files: { ".github/workflows/ci.yml": sha256(normaliseText(ci)) },
    };
    expect(
      frameIntegrityFindings(
        ctxOf({ ".github/workflows/ci.yml": other }),
        manifest,
      ),
    ).toEqual([]);
    // Any other change still fails.
    expect(
      frameIntegrityFindings(
        ctxOf({ ".github/workflows/ci.yml": other + "# own step\n" }),
        manifest,
      ),
    ).toHaveLength(1);
  });

  it("fails an extra file in the frame check's own folder", () => {
    expect(
      frameIntegrityFindings(
        ctxOf({ "scripts/support/own.mjs": "export const x = 1;\n" }),
        { files: {} },
      ),
    ).toEqual([
      expect.stringMatching(
        /^scripts\/support\/own\.mjs is not a file of the frame check/,
      ),
    ]);
  });
});

describe("block 13: colour rules on the closed pages only", () => {
  const shared = {
    ".beyondles-shared.json": JSON.stringify({
      modules: [{ name: "app-shell", dest: "src/components/app-shell" }],
    }),
  };

  it("passes literal colours in mail and public renderers, relative colour syntax, a CSS mask and an own custom property (real Lab constructs)", () => {
    expect(
      block("13", {
        ...shared,
        "src/lib/email/layout.ts":
          'const html = `<td style="background:#0b1f3a;color:rgb(255,255,255)">`;\n',
        "src/server/reminders/link-page.ts":
          'const accent = "#7c3aed";\n',
        "src/app/manifest.ts": 'export default { theme_color: "#ffffff" };\n',
        "src/components/x.tsx":
          'const s = { borderColor: "oklch(from currentColor l c h / 0.4)" };\nconst t = "bg-[var(--share-amber-50)]";\n',
        "src/app/shadcn-base.css":
          ".fade { mask-image: linear-gradient(to bottom, #000 70%, transparent); }\n",
      }).findings,
    ).toEqual([]);
  });

  it("still fails a raw hex or an inline colour on a page", () => {
    const { findings } = block("13", {
      ...shared,
      "src/app/(app)/page.tsx":
        'const a = "#ff0000";\nconst b = { color: "rgba(0,0,0,0.5)" };\n',
      "src/app/globals.css": ".x { color: #123456; }\n",
    });
    expect(findings.map((f: string) => f.split(": ")[0])).toEqual([
      "src/app/(app)/page.tsx:1",
      "src/app/(app)/page.tsx:2",
      "src/app/globals.css:1",
    ]);
  });
});

describe("block 3: app steps are commands, not text", () => {
  it("reads run lines, run blocks, chained commands and arguments; ignores echo", () => {
    expect(
      runCommands([
        "      - run: npm test -- --coverage",
        "      - run: npm run build && npm run check:frame",
        "      - name: lint",
        "        run: |",
        "          npm ci",
        "          npm run lint",
        "      - run: echo npm run typecheck",
      ]),
    ).toEqual([
      "npm test -- --coverage",
      "npm run build",
      "npm run check:frame",
      "npm ci",
      "npm run lint",
    ]);
  });
});

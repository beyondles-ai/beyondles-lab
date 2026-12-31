import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  EXAMPLE_FILES,
  FRAME_FILES,
  computeFrameManifest,
  frameIntegrityFindings,
  loadFrameManifest,
  normaliseText,
  notTestedSection,
  sha256,
} from "../../scripts/support/frame-manifest.mjs";
import { cleanLabs, ctxOf, repoRoot, TEMPLATE_KEY, TEMPLATE_NAME, TEMPLATE_UPPER } from "../fixtures/check-frame/lab";

/**
 * Block 18: the frame files a Lab keeps byte for byte (after its rename).
 * The manifest is generated in the template and compared with the Lab's
 * files after the Lab's names are turned back into the template's.
 */

afterEach(cleanLabs);

const AUTH = `import { LAB_KEY } from "@/lib/lab";\n// ${TEMPLATE_NAME} signs in through the Suite.\nexport const COOKIE = "${TEMPLATE_KEY}-session";\nexport const ENV = "${TEMPLATE_UPPER}_URL";\n`;
const manifestFor = (files: Record<string, string>) => ({
  files: Object.fromEntries(
    Object.entries(files).map(([rel, text]) => [
      rel,
      sha256(normaliseText(text)),
    ]),
  ),
});
const LAB_TS =
  'export const LAB_KEY = "samplelab";\nexport const LAB_NAME = "SampleLab";\n';

describe("block 18: frame integrity", () => {
  const manifest = manifestFor({ "src/lib/auth.ts": AUTH });

  it("passes the template's own file", () => {
    expect(
      frameIntegrityFindings(ctxOf({ "src/lib/auth.ts": AUTH }), manifest),
    ).toEqual([]);
  });

  it("passes a renamed copy (names replaced by npm run rename)", () => {
    const renamed = AUTH.replaceAll(TEMPLATE_KEY, "samplelab")
      .replaceAll(TEMPLATE_NAME, "SampleLab")
      .replaceAll(TEMPLATE_UPPER, "SAMPLELAB");
    expect(
      frameIntegrityFindings(
        ctxOf({ "src/lib/lab.ts": LAB_TS, "src/lib/auth.ts": renamed }),
        manifest,
      ),
    ).toEqual([]);
  });

  it("passes CRLF line endings", () => {
    expect(
      frameIntegrityFindings(
        ctxOf({ "src/lib/auth.ts": AUTH.replace(/\n/g, "\r\n") }),
        manifest,
      ),
    ).toEqual([]);
  });

  it("fails one changed line and says what to do", () => {
    const out = frameIntegrityFindings(
      ctxOf({ "src/lib/auth.ts": AUTH.replace("Suite", "Lab") }),
      manifest,
    );
    expect(out).toEqual([
      "frame file differs from the template: src/lib/auth.ts. Take the template's file; a Lab need goes into docs/OFFEN.md, never into the frame file",
    ]);
  });

  it("fails a missing frame file", () => {
    expect(frameIntegrityFindings(ctxOf({}), manifest)).toEqual([
      "frame file missing: src/lib/auth.ts. Take the template's file",
    ]);
  });

  it("fails without a manifest next to the check", () => {
    expect(frameIntegrityFindings(ctxOf({}), null)[0]).toMatch(
      /frame-manifest\.json is missing/,
    );
  });
});

/**
 * Only the template's own tree computes to the committed manifest: a Lab has
 * its own example objects and icons, and block 18 checks its frame files
 * instead. So this case runs in the template repository only.
 */
const IN_TEMPLATE = new RegExp(String.raw`LAB_KEY\s*=\s*"${TEMPLATE_KEY}"`).test(
  readFileSync(path.join(repoRoot, "src", "lib", "lab.ts"), "utf8"),
);

describe("the committed manifest", () => {
  it.runIf(IN_TEMPLATE)("equals a fresh compute over the template tree (regenerate after every frame change)", () => {
    const supportFiles = readdirSync(
      path.join(repoRoot, "scripts", "support"),
    ).map((n) => `scripts/support/${n}`);
    expect(loadFrameManifest()).toEqual(
      computeFrameManifest(repoRoot, { supportFiles }),
    );
  });

  it("lists every frame file of FRAME_FILES and the example object", () => {
    const manifest = loadFrameManifest();
    for (const rel of FRAME_FILES)
      expect(Object.keys(manifest.files), rel).toContain(rel);
    for (const rel of EXAMPLE_FILES)
      expect(Object.keys(manifest.example), rel).toContain(rel);
  });

  it("pins no file that holds a list the Lab fills", () => {
    for (const rel of [
      "src/lib/scopes.ts",
      "src/server/jobs/heartbeat.ts",
      "src/lib/platform/access.ts",
      "src/lib/platform/memory.ts",
      "src/lib/lab.ts",
      "src/lib/access/registry.ts",
      "src/lib/access/lab-principals.ts",
      "src/lib/access/labels.ts",
      "src/lib/access/hooks.ts",
      "src/server/access-unfiltered.ts",
      "src/server/pause-open-doors.ts",
    ])
      expect(FRAME_FILES).not.toContain(rel);
  });

  it("pins the middleware and the error envelope: their Lab needs have named extension points", () => {
    for (const rel of ["src/middleware.ts", "src/lib/api-errors.ts", "src/lib/customer-host.ts"])
      expect(FRAME_FILES).toContain(rel);
  });
});

describe("helpers", () => {
  it("turns a Lab's names back into the template's, longest first", () => {
    expect(
      normaliseText("SampleLab samplelab SAMPLELAB", {
        labKey: "samplelab",
        labName: "SampleLab",
      }),
    ).toBe(`${TEMPLATE_NAME} ${TEMPLATE_KEY} ${TEMPLATE_UPPER}`);
    expect(normaliseText("a\r\nb", {})).toBe("a\nb");
  });

  it("reads the shared check at a release and at a full commit as the same text, nothing else", () => {
    const step = (ref: string) =>
      normaliseText(`uses: beyondles-ai/beyondles-shared/check@${ref}\n`);
    const release = step("v1.19.0");
    expect(step("0123456789abcdef0123456789abcdef01234567")).toBe(release);
    for (const other of ["develop", "0123456", `${"a".repeat(41)}`])
      expect(step(other), other).not.toBe(release);
  });

  it("reads the handover's Not tested section up to the next heading", () => {
    const text = readFileSync(
      path.join(repoRoot, "docs", "HANDOVER.md"),
      "utf8",
    );
    expect(notTestedSection(text)).not.toBeNull();
    expect(notTestedSection("# H\n## Not tested\n- a\n- b\n## Next\nx")).toBe(
      "- a\n- b",
    );
    expect(notTestedSection("# nothing")).toBeNull();
  });
});

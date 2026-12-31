import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import { runCommands } from "../../scripts/support/ci-rules.mjs";
import {
  appAddressOf,
  colourOutOfScope,
  publicPathsOf,
} from "../../scripts/support/design-rules.mjs";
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
      /beyondles-shared\/check@(?:v\d+\.\d+\.\d+|[0-9a-f]{40})/g,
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
        "src/server/reminders/link-page.ts": 'const accent = "#7c3aed";\n',
        "src/app/manifest.ts": 'export default { theme_color: "#ffffff" };\n',
        "src/components/x.tsx":
          'const s = { borderColor: "oklch(from currentColor l c h / 0.4)" };\nconst t = "bg-[var(--share-amber-50)]";\n',
        "src/app/shadcn-base.css":
          ".fade { mask-image: linear-gradient(to bottom, #000 70%, transparent); }\n",
      }).findings,
    ).toEqual([]);
  });

  // Owner decision D1 (2026-12-01): the colour rules apply only to the pages
  // behind the login and their components.
  const MIDDLEWARE =
    'const PUBLIC_PATHS = [\n  "/api/health",\n  // A visitor opens the shared result without a Suite account.\n  "/shared/",\n];\n';

  it("passes public pages with inline styles, mail templates, report renderers and embeddable widgets (D1)", () => {
    expect(
      block("13", {
        ...shared,
        "src/middleware.ts": MIDDLEWARE,
        "src/app/(public)/shared/[token]/page.tsx":
          'export default function P() { return <div style={{ background: "#0b1f3a", color: "rgb(255,255,255)" }} className="text-zinc-50" />; }\n',
        "src/components/emails/welcome.tsx":
          'export const Welcome = () => <td style={{ color: "#111111" }} className="bg-[#fafafa]" />;\n',
        "src/components/widget.css": ".bl-widget { color: #7c3aed; }\n",
        "src/app/embed.js/route.ts":
          'const css = ".x{background:#ffffff;color:rgba(0,0,0,.8)}";\n',
        "src/server/reports/report-render.ts":
          'const head = `<th style="background:#0b1f3a" class="text-gray-700">`;\n',
        "src/lib/mail-theme.ts": 'export const ACCENT = "bg-violet-600";\n',
      }).findings,
    ).toEqual([]);
  });

  it("still fails the closed pages: a page in (app) named like mail, a page not on a public path, a closed component, the sidebar (D1)", () => {
    const { findings } = block("13", {
      ...shared,
      "src/middleware.ts": MIDDLEWARE,
      "src/app/(app)/emails/page.tsx": 'const a = "#ff0000";\n',
      "src/app/(public)/results/page.tsx":
        'const s = { color: "rgb(1,2,3)" };\n',
      "src/components/notes/note-card.tsx": 'const c = "text-zinc-500";\n',
      "src/lib/lab-nav.tsx": 'const c = "bg-[#123456]";\n',
      // Outside (app) but not on a public path: behind the login, whatever
      // the folder is called.
      "src/app/mail/page.tsx":
        'export default function P() { return <div className="bg-zinc-100" style={{ color: "#ff0000" }} />; }\n',
      "src/app/(public)/emails/page.tsx": 'const a = "#00ff00";\n',
    });
    expect(
      findings.map((f: string) => f.split(": ").slice(0, 2).join(": ")),
    ).toEqual([
      "src/app/(app)/emails/page.tsx:1: raw hex colour",
      "src/app/(public)/emails/page.tsx:1: raw hex colour",
      "src/app/(public)/results/page.tsx:1: inline colour function",
      "src/app/mail/page.tsx:1: Tailwind default palette class",
      "src/app/mail/page.tsx:1: raw hex colour",
      "src/components/notes/note-card.tsx:1: Tailwind default palette class",
      "src/lib/lab-nav.tsx:1: arbitrary colour class",
    ]);
  });

  it("reads the public paths of the middleware and the address of a file (D1)", () => {
    expect(publicPathsOf(MIDDLEWARE)).toEqual(["/api/health", "/shared/"]);
    expect(appAddressOf("src/app/(public)/shared/[token]/page.tsx")).toBe(
      "/shared/[token]",
    );
    expect(appAddressOf("src/app/page.tsx")).toBe("/");
    const out = colourOutOfScope(["/shared/", "/"]);
    expect(out("src/app/(public)/shared/[token]/page.tsx")).toBe(true);
    // "/" never opens everything.
    expect(out("src/app/(app)/page.tsx")).toBe(false);
    expect(out("src/app/(app)/widgets/page.tsx")).toBe(false);
    // A widget name exempts an embeddable script or stylesheet, never a component.
    expect(out("src/components/widgets/frame.tsx")).toBe(false);
    expect(out("src/components/dashboard/widget.tsx")).toBe(false);
    expect(out("src/components/widgets/loader.js")).toBe(true);
    expect(out("src/components/widget.css")).toBe(true);
    expect(out("src/components/mailbox-list.tsx")).toBe(false);
    // Under src/app only PUBLIC_PATHS decides for a page or component; the
    // name rules still exempt a non-component file there.
    expect(out("src/app/mail/page.tsx")).toBe(false);
    expect(out("src/app/embed/page.tsx")).toBe(false);
    expect(out("src/app/embed.js/route.ts")).toBe(true);
    // The signed-in group stays closed even when a public path covers it.
    expect(colourOutOfScope(["/notes"])("src/app/(app)/notes/page.tsx")).toBe(
      false,
    );
  });

  it("keeps the colour rules on dashboard widgets, a page in (app) under a public path, and an exempt file a closed page imports (D1)", () => {
    const { findings } = block("13", {
      ...shared,
      "src/middleware.ts":
        'const PUBLIC_PATHS = ["/api/health", "/notes", "/shared/"];\n',
      "src/app/(app)/notes/page.tsx": 'const a = "#ff0000";\n',
      "src/components/dashboard/widget.tsx":
        'export const W = () => <div className="text-zinc-500" />;\n',
      "src/components/widgets/stat-tile.tsx":
        'export const T = () => <div className="bg-[#123456]" />;\n',
      "src/app/(app)/page.tsx":
        'import { T } from "@/components/widgets/stat-tile";\nimport { Card } from "../../components/emails/card";\nexport default function P() { return <T />; }\n',
      "src/components/emails/card.tsx":
        'export const Card = () => <td style={{ color: "#111111" }} />;\n',
      // Not imported by a closed page: stays out of scope.
      "src/components/emails/welcome.tsx":
        'export const Welcome = () => <td style={{ color: "#222222" }} />;\n',
      // A closed page -> an in-scope helper -> a re-export from an exempt folder.
      "src/app/(app)/x/page.tsx":
        'import { boxClass } from "@/lib/ui";\nexport default function P() { return <div className={boxClass} />; }\n',
      "src/lib/ui.ts": 'export { boxClass } from "./mail/classes";\n',
      "src/lib/mail/classes.ts": 'export const boxClass = "bg-zinc-100";\n',
    });
    expect(
      findings.map((f: string) => f.split(": ").slice(0, 2).join(": ")),
    ).toEqual([
      "src/app/(app)/notes/page.tsx:1: raw hex colour",
      "src/components/dashboard/widget.tsx:1: Tailwind default palette class",
      "src/components/emails/card.tsx:1: raw hex colour",
      "src/components/widgets/stat-tile.tsx:1: arbitrary colour class",
      "src/components/widgets/stat-tile.tsx:1: raw hex colour",
      "src/lib/mail/classes.ts:1: Tailwind default palette class",
    ]);
    expect(
      findings.find((f: string) =>
        f.startsWith("src/components/emails/card.tsx"),
      ),
    ).toMatch(
      /\(src\/components\/emails\/card\.tsx is used by the closed page src\/app\/\(app\)\/page\.tsx; it keeps the colour rules\)$/,
    );
    expect(
      findings.find((f: string) => f.startsWith("src/lib/mail/classes.ts")),
    ).toMatch(/is used by the closed page src\/app\/\(app\)\/x\/page\.tsx;/);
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

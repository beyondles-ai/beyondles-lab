import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import {
  externalLinkHits,
  inlineColourHits,
  nativeDialogHits,
} from "../../scripts/support/design-rules.mjs";
import {
  phraseCandidates,
  staleHostFindings,
} from "../../scripts/support/docs-rules.mjs";
import { createContext, runBlocks } from "../../scripts/support/driver.mjs";
import { sha256 } from "../../scripts/support/frame-manifest.mjs";
import {
  MANDATORY_FILES,
  NOTES_EXPIRY_CRON,
  hasNotesExample,
} from "../../scripts/support/mandatory-files.mjs";
import { cleanLabs, ctxOf, repoRoot, TEMPLATE_KEY, TEMPLATE_NAME } from "../fixtures/check-frame/lab";

/**
 * The blocks that live in scripts/check-frame.mjs itself: 1, 5, 5b, 8, 9,
 * 10 to 10d, 13 (additions) and the icon block. One passing and one failing
 * fixture per rule.
 */

afterEach(cleanLabs);

const LAB_TS =
  'export const LAB_KEY = "samplelab";\nexport const LAB_NAME = "SampleLab";\n';
const TEMPLATE_PKG = JSON.stringify({
  name: TEMPLATE_KEY,
  description: `${TEMPLATE_NAME}, built from the beyondles-lab template.`,
});
const LAB_PKG = JSON.stringify({
  name: "samplelab",
  description: "SampleLab.",
});

function block(
  id: string,
  files: Record<string, string | Buffer>,
  options: { release?: boolean; manifest?: object; template?: boolean } = {},
) {
  const ctx = ctxOf(files, {
    release: options.release,
    template: options.template,
  });
  const [result] = runBlocks(
    ctx,
    labBlocks(options.manifest ?? null).filter(
      (b: { id: string }) => b.id === id,
    ),
  );
  return result;
}

describe("block 1: mandatory files", () => {
  it("never demands the group-wide loading boundary that block 13 forbids", () => {
    expect(MANDATORY_FILES).not.toContain("src/app/(app)/loading.tsx");
    expect(new Set(MANDATORY_FILES).size).toBe(MANDATORY_FILES.length);
  });

  it("fails an empty mandatory file and names a missing one", () => {
    const { findings } = block("1", { "src/lib/auth.ts": "" });
    expect(findings).toContain(
      "mandatory file is empty: src/lib/auth.ts (take the template's file)",
    );
    expect(findings).toContain(
      "missing mandatory file: public/icon-maskable.png (take it from the template)",
    );
  });

  it("passes the template (every mandatory file present and not empty)", () => {
    const [result] = runBlocks(
      createContext(repoRoot),
      labBlocks(null).filter((b: { id: string }) => b.id === "1"),
    );
    expect(result.findings).toEqual([]);
  });
});

describe("block 1: a check of the frame comes with the test that runs it", () => {
  it.each([
    ["tests/support/pause-check.ts", "tests/unit/pause-doors.test.ts"],
    ["tests/support/hidden-check.ts", "tests/unit/hidden-rows.test.ts"],
    ["src/server/jobs/access-jobs.ts", "tests/unit/access-jobs.test.ts"],
  ])("%s wants %s", (check, test) => {
    const about = (files: Record<string, string>) =>
      block("1", files).findings.filter((f: string) => f.includes(test));
    // A Lab that has not taken this part of the frame yet owes nothing.
    expect(about({})).toEqual([]);
    expect(about({ [check]: "x" })).toEqual([
      `missing mandatory file: ${test} (take it from the template): it runs ${check}, which says nothing without it`,
    ]);
    expect(about({ [check]: "x", [test]: "" })).toEqual([
      `mandatory file is empty: ${test} (take the template's file)`,
    ]);
    expect(about({ [check]: "x", [test]: "x" })).toEqual([]);
  });
});

describe("blocks 5 and 5b: one platform key per purpose", () => {
  const env = [
    "NEXT_PUBLIC_PLATFORM_URL=",
    "NEXT_PUBLIC_APP_URL=",
    "PLATFORM_API_URL=",
    "PLATFORM_API_KEY=",
    "PLATFORM_EXPORT_KEY=",
    "PLATFORM_DELETE_KEY=",
    "PLATFORM_REASSIGN_KEY=",
    "BRAIN_API_URL=",
    "ON_BEHALF_ISSUER=",
    "MCP_SELF_BASE_URL=",
    "MCP_ENABLED=",
    "CONTRACT_CHECK=",
    "API_RATE_LIMIT_PER_MINUTE=",
    "MCP_RATE_LIMIT_PER_MINUTE=",
    "ON_BEHALF_RATE_LIMIT_PER_MINUTE=",
  ].join("\n");
  const compose =
    "services:\n  app:\n    environment:\n      PLATFORM_DELETE_KEY: x\n      PLATFORM_REASSIGN_KEY: x\n      API_RATE_LIMIT_PER_MINUTE: x\n      MCP_RATE_LIMIT_PER_MINUTE: x\n      ON_BEHALF_RATE_LIMIT_PER_MINUTE: x\n  toolchain:\n    image: x\n";
  const auth = (name: string) =>
    `const value = process.env.${name}?.trim() ?? "";\n// never ${name === "PLATFORM_EXPORT_KEY" ? "PLATFORM_DELETE_KEY" : "PLATFORM_EXPORT_KEY"}\n`;
  const ok = {
    ".env.example": env,
    "docker/docker-compose.yml": compose,
    "src/lib/platform-export-auth.ts": auth("PLATFORM_EXPORT_KEY"),
    "src/lib/platform-delete-auth.ts": auth("PLATFORM_DELETE_KEY"),
    "src/lib/platform-reassign-auth.ts": auth("PLATFORM_REASSIGN_KEY"),
  };

  it("passes every line, every key passed by app, one key per file", () => {
    expect(block("5", ok).findings).toEqual([]);
    expect(block("5b", ok).findings).toEqual([]);
  });

  it("fails without the MCP kill switch line (Dev #496)", () => {
    const { findings } = block("5", { ...ok, ".env.example": env.replace("MCP_ENABLED=\n", "") });
    expect(findings).toEqual([".env.example has no line MCP_ENABLED= (a frame variable; never remove one)"]);
  });

  it("fails a missing line and a rate limit set to 0", () => {
    const { findings } = block("5", {
      ...ok,
      ".env.example": env
        .replace("PLATFORM_REASSIGN_KEY=", "")
        .replace("MCP_RATE_LIMIT_PER_MINUTE=", "MCP_RATE_LIMIT_PER_MINUTE=0"),
    });
    expect(findings).toEqual([
      ".env.example has no line PLATFORM_REASSIGN_KEY= (a frame variable; never remove one)",
      ".env.example sets MCP_RATE_LIMIT_PER_MINUTE=0, which switches the limit off; leave it empty (the default) or give a number",
    ]);
  });

  it("fails a reassign check that falls back to the export key, and a key app does not pass", () => {
    const { findings } = block("5b", {
      ...ok,
      "docker/docker-compose.yml": compose.replace(
        "      PLATFORM_REASSIGN_KEY: x\n",
        "",
      ),
      "src/lib/platform-reassign-auth.ts":
        "const v = process.env.PLATFORM_REASSIGN_KEY ?? process.env.PLATFORM_EXPORT_KEY;\n",
    });
    expect(findings).toEqual([
      expect.stringContaining(
        "service app does not pass PLATFORM_REASSIGN_KEY",
      ),
      "src/lib/platform-reassign-auth.ts reads PLATFORM_EXPORT_KEY; one key per purpose (export, delete, reassign), never a fallback to another",
    ]);
  });
});

describe("block 8: template leftovers", () => {
  const example = "export function listNotes() {}\n";
  const manifest = {
    example: { "src/server/services/notes.ts": sha256(example) },
  };

  it("skips the template repo", () => {
    expect(
      block("8", { "package.json": TEMPLATE_PKG }, { manifest, template: true })
        .status,
    ).toBe("skipped");
  });

  it("fails an unrenamed Lab that copies the template's package.json (not the template repository)", () => {
    const result = block(
      "8",
      {
        "package.json": TEMPLATE_PKG,
        "src/lib/lab.ts":
          `export const LAB_KEY = "${TEMPLATE_KEY}";\nexport const LAB_NAME = "${TEMPLATE_NAME}";\n`,
      },
      { manifest },
    );
    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.stringContaining("package.json still carries the template name"),
    );
  });

  it("passes a Lab whose own object is called Note but is its own code", () => {
    const { findings } = block(
      "8",
      {
        "package.json": LAB_PKG,
        "src/lib/lab.ts": LAB_TS,
        "src/server/services/notes.ts":
          "export function listNotes(a: Actor) { return a; }\n",
      },
      { manifest },
    );
    expect(findings).toEqual([]);
  });

  it("fails the template's example left unchanged", () => {
    const { findings } = block(
      "8",
      {
        "package.json": LAB_PKG,
        "src/lib/lab.ts": LAB_TS,
        "src/server/services/notes.ts": example,
      },
      { manifest },
    );
    expect(findings).toEqual([
      "template example still unchanged: src/server/services/notes.ts; replace Note with your own objects or delete it",
    ]);
  });
});

// Owner decision D4 (2026-12-01): the expiry cron of the Notes example is
// mandatory only while the Lab still has the example.
describe("block 1: ops/cron/expire-notes.sh follows the Notes example", () => {
  const cronFindings = (files: Record<string, string>) =>
    block("1", files).findings.filter((f: string) =>
      f.includes("expire-notes.sh"),
    );
  const NOTE_MODEL = 'model Note {\n  id String @id\n  @@map("notes")\n}\n';

  it("is not in the fixed list", () => {
    expect(MANDATORY_FILES).not.toContain(NOTES_EXPIRY_CRON);
  });

  it("passes a Lab without notes and without the script", () => {
    expect(
      cronFindings({
        "prisma/schema.prisma":
          '// The Notes example was replaced.\nmodel Report {\n  id String @id\n  @@map("reports")\n}\n',
      }),
    ).toEqual([]);
  });

  it("passes a Lab with the Notes example and the script", () => {
    expect(
      cronFindings({
        "prisma/schema.prisma": NOTE_MODEL,
        "ops/cron/expire-notes.sh": "#!/bin/bash\n",
      }),
    ).toEqual([]);
  });

  it("fails a Lab that still has the Notes example (model or table) without the script", () => {
    for (const schema of [
      NOTE_MODEL,
      'model Memo {\n  id String @id\n  @@map("notes")\n}\n',
    ])
      expect(cronFindings({ "prisma/schema.prisma": schema })[0]).toMatch(
        /^missing mandatory file: ops\/cron\/expire-notes\.sh .*still has the Notes example/,
      );
  });

  it("reads the schema, not its comments", () => {
    expect(hasNotesExample("// model Note {\nmodel Report {\n}\n")).toBe(false);
    expect(hasNotesExample("model Note {\n}\n")).toBe(true);
  });
});

describe("block 9: no swallowed failure", () => {
  it("passes a catch that logs, and skips the generated shared copies", () => {
    const { findings } = block("9", {
      ".beyondles-shared.json": JSON.stringify({
        modules: [{ name: "brain-client", dest: "src/lib/brain-client" }],
      }),
      "src/lib/a.ts": "try { x(); } catch (e) {\n  console.error(e);\n}\n",
      "src/lib/brain-client/http.ts": "try { x(); } catch {}\n",
    });
    expect(findings).toEqual([]);
  });

  it("fails a multi-line empty catch and a catch holding only a placeholder comment", () => {
    const { findings } = block("9", {
      "src/lib/a.ts": "try {\n  x();\n} catch {\n}\n",
      "src/lib/b.ts": "try { x(); } catch (e) {\n  // ignore, it is fine\n}\n",
      "ops/x.sh": "rm -f a || true\n",
    });
    expect(findings.map((f: string) => f.split(";")[0])).toEqual([
      "src/lib/a.ts:3: empty catch block",
      'src/lib/b.ts:1: empty catch block with a comment that gives no reason ("ignore, it is fine")',
      "ops/x.sh:1: `|| true` hides a failed command",
    ]);
  });

  // Owner decision D2 (2026-12-01): a catch that carries a written reason passes.
  it("passes a catch whose comment states the reason as a sentence (block and line comments, .catch too)", () => {
    const { findings } = block("9", {
      "src/components/a.tsx":
        "try { localStorage.setItem(k, v); } catch {\n  // Storage is blocked in a private window; the list still works without it.\n}\n",
      "src/lib/b.ts":
        "try { x(); } catch (e) { /* The file may not exist yet; the next run creates it. */ }\n",
      "src/app/api/mcp/route.ts":
        "await server.close().catch(() => {\n  // The client is already gone, so there is nobody left to tell.\n});\n",
      "src/lib/c.ts":
        "try { x(); } catch {\n  /*\n   * Ignore: the second attempt below reports the failure with its code.\n   */\n}\n",
      "src/lib/d.ts":
        "p.catch((_e: unknown) => {\n  // The preview is optional; the page renders without it.\n});\n",
      "src/lib/e.ts":
        "p.catch(async () => {\n  // The socket closed first, so the client already left.\n});\n",
      "src/lib/f.ts":
        "p.catch(() => /* The cache warms again on the next request. */ undefined);\n",
      // A fallback value the caller checks is handling, not swallowing.
      "src/lib/g.ts":
        'const body = await res.json().catch(() => null);\nif (!body) throw new Error("bad body");\n',
    });
    expect(findings).toEqual([]);
  });

  it("still fails a placeholder, a to-do, a short phrase or a tool directive instead of a reason", () => {
    const { findings } = block("9", {
      "src/lib/a.ts": "try { x(); } catch { /* noop */ }\n",
      "src/lib/b.ts":
        "try { x(); } catch {\n  // TODO: handle the storage error properly later\n}\n",
      "src/lib/c.ts": "try { x(); } catch {\n  // best effort cleanup\n}\n",
      "src/lib/d.ts":
        "try { x(); } catch {\n  // eslint-disable-next-line no-empty\n}\n",
      "src/lib/e.ts": "p.catch(() => { /* */ });\n",
      "src/lib/f.ts":
        "p.catch(() => undefined); // The page closes anyway, nobody waits.\n",
      // Filler that counts to four words but states no reason.
      "src/lib/g.ts": "try { x(); } catch {\n  // a b c d\n}\n",
      "src/lib/h.ts": "try { x(); } catch {\n  // it it it it\n}\n",
      "src/lib/i.ts": "try { x(); } catch {\n  // ignore it, it is fine\n}\n",
      "src/lib/j.ts":
        "try { x(); } catch {\n  // We intentionally swallow this error\n}\n",
      "src/lib/k.ts": "p.catch((_e: unknown) => {});\n",
      "src/lib/l.ts": "p.catch(async () => {});\n",
      "src/lib/m.ts": "p.catch(() => void 0);\n",
      "src/lib/n.ts":
        "try { x(); } catch {\n  // do nothing on failure here\n}\n",
    });
    expect(findings.map((f: string) => f.split(" (")[0].split(";")[0])).toEqual(
      [
        "src/lib/a.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/b.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/c.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/d.ts:1: empty catch block",
        "src/lib/e.ts:1: promise error swallowed by .catch",
        "src/lib/f.ts:1: promise error swallowed by .catch",
        "src/lib/g.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/h.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/i.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/j.ts:1: empty catch block with a comment that gives no reason",
        "src/lib/k.ts:1: promise error swallowed by .catch",
        "src/lib/l.ts:1: promise error swallowed by .catch",
        "src/lib/m.ts:1: promise error swallowed by .catch",
        "src/lib/n.ts:1: empty catch block with a comment that gives no reason",
      ],
    );
  });
});

describe("block 10: docs", () => {
  const handover = (notTested: string) =>
    `# Handover\nChecked on: 2026-11-30\n\n## Not tested\n${notTested}\n## Commands\nx\n`;
  const manifest = { handoverNotTested: sha256("- Template example only.") };

  it("10b skips outside a release and in the template", () => {
    expect(
      block(
        "10b",
        { "package.json": LAB_PKG, "docs/HANDOVER.md": handover("") },
        { manifest },
      ).reason,
    ).toMatch(/not a release check/);
    expect(
      block(
        "10b",
        { "package.json": TEMPLATE_PKG },
        { release: true, manifest, template: true },
      ).reason,
    ).toBe("template repo");
  });

  it("10b passes a Lab's own list on a release, fails an empty or copied one", () => {
    expect(
      block(
        "10b",
        {
          "package.json": LAB_PKG,
          "docs/HANDOVER.md": handover("- Export of 10 000 rows."),
        },
        { release: true, manifest },
      ).findings,
    ).toEqual([]);
    expect(
      block(
        "10b",
        { "package.json": LAB_PKG, "docs/HANDOVER.md": handover("Nothing.") },
        { release: true, manifest },
      ).findings,
    ).toEqual([expect.stringContaining('"## Not tested" lists nothing')]);
    expect(
      block(
        "10b",
        {
          "package.json": LAB_PKG,
          "docs/HANDOVER.md": handover("- Template example only."),
        },
        { release: true, manifest },
      ).findings,
    ).toEqual([expect.stringContaining("is still the template's text")]);
  });

  it("10c compares word runs with digests: a single word passes, the phrase fails", () => {
    // A neutral placeholder phrase; the real phrases are kept as digests only.
    const digests = [sha256("old box"), sha256("(the old box)")];
    const ctx = (files: Record<string, string>) => ctxOf(files);
    expect(
      staleHostFindings(ctx({ "README.md": "A box for ideas.\n" }), digests),
    ).toEqual([]);
    expect(
      staleHostFindings(
        ctx({
          "ops/deploy/x.sh": "# Runs on the Old Box.\n",
          "docs/A.md": "Deployed (the old box) by hand.\n",
        }),
        digests,
      ),
    ).toEqual([
      expect.stringMatching(
        /^docs\/A\.md:1: names a server that is not a Lab host/,
      ),
      expect.stringMatching(
        /^ops\/deploy\/x\.sh:1: names a server that is not a Lab host/,
      ),
    ]);
    expect(phraseCandidates("Runs on the Old-Box.")).toContain("old box");
  });

  it("10d passes a lasting reason, fails 'not built yet'", () => {
    const doc = (why: string) =>
      `# Exclusions\n<!-- GENERATED -->\n| Function | Door | Why |\n|---|---|---|\n| \`x\` | MCP tool | ${why} |\n`;
    expect(
      block("10d", {
        "docs/EXCLUSIONS.md": doc("A file download; programs use REST."),
      }).findings,
    ).toEqual([]);
    expect(
      block("10d", { "docs/EXCLUSIONS.md": doc("Not built yet (backlog).") })
        .findings,
    ).toEqual([
      expect.stringMatching(
        /^docs\/EXCLUSIONS\.md:5: "not built" or "backlog" is not a reason/,
      ),
    ]);
  });

  it("10 fails an undated doc", () => {
    expect(block("10", { "docs/X.md": "# X\n" }).findings).toEqual([
      expect.stringContaining(
        'docs/X.md is neither generated nor has a "Checked on',
      ),
    ]);
  });
});

describe("block 13: design additions", () => {
  const shared = {
    ".beyondles-shared.json": JSON.stringify({
      modules: [{ name: "app-shell", dest: "src/components/app-shell" }],
    }),
  };

  it("passes Beyondles classes, a styled confirm and a safe outside link", () => {
    const tsx =
      'export const A = () => (<a href="https://beyondles.ai/datenschutz" target="_blank" rel="noopener noreferrer" className="text-heading">x</a>);\nconst ok = await askConfirm(t("sure"));\n';
    expect(
      block("13", { ...shared, "src/components/a.tsx": tsx }).findings,
    ).toEqual([]);
  });

  it("fails a root loading.tsx, an inline colour, a native dialog and an unsafe outside link", () => {
    const { findings } = block("13", {
      ...shared,
      "src/app/loading.tsx": "export default function L() { return null; }\n",
      "src/components/a.tsx":
        'const s = { color: "rgb(1, 2, 3)" };\nif (!window.confirm("Sure?")) return;\nexport const L = () => <a href="https://example.org">x</a>;\n',
    });
    expect(findings.map((f: string) => f.split(/:? /)[0])).toEqual([
      "src/app/loading.tsx",
      "src/components/a.tsx:1",
      "src/components/a.tsx:2",
      "src/components/a.tsx:3",
    ]);
  });

  it("fails a default palette class in a share component (beyondles-shared 1.18.0)", () => {
    const withShare = {
      ".beyondles-shared.json": JSON.stringify({
        modules: [
          { name: "app-shell", dest: "src/components/app-shell" },
          { name: "share-ui", dest: "src/components/share" },
        ],
      }),
    };
    const ok = 'export const A = () => <p className="text-content-error bg-surface-warning">x</p>;\n';
    expect(
      block("13", { ...withShare, "src/components/share/A.tsx": ok }).findings,
    ).toEqual([]);
    const bad = 'export const A = () => <p className="text-red-600">x</p>;\n';
    expect(
      block("13", { ...withShare, "src/components/share/A.tsx": bad }).findings,
    ).toEqual([
      expect.stringContaining("src/components/share/A.tsx:1: Tailwind default palette class"),
    ]);
  });

  it("reads multi-line JSX tags with arrow functions inside", () => {
    const code =
      '<a\n  onClick={() => go()}\n  href="https://x.org"\n  target="_blank"\n  rel="noopener"\n>x</a>\n<a href="/notes">in</a>\n';
    expect(externalLinkHits(code)).toEqual([]);
    expect(externalLinkHits('<a\n  href="https://x.org"\n>x</a>')).toEqual([
      { n: 1, what: expect.any(String) },
    ]);
    expect(
      nativeDialogHits(
        "import { alert } from './jobs';\nconst a = props.confirm(x);\n",
      ),
    ).toEqual([]);
    expect(inlineColourHits("const a = 'var(--by-ink)';\n")).toEqual([]);
  });
});

describe("icon block", () => {
  const middleware =
    'const PUBLIC = ["/icon.png", "/apple-icon.png", "/icon-maskable.png", "/favicon.ico"];\n';
  const dockerfile =
    "FROM x AS runtime\nCOPY --from=builder --chown=node:node /app/public ./public\n";
  const templateIcon = readFileSync(
    path.join(repoRoot, "src", "app", "icon.png"),
  );

  it("passes a Lab with its own icons, public paths and the public folder in the image", () => {
    const { findings } = block("icon", {
      "package.json": LAB_PKG,
      "src/lib/lab.ts": LAB_TS,
      "src/app/icon.png": Buffer.from("own icon"),
      "src/middleware.ts": middleware,
      "docker/Dockerfile": dockerfile,
    });
    expect(findings).toEqual([]);
  });

  it("fails a private favicon and an image without public/", () => {
    const { findings } = block("icon", {
      "package.json": LAB_PKG,
      "src/lib/lab.ts": LAB_TS,
      "src/app/icon.png": templateIcon,
      "src/middleware.ts": middleware.replace(', "/favicon.ico"', ""),
      "docker/Dockerfile": "FROM x AS runtime\n",
    });
    expect(findings.map((f: string) => f.split(":")[0])).toEqual([
      "src/middleware.ts",
      "docker/Dockerfile",
    ]);
  });

  it("the template icon in a Lab is a template leftover (block 8, never a silent pass)", () => {
    const { findings } = block("8", {
      "package.json": LAB_PKG,
      "src/lib/lab.ts": LAB_TS,
      "src/app/icon.png": templateIcon,
    });
    expect(findings.map((f: string) => f.split(":")[0])).toEqual([
      "src/app/icon.png is still the generic template icon",
    ]);
  });
});

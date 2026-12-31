import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import { maskLineIndexes } from "../../scripts/support/design-rules.mjs";
import { nonBlockingFlock } from "../../scripts/support/deploy-rules.mjs";
import { runBlocks, SHARED_MODULE_DESTS } from "../../scripts/support/driver.mjs";
import { jobReportingFindings } from "../../scripts/support/job-reporting.mjs";
import { keyAreaFindings } from "../../scripts/support/key-areas.mjs";
import { constObject, memoryDoorFindings } from "../../scripts/support/memory-door.mjs";
import { notificationFindings } from "../../scripts/support/notifications.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * False positives of the frame check found when it ran over the Labs (card
 * 496, F1 to F7). Each rule gets the construct it wrongly failed as a
 * passing fixture, next to the real violation the rule exists for, which
 * still fails. No rule gets an exemption for a single Lab.
 */

afterEach(cleanLabs);

const APP_SHELL = { name: "app-shell", dest: "src/components/app-shell" };

/** One block over a small Lab; block 13 wants the frame's app-shell declared. */
function block(id: string, files: Record<string, string>) {
  const withShell = {
    ".beyondles-shared.json": JSON.stringify({ modules: [APP_SHELL] }),
    ...files,
  };
  const [result] = runBlocks(
    ctxOf(withShell),
    labBlocks(null).filter((b: { id: string }) => b.id === id),
  );
  return result;
}

const real = {
  read: (rel: string) => readFileSync(path.join(repoRoot, rel), "utf8"),
  exists: (rel: string) => existsSync(path.join(repoRoot, rel)),
};

/** The real repo with some files replaced or added. */
function repoWith(overrides: Record<string, string>) {
  return {
    read: (rel: string) => overrides[rel] ?? real.read(rel),
    exists: (rel: string) => rel in overrides || real.exists(rel),
  };
}

describe("F1: the shared modules of beyondles-shared 1.16", () => {
  const sharedFiles = (modules: { name: string; dest: string }[]) => ({
    ".beyondles-shared.json": JSON.stringify({
      version: "1.16.3",
      modules: [APP_SHELL, ...modules],
    }),
    "src/components/app-shell/.shared-version": "1.16.3\n",
    ...Object.fromEntries(
      modules.map((m) => [`${m.dest}/.shared-version`, "1.16.3\n"]),
    ),
  });

  it("knows advisor-chat, oauth-door and standards-client at their default destinations", () => {
    expect(SHARED_MODULE_DESTS).toMatchObject({
      "advisor-chat": "src/components/advisor-chat",
      "oauth-door": "src/lib/oauth-door",
      "standards-client": "src/lib/standards-client",
      // A development folder on purpose: application code never imports the kit.
      "access-kit": "tests/access-kit",
    });
    expect(
      block(
        "5e",
        sharedFiles([
          { name: "doors", dest: "src/lib/doors" },
          { name: "advisor-chat", dest: "src/components/advisor-chat" },
          { name: "oauth-door", dest: "src/lib/oauth-door" },
          { name: "standards-client", dest: "src/lib/standards-client" },
          { name: "access-kit", dest: "tests/access-kit" },
        ]),
      ).findings,
    ).toEqual([]);
  });

  it("leaves the generated copy out of the colour rules", () => {
    expect(
      block("13", {
        ...sharedFiles([
          { name: "advisor-chat", dest: "src/components/advisor-chat" },
        ]),
        "src/components/advisor-chat/advisor-chat.css":
          ".advisor-chat__bubble { color: #0b1f3a; }\n",
      }).findings,
    ).toEqual([]);
  });

  it("still fails a known module at another destination, and its copy keeps the code rules", () => {
    const files = {
      ...sharedFiles([{ name: "advisor-chat", dest: "src/components/chat" }]),
      "src/components/chat/advisor-chat.css":
        ".advisor-chat__bubble { color: #0b1f3a; }\n",
    };
    expect(block("5e", files).findings.join("\n")).toMatch(
      /"name":"advisor-chat","dest":"src\/components\/chat"/,
    );
    expect(block("13", files).findings).toEqual([
      expect.stringMatching(/^src\/components\/chat\/advisor-chat\.css:1: raw hex colour/),
    ]);
  });
});

describe("F2: only imports that can carry a colour to a page count", () => {
  const MAIL = "src/lib/email/layout.ts";
  const mail = 'export const HEAD = `<td style="background:#0b1f3a">`;\nexport type Shape = { a: string };\n';

  it("does not follow a type-only import or re-export", () => {
    expect(
      block("13", {
        "src/app/(app)/r/page.tsx": `import type { Shape } from "@/lib/email/layout";\nexport type { Shape as S } from "@/lib/email/layout";\nexport default function P() { return null; }\n`,
        [MAIL]: mail,
      }).findings,
    ).toEqual([]);
  });

  it("does not walk into or through server code (a server action, src/server, server-only)", () => {
    expect(
      block("13", {
        "src/app/(app)/a/page.tsx":
          'import { send } from "@/server/actions/mail";\nexport default function P() { return null; }\n',
        "src/server/actions/mail.ts": `"use server";\nimport { HEAD } from "@/lib/email/layout";\nexport async function send() { return HEAD; }\n`,
        "src/app/(app)/b/page.tsx":
          'import { alert } from "@/lib/alerts/run";\nexport default function P() { return null; }\n',
        "src/lib/alerts/run.ts": `import "server-only";\nimport { HEAD } from "../email/layout";\nexport const alert = () => HEAD;\n`,
        "src/app/(app)/c/page.tsx":
          'import { x } from "@/server/services/calendars";\nexport default function P() { return null; }\n',
        "src/server/services/calendars.ts":
          'import { HEAD } from "@/lib/email/layout";\nexport const x = HEAD;\n',
        [MAIL]: mail,
      }).findings,
    ).toEqual([]);
  });

  it("still fails a client component that pulls class names from a mail helper (D1)", () => {
    const { findings } = block("13", {
      "src/components/notice.tsx":
        'import { type Shape, ACCENT } from "@/lib/mail/classes";\nexport const N = () => <p className={ACCENT} />;\n',
      "src/lib/mail/classes.ts": 'export const ACCENT = "bg-violet-600";\n',
    });
    expect(findings).toEqual([
      expect.stringMatching(
        /^src\/lib\/mail\/classes\.ts:1: Tailwind default palette class.*used by the closed page src\/components\/notice\.tsx/,
      ),
    ]);
  });
});

describe("F3: a dark: object key is no dark mode class", () => {
  it("passes a colour object with a dark key", () => {
    expect(
      block("13", {
        "src/lib/email/layout.ts":
          'const BRAND = {\n  dark: "#0a0e1a",\n  light: { dark: { x: 1 } },\n};\n',
      }).findings,
    ).toEqual([]);
  });

  it("still fails a dark: utility class", () => {
    const { findings } = block("13", {
      "src/components/a.tsx":
        'export const A = () => <p className="text-foreground dark:bg-background" />;\nexport const B = () => <p className="dark:!text-foreground" />;\nexport const C = () => <p className={cn("p-2", "dark:[color:red]")} />;\n',
    });
    expect(findings.map((f: string) => f.split(": ")[0])).toEqual([
      "src/components/a.tsx:1",
      "src/components/a.tsx:2",
      "src/components/a.tsx:3",
    ]);
  });
});

describe("F4: a CSS mask that spans lines", () => {
  const SCROLL_FADE = [
    ".scroll-fade {",
    "  --scroll-fade-block: linear-gradient(",
    "    to bottom,",
    "    transparent 0,",
    "    #000 var(--scroll-fade-t, 0px),",
    "    #000 calc(100% - var(--scroll-fade-b, 0px)),",
    "    transparent 100%",
    "  );",
    "  -webkit-mask-image: var(--scroll-fade-mask, var(--scroll-fade-block));",
    "  mask-image: linear-gradient(",
    "    to right,",
    "    #000 80%,",
    "    transparent",
    "  );",
    "}",
    "",
  ].join("\n");

  it("passes black on the continuation lines of a mask and of a custom property a mask reads", () => {
    expect(block("13", { "src/app/scroll.css": SCROLL_FADE }).findings).toEqual([]);
    expect([...maskLineIndexes(SCROLL_FADE)].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
    ]);
  });

  it("still fails a colour on a continuation line, and a custom property a visible declaration also reads", () => {
    const { findings } = block("13", {
      "src/app/look.css": [
        ".card {",
        "  background: linear-gradient(",
        "    to bottom,",
        "    #000 0,",
        "    transparent 100%",
        "  );",
        "  --fg:",
        "    #000;",
        "  mask-image: var(--fg);",
        "  color: var(--fg);",
        "}",
        "",
      ].join("\n"),
    });
    expect(findings.map((f: string) => f.split(": ")[0])).toEqual([
      "src/app/look.css:4",
      "src/app/look.css:8",
    ]);
  });
});

describe("F5: manifest and job entries added by spread", () => {
  const MANIFEST = "src/server/functions.manifest.ts";
  const manifest = real.read(MANIFEST);
  const at = /export const FUNCTIONS = (\{[\s\S]*?\n\});/.exec(manifest)!;
  /** The real manifest with FUNCTIONS moved to another file and spread back in. */
  const split = (literal = at[1]) => ({
    [MANIFEST]: manifest.replace(
      at[0],
      'import { ALL_FUNCTIONS } from "@/server/manifest/all";\nexport const FUNCTIONS = {\n  ...ALL_FUNCTIONS,\n};',
    ),
    "src/server/manifest/all.ts": `import { KEYS_ARE_NOT_KNOWLEDGE, NOTES_ARE_RAW_MATERIAL } from "../functions.manifest";\n\nexport const ALL_FUNCTIONS = ${literal};\n`,
  });

  it("reads a split FUNCTIONS for the memory door (block 14) and the areas (block 32)", () => {
    expect(memoryDoorFindings(repoWith(split()))).toEqual([]);
    expect(keyAreaFindings(repoWith(split()))).toEqual([]);
  });

  it("still checks every spread entry: a missing memory door, an unknown area", () => {
    const broken = at[1]
      .replace(/(listNotes: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/, "$1")
      .replace(/area: "keys"/, 'area: "nowhere"');
    expect(memoryDoorFindings(repoWith(split(broken)))).toEqual([
      expect.stringMatching(/listNotes declares no memory door/),
    ]);
    expect(keyAreaFindings(repoWith(split(broken))).join("\n")).toMatch(
      /names the unknown area "nowhere"/,
    );
  });

  it("fails a spread it cannot read, never passes on zero entries", () => {
    const files = {
      [MANIFEST]: manifest.replace(at[0], "export const FUNCTIONS = { ...fromSomewhere() as never, ...GHOST };"),
    };
    expect(memoryDoorFindings(repoWith(files))).toEqual([
      expect.stringMatching(/cannot read the spread \.\.\.\(expression\)/),
      expect.stringMatching(/^src\/server\/functions\.manifest\.ts: cannot read the spread \.\.\.GHOST/),
    ]);
    expect(keyAreaFindings(repoWith(files)).join("\n")).toMatch(/cannot read the spread \.\.\.GHOST/);
  });

  const JOBS_FILES = {
    "src/server/jobs/heartbeat.ts": [
      "export const SCHEDULED_JOBS: readonly ScheduledJob[] = [",
      '  { name: "retention", windowHours: 26, intervalMinutes: 1440 },',
      '  { name: "ingest-feed", windowHours: 2, intervalMinutes: 60 },',
      '  { name: "send-issue", windowHours: 2, intervalMinutes: 60 },',
      "];",
      "",
    ].join("\n"),
    "src/server/jobs/jobs.ts": real
      .read("src/server/jobs/jobs.ts")
      .replace(
        /export const JOBS([^{]*)\{/,
        'import { INTAKE_JOBS } from "@/server/jobs/intake-jobs";\nimport { SEND_JOBS as OUT } from "./send-jobs";\nexport const JOBS$1{\n  ...INTAKE_JOBS,\n  ...OUT,',
      ),
    "src/server/jobs/intake-jobs.ts":
      'export const INTAKE_JOBS: Record<string, (now: Date) => Promise<JobOutcome>> = {\n  "ingest-feed": (now) => run(now),\n};\n',
    "src/server/jobs/send-jobs.ts":
      'const BASE = { "send-issue": (now: Date) => run(now) };\nexport const SEND_JOBS = { ...BASE };\n',
    "src/server/jobs/run-job.ts": real.read("src/server/jobs/run-job.ts"),
  };
  const jobs = (files: Record<string, string>) =>
    jobReportingFindings({
      read: (rel: string) => files[rel] ?? "",
      exists: (rel: string) => rel in files,
      files: [],
    });

  it("reads JOBS entries added by spread, also through a renamed import and a local constant (block 16)", () => {
    expect(jobs(JOBS_FILES)).toEqual([]);
  });

  it("still fails a scheduled job that no spread provides, and a spread it cannot read", () => {
    const heartbeat = JOBS_FILES["src/server/jobs/heartbeat.ts"].replace("];", '  { name: "ghost", windowHours: 2, intervalMinutes: 60 },\n];');
    expect(jobs({ ...JOBS_FILES, "src/server/jobs/heartbeat.ts": heartbeat })).toEqual([
      expect.stringContaining('scheduled job "ghost"'),
    ]);
    const rest = Object.fromEntries(
      Object.entries(JOBS_FILES).filter(([rel]) => rel !== "src/server/jobs/intake-jobs.ts"),
    );
    expect(jobs(rest)).toEqual([
      expect.stringMatching(/^src\/server\/jobs\/jobs\.ts: cannot read the spread \.\.\.INTAKE_JOBS/),
      expect.stringContaining('scheduled job "ingest-feed"'),
    ]);
  });
});

describe("F6: a person deletion with nothing about a person in The Brain", () => {
  const MANIFEST = "src/server/functions.manifest.ts";
  const DELETE = "src/server/services/platform-delete.ts";
  const MEMBER = "src/server/services/platform-delete-member.ts";
  const writes = real
    .read(MANIFEST)
    .replace(
      /(listNotes: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/,
      '$1memory: { writes: ["decision"], reads: true },',
    );
  const noForget = (rel: string) =>
    real.read(rel).replace(/\b(forgetMemory|forgetMemoryMany|forgetDeletedObjects)\s*\(/g, "noop(");
  const REASON =
    "The only entry written to The Brain is the organisation's own settings decision, which holds no person.";

  it("passes the person deletion when it says in writing why it forgets nothing", () => {
    const findings = memoryDoorFindings(
      repoWith({
        [MANIFEST]: writes,
        [MEMBER]: `${noForget(MEMBER)}\nexport const PERSON_DELETION_FORGETS_NOTHING =\n  "${REASON}";\n`,
      }),
    );
    expect(findings.join("\n")).not.toMatch(/platform-delete-member\.ts deletes without forgetting/);
  });

  it("still fails a short reason, a reason that is not exported, and the tenant deletion", () => {
    for (const member of [
      `${noForget(MEMBER)}\nexport const PERSON_DELETION_FORGETS_NOTHING = "nothing to forget";\n`,
      `${noForget(MEMBER)}\nconst PERSON_DELETION_FORGETS_NOTHING = "${REASON}";\n`,
      `${noForget(MEMBER)}\n// export const PERSON_DELETION_FORGETS_NOTHING = "${REASON}";\n`,
    ])
      expect(
        memoryDoorFindings(repoWith({ [MANIFEST]: writes, [MEMBER]: member })).join("\n"),
      ).toMatch(/platform-delete-member\.ts deletes without forgetting/);
    expect(
      memoryDoorFindings(
        repoWith({
          [MANIFEST]: writes,
          [DELETE]: `${noForget(DELETE)}\nexport const PERSON_DELETION_FORGETS_NOTHING = "${REASON}";\n`,
        }),
      ).join("\n"),
    ).toMatch(/platform-delete\.ts deletes without forgetting/);
  });
});

describe("F7: the public path of the notification door", () => {
  const GOOD: Record<string, string> = {
    "src/app/api/platform-notifications/[...path]/route.ts":
      "export const { GET } = createNotificationRoutes({ getToken });",
    "src/app/(app)/layout.tsx": "<AppShell locale={l} notifications={{}}>{children}</AppShell>",
    "src/instrumentation.ts": "void registerNotificationTypes(NOTIFICATION_TYPES);",
    "src/lib/notification-types.ts": 'groups: [{ key: "bookings" }]',
  };
  const run = (middleware: string) =>
    notificationFindings({
      exists: () => true,
      read: (rel: string) => (rel === "src/middleware.ts" ? middleware : (GOOD[rel] ?? "")),
      files: [],
      schema: "model Note {\n  id String @id\n}\n",
      deps: {},
      modules: [{ name: "notifications", dest: "src/lib/notifications" }],
      isTemplateRepo: false,
    });

  it("accepts the entry with or without the trailing slash", () => {
    expect(run('const PUBLIC_PATHS = ["/api/platform-notifications/"];')).toEqual([]);
    expect(run("const PUBLIC_PATHS = [\n  '/api/platform-notifications',\n];")).toEqual([]);
  });

  it("still fails a middleware without the path, or with a longer one", () => {
    for (const m of [
      'const PUBLIC_PATHS = ["/api/health"];',
      'const PUBLIC_PATHS = ["/api/platform-notifications/unread-count"];',
      '// "/api/platform-notifications/"\nconst PUBLIC_PATHS = [];',
    ])
      expect(run(m)).toEqual([expect.stringContaining("is not a public path")]);
  });
});

/**
 * Review round on the F1 to F7 fixes: holes the narrowed rules opened, and
 * further false positives on real Labs. Neutral fixtures only.
 */
describe("review: dark variants that start with a digit, * or @", () => {
  it("fails dark:*:, dark:2xl: and dark:@lg: classes", () => {
    const { findings } = block("13", {
      "src/components/d.tsx":
        'export const A = () => <p className="dark:*:bg-canvas" />;\nexport const B = () => <p className="dark:2xl:bg-canvas" />;\nexport const C = () => <p className="dark:@lg:bg-canvas" />;\n',
    });
    expect(findings.map((f: string) => f.split(": ")[0])).toEqual([
      "src/components/d.tsx:1",
      "src/components/d.tsx:2",
      "src/components/d.tsx:3",
    ]);
  });

  it("passes the variant switched off, still fails a real dark variant", () => {
    expect(
      block("13", { "src/app/off.css": "@custom-variant dark (&:not(*));\n" }).findings,
    ).toEqual([]);
    expect(
      block("13", { "src/app/on.css": "@custom-variant dark (&:where(.dark, .dark *));\n" }).findings,
    ).toEqual([expect.stringMatching(/^src\/app\/on\.css:1: dark variant/)]);
  });
});

describe("review: a mask variable that a visible custom property carries on", () => {
  it("fails the raw hex when another custom property paints it", () => {
    const css = ".fade {\n  --c: #123456;\n  mask-image: linear-gradient(var(--c), transparent);\n  --bg: var(--c);\n  background: var(--bg);\n}\n";
    expect(maskLineIndexes(css).has(1)).toBe(false);
    expect(block("13", { "src/app/fade.css": css }).findings).toEqual([
      expect.stringMatching(/^src\/app\/fade\.css:2: /),
    ]);
  });
});

describe("review: a stylesheet behind server code still reaches the page", () => {
  it("follows the stylesheet import out of a server-only module", () => {
    const { findings } = block("13", {
      "src/components/use.tsx":
        'import { send } from "@/lib/mail/sender";\nexport const U = () => <p>{String(send)}</p>;\n',
      "src/lib/mail/sender.ts": 'import "server-only";\nimport "./theme.css";\nimport { HEAD } from "./layout";\nexport const send = () => HEAD;\n',
      "src/lib/mail/theme.css": "body { background: #123456; }\n",
      "src/lib/mail/layout.ts": 'export const HEAD = `<td style="background:#0b1f3a">`;\n',
    });
    expect(findings).toEqual([
      expect.stringMatching(/^src\/lib\/mail\/theme\.css:1: raw hex.*src\/components\/use\.tsx/),
    ]);
  });
});

describe("review: a commented-out constant does not hide the real spread", () => {
  it("reads the real constant after a comment that names it", () => {
    const src = '// Earlier draft: const EXTRA = {};\n/* const EXTRA = { x: {} } */\nexport const EXTRA = {\n  ghostFn: { area: "none" },\n};\n';
    expect(constObject(src, "EXTRA")).toContain("ghostFn");
    expect(constObject('const s = "const EXTRA = {}";\n', "EXTRA")).toBeNull();
  });
});

describe("review: an en dash range in messages", () => {
  const messages = (value: string) => ({
    "messages/en.json": JSON.stringify({ a: { range: value } }),
    "messages/de.json": JSON.stringify({ a: { range: value } }),
  });
  it("passes a range between a known placeholder pair or digits, still fails a dash as punctuation", () => {
    expect(block("15", messages("Event {start} – {end}, 9–17")).findings).toEqual([]);
    expect(block("15", messages("Event {day} – {end}")).findings).toHaveLength(2);
    expect(block("15", messages("Saved – all good")).findings).toHaveLength(2);
  });
});

describe("flock -n never passes", () => {
  it("fails a skip whether it is logged or silent", () => {
    expect(nonBlockingFlock('flock -n 9 || { echo "already running"; exit 1; }')).toBe(true);
    expect(nonBlockingFlock('flock -n 9 || { log "skipped"; exit 0; }')).toBe(true);
    expect(nonBlockingFlock("flock -n 9 || exit 0")).toBe(true);
    expect(nonBlockingFlock("if ! flock -n 9; then exit 0; fi")).toBe(true);
  });
});

describe("block 13: a customer's own brand colour in a colour input is data", () => {
  const page = (body: string) => ({ "src/app/(app)/brand/page.tsx": body });
  const hexFindings = (body: string) =>
    block("13", page(body)).findings.filter((f: string) => /raw hex/.test(f));

  it("allows a hex passed to value, defaultValue or placeholder of <input type=\"color\">", () => {
    const body = [
      "export default function P({ c }: { c?: string }) {",
      "  return (",
      "    <form>",
      '      <input type="color" name="a" defaultValue="#0a2540" />',
      '      <input name="b" type="color" value={c ?? "#112233"} onChange={() => undefined} />',
      '      <input type={"color"} placeholder="#abc" />',
      "    </form>",
      "  );",
      "}",
    ].join("\n");
    expect(hexFindings(body)).toEqual([]);
  });

  it("allows a default brand colour constant used only in input values", () => {
    const body = [
      'const DEFAULT_BRAND_COLOUR = "#0a2540";',
      "export default function P() {",
      '  return <input type="text" name="brand" defaultValue={DEFAULT_BRAND_COLOUR} placeholder={DEFAULT_BRAND_COLOUR} />;',
      "}",
    ].join("\n");
    expect(hexFindings(body)).toEqual([]);
  });

  it("still fails a hex in className, style, another prop or element, and a brand constant used elsewhere", () => {
    const body = [
      'const DEFAULT_BRAND_COLOUR = "#0a2540";',
      'const DEFAULT_BRAND_COLOR = "#0b2540";',
      "export default function P() {",
      "  return (",
      "    <form>",
      '      <input type="color" className="bg-[#123456]" defaultValue="#0a2540" />',
      '      <input type="color" style={{ color: "#654321" }} />',
      '      <input type="color" data-x="#111111" />',
      '      <input type="text" defaultValue="#222222" />',
      '      <div title="#333333" />',
      '      <input type="text" defaultValue={DEFAULT_BRAND_COLOUR} />',
      "      <p style={{ color: DEFAULT_BRAND_COLOUR }} />",
      "      <input type=\"text\" value={DEFAULT_BRAND_COLOR} onChange={() => undefined} />",
      "      <span>{DEFAULT_BRAND_COLOR}</span>",
      "    </form>",
      "  );",
      "}",
    ].join("\n");
    const lines = hexFindings(body).map((f: string) => Number(/:(\d+):/.exec(f)?.[1]));
    expect(lines).toEqual([1, 2, 6, 7, 8, 9, 10]);
  });
});

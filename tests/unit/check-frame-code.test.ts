import { afterEach, describe, expect, it } from "vitest";

import { accessCodeFindings } from "../../scripts/support/access-code.mjs";
import {
  requestAddressFindings,
  suiteAddressFindings,
} from "../../scripts/support/addresses.mjs";
import { usageInLabFindings } from "../../scripts/support/customer-surfaces.mjs";
import {
  doorCallFindings,
  exportedMethods,
  modelIdFindings,
  tokenFloorFindings,
} from "../../scripts/support/door-use.mjs";
import {
  ownLoginFindings,
  providerFindings,
} from "../../scripts/support/providers.mjs";
import { staffMailFindings } from "../../scripts/support/staff-mail.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";

import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * The code rules of the frame check: blocks 4, 6, 15 (usage), 25 to 31. Each
 * rule has a passing and a failing fixture; findings name file and line.
 */

afterEach(cleanLabs);

describe("block 4: no provider, mail or connection SDK, key or host", () => {
  const base = {
    "package.json": JSON.stringify({
      name: "x",
      scripts: { start: "node scripts/start.mjs" },
      dependencies: { next: "15" },
    }),
  };

  it("passes clean files and prose that only names a variable", () => {
    expect(
      providerFindings(
        ctxOf({
          ...base,
          "mcp/package.json": JSON.stringify({
            dependencies: { "@modelcontextprotocol/sdk": "1" },
          }),
          ".env.example":
            "# No provider key (OPENAI_API_KEY, RESEND_API_KEY) in a Lab, ever.\nPLATFORM_API_URL=\n",
          "docs/BUILDING.md": "Never set OPENAI_API_KEY in a Lab.\n",
          "src/lib/x.ts": 'export const a = "https://api.beyondles.ai";\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails an SDK in mcp/package.json and a connection SDK anywhere", () => {
    const out = providerFindings(
      ctxOf({
        ...base,
        "mcp/package.json": JSON.stringify({ dependencies: { openai: "4" } }),
        "tools/package.json": JSON.stringify({
          devDependencies: { googleapis: "1" },
        }),
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^mcp\/package\.json: provider or mail SDK "openai"/,
      ),
      expect.stringMatching(
        /^tools\/package\.json: connection SDK "googleapis"; connections .* live in the Beyondles Suite only/,
      ),
    ]);
  });

  it("fails a commented-out assignment, a provider host and compose list syntax", () => {
    const out = providerFindings(
      ctxOf({
        ...base,
        ".env.example": "PLATFORM_API_URL=\n# OPENAI_API_KEY=sk-test\n",
        "src/server/x.ts": 'await fetch("https://api.openai.com/v1/chat");\n',
        "docker/docker-compose.yml":
          "services:\n  app:\n    environment:\n      - JWT_SECRET=x\n",
      }),
    );
    expect(out).toEqual([
      ".env.example:2: commented-out assignment of OPENAI_API_KEY; delete the line, a Lab never holds that setting",
      expect.stringMatching(
        /^src\/server\/x\.ts:1: calls a provider host directly/,
      ),
      expect.stringMatching(
        /^docker\/docker-compose\.yml:4: passes JWT_SECRET to the container/,
      ),
    ]);
  });

  it("fails a value for a forbidden variable in the docs", () => {
    expect(
      providerFindings(
        ctxOf({ ...base, "README.md": "```\nRESEND_API_KEY=re_123\n```\n" }),
      ),
    ).toEqual([
      "README.md:2: shows a value for RESEND_API_KEY; docs name provider settings only to forbid them",
    ]);
  });
});

describe("block 28: no own login", () => {
  it("passes the no-access page, dev login and OAuth client registration", () => {
    expect(
      ownLoginFindings(
        ctxOf({
          "src/app/kein-zugriff/page.tsx": "x",
          "scripts/dev-login.mjs": "process.env.ALLOW_LOCAL_JWT;\n",
          "src/app/oauth/register/route.ts":
            "export async function POST() {}\n",
        }),
      ),
    ).toEqual([]);
  });

  it("fails a login route, a password library, CredentialsProvider and a local login switch", () => {
    const out = ownLoginFindings(
      ctxOf({
        "src/app/(public)/login/page.tsx": "export default function P() {}\n",
        "package.json": JSON.stringify({ dependencies: { bcryptjs: "2" } }),
        "src/lib/auth-extra.ts": "CredentialsProvider({});\n",
        ".env.example": "ALLOW_LOCAL_PASSWORD_LOGIN=true\n",
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^src\/app\/\(public\)\/login: an own sign-in or registration route/,
      ),
      expect.stringMatching(
        /^package\.json: "bcryptjs" is an own sign-in or password library/,
      ),
      expect.stringMatching(/^src\/lib\/auth-extra\.ts:1: CredentialsProvider/),
      expect.stringMatching(/^\.env\.example:1: a switch for a local login/),
    ]);
  });
});

describe("block 6: no hard-coded Suite address", () => {
  it("passes the named back-to-Suite constant and an address from the setting", () => {
    expect(
      suiteAddressFindings(
        ctxOf({
          "src/lib/suite-url.ts":
            'export const DEFAULT_SUITE_URL = "https://beyondles.ai";\n',
          "src/lib/auth.ts":
            "const base = process.env.NEXT_PUBLIC_PLATFORM_URL;\n// never https://beyondles.ai/api/auth/me\n",
        }),
      ),
    ).toEqual([]);
  });

  it("fails the literal, a concatenation and a production fallback, also in .mjs", () => {
    const out = suiteAddressFindings(
      ctxOf({
        "src/lib/a.ts": 'fetch("https://beyondles.ai/api/auth/me");\n',
        "scripts/b.mjs": 'const u = "https://beyondles.ai" + "/api/auth/me";\n',
        "src/lib/rbac.ts":
          'return `${platformUrl() ?? "https://beyondles.ai"}/login`;\n',
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(/^src\/lib\/a\.ts:1: hard-codes the Suite address/),
      expect.stringMatching(
        /^src\/lib\/rbac\.ts:1: falls back to the production Suite/,
      ),
      expect.stringMatching(/^scripts\/b\.mjs:1: hard-codes the Suite address/),
    ]);
  });
});

describe("block 29: the one self-address helper (src/lib/self-address.ts)", () => {
  it("a loopback literal anywhere else still fails, the MCP server and the middleware included", () => {
    const out = requestAddressFindings(
      ctxOf({
        "src/lib/mcp/server.ts": "return `http://127.0.0.1:${port}`;\n",
        "src/middleware.ts": 'const base = process.env.EMBED_LOOKUP_BASE ?? "http://127.0.0.1:3000";\n',
        "src/lib/self-address-extra.ts": 'return "http://localhost:3390";\n',
      }),
    );
    expect(out.map((f: string) => f.split(":")[0]).sort()).toEqual([
      "src/lib/mcp/server.ts",
      "src/lib/self-address-extra.ts",
      "src/middleware.ts",
    ]);
  });
  it("the helper itself may not read the request", () => {
    const out = requestAddressFindings(
      ctxOf({ "src/lib/self-address.ts": "export const x = (r: NextRequest) => r.nextUrl.origin;\n" }),
    );
    expect(out).toHaveLength(1);
  });
});

describe("block 29: no request-derived or local addresses", () => {
  it("passes the frame's self-address helper, a configured origin and an outside address", () => {
    expect(
      requestAddressFindings(
        ctxOf({
          "src/lib/self-address.ts": 'return "http://127.0.0.1:3390";\n',
          "src/lib/a.ts":
            "const o = new URL(process.env.NEXT_PUBLIC_APP_URL!).origin;\nconst s = new URL(record.sourceUrl).origin;\n",
          "src/app/api/v1/search/route.ts":
            'const host = url.searchParams.get("host");\nconst h2 = form.get("host");\n',
          "src/lib/stream-request.test.ts":
            'const r = new Request("http://localhost:3000/x");\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails nextUrl.origin, new URL(request.url).origin, the Host header and a localhost literal", () => {
    const out = requestAddressFindings(
      ctxOf({
        "src/middleware.ts":
          "const base = request.nextUrl.origin;\nconst b = new URL(request.url).origin;\n",
        "src/lib/frame.ts": 'const host = h.get("x-forwarded-host");\n',
        "src/server/jobs/send.ts":
          'const app = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";\n',
      }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      "src/lib/frame.ts:1: reads the Host or X-Forwarded-* header",
      "src/middleware.ts:1: builds an address from the request (nextUrl.origin)",
      "src/middleware.ts:2: builds an address from the request (new URL(request.url).origin)",
      "src/server/jobs/send.ts:1: a localhost address in code",
    ]);
  });

  it("lets only src/lib/request-host.ts read the plain Host header (#496 item 11)", () => {
    expect(
      requestAddressFindings(ctxOf({ "src/lib/request-host.ts": 'const raw = request.headers.get("host");\n' })),
    ).toEqual([]);
    const out = requestAddressFindings(
      ctxOf({
        "src/lib/request-host.ts": 'const f = request.headers.get("x-forwarded-host");\n',
        "src/lib/customer-domains.ts": 'const h = request.headers.get("host");\n',
        "src/middleware.ts": 'const h = request.headers.get("host");\n',
      }),
    );
    expect(out.map((f: string) => f.split(":")[0]).sort()).toEqual([
      "src/lib/customer-domains.ts",
      "src/lib/request-host.ts",
      "src/middleware.ts",
    ]);
  });
});

describe("block 25: token floor", () => {
  it("passes 1024 and more", () => {
    expect(
      tokenFloorFindings(
        ctxOf({
          "src/server/a.ts":
            "complete({ maxTokens: 1024 });\ncomplete({ max_tokens: 4_000 });\n",
        }),
      ),
    ).toEqual([]);
  });

  it("fails a cap below 1024", () => {
    expect(
      tokenFloorFindings(
        ctxOf({ "src/server/jobs/simulation.ts": "\n  maxTokens: 200,\n" }),
      ),
    ).toEqual([
      expect.stringMatching(
        /^src\/server\/jobs\/simulation\.ts:2: maxTokens: 200 is below 1024/,
      ),
    ]);
  });
});

describe("blocks 25 and 27: the Lab's contract probe (src/lib/contract-check.ts)", () => {
  const guarded =
    'import { CONTRACT_PROBE_EDGES, contractProbeAllowed } from "@/lib/platform/door";\nif (!contractProbeAllowed()) throw new Error("off");\n';

  it("passes a guarded probe of a listed edge with at most 8 tokens", () => {
    const ctx = ctxOf({
      "src/lib/contract-check.ts":
        guarded +
        "await fetch(`${base}/api/llm/complete`, { body: JSON.stringify({ maxTokens: 8 }) });\n",
    });
    expect(tokenFloorFindings(ctx)).toEqual([]);
    expect(doorCallFindings(ctx)).toEqual([]);
  });

  it("the probe may also give a reasoning model the full 1024; every other file keeps the floor", () => {
    expect(
      tokenFloorFindings(ctxOf({ "src/lib/contract-check.ts": guarded + "complete({ maxTokens: 1024 });\n" })),
    ).toEqual([]);
    const elsewhere = tokenFloorFindings(
      ctxOf({
        "src/lib/contract-check-helper.ts": "complete({ maxTokens: 8 });\n",
        "src/server/jobs/contract-check.ts": "complete({ maxTokens: 8 });\n",
        "src/lib/contract-check.ts": guarded + "complete({ maxTokens: 0 });\ncomplete({ maxTokens: 16 });\n",
      }),
    );
    expect(elsewhere.map((f: string) => f.split(": ")[0]).sort()).toEqual([
      "src/lib/contract-check-helper.ts:1",
      "src/lib/contract-check.ts:3",
      "src/lib/contract-check.ts:4",
      "src/server/jobs/contract-check.ts:1",
    ]);
  });

  it("still fails 9 tokens, an unlisted edge and a probe without the production guard", () => {
    const ctx = ctxOf({
      "src/lib/contract-check.ts":
        'import { CONTRACT_PROBE_EDGES } from "@/lib/platform/door";\n' +
        "await fetch(`${base}/api/mail/send`, { body: JSON.stringify({ maxTokens: 9 }) });\n",
    });
    expect(tokenFloorFindings(ctx)).toEqual([
      expect.stringMatching(
        /^src\/lib\/contract-check\.ts:2: maxTokens: 9 is below 1024/,
      ),
    ]);
    expect(doorCallFindings(ctx)).toEqual([
      expect.stringMatching(
        /^src\/lib\/contract-check\.ts: the contract probe never calls contractProbeAllowed/,
      ),
      expect.stringMatching(
        /^src\/lib\/contract-check\.ts:2: probes a door path that is not in CONTRACT_PROBE_EDGES/,
      ),
    ]);
  });

  it("passes the free routing question and still fails a near name", () => {
    const ok = ctxOf({
      "src/lib/contract-check.ts": guarded + "await fetch(`${base}/api/llm/route?organisationId=${org}`);\n",
    });
    expect(doorCallFindings(ok)).toEqual([]);
    const bad = ctxOf({
      "src/lib/contract-check.ts": guarded + "await fetch(`${base}/api/llm/routes?organisationId=${org}`);\n",
    });
    expect(doorCallFindings(bad)).toHaveLength(1);
  });

  it("keeps the allowance to that one file", () => {
    const ctx = ctxOf({
      "src/server/contract-check.ts":
        guarded +
        "await fetch(`${b}/api/llm/complete`, { body: JSON.stringify({ maxTokens: 8 }) });\n",
    });
    expect(tokenFloorFindings(ctx)).toHaveLength(1);
    expect(doorCallFindings(ctx)).toHaveLength(1);
  });
});

describe("block 26: no model ids", () => {
  it("passes useCase and level, an HTML id and the speech stack", () => {
    expect(
      modelIdFindings(
        ctxOf({
          "src/a.ts": 'complete({ useCase: "writing", level: "standard" });\n',
          "src/b.tsx": '<Card id="claude-access" />\n',
          "src/c.ts": 'const model = "whisper-large-v3";\n',
          "src/server/advisor/engine.test.ts":
            'mockDoor({ ok: true, model: "claude-haiku-4-5" });\n',
          ".env.example":
            "# A model like gpt-4o is chosen by the platform\nPLATFORM_API_URL=\n",
        }),
      ),
    ).toEqual([]);
  });

  it("fails a model id in code and as a setting", () => {
    const out = modelIdFindings(
      ctxOf({
        "src/a.ts": 'model: "claude-sonnet-4-6",\n',
        ".env.example": "INSIGHT_MODEL=gpt-4o-mini\n",
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(/^src\/a\.ts:1: a model id in code/),
      expect.stringMatching(/^\.env\.example:1: a model id as a setting/),
    ]);
  });
});

describe("block 27: door calls only from the door client", () => {
  it("passes the door client, the frame's probes, a POST route and a page that reads state", () => {
    expect(
      doorCallFindings(
        ctxOf({
          "src/lib/platform/llm.ts": "fetch(`${base}/api/llm/complete`);\n",
          "src/server/jobs/contract-edges.ts":
            "url: `${u}/api/llm/complete`,\n",
          "src/app/api/v1/drafts/route.ts":
            'import { complete } from "@/lib/platform/llm";\nexport async function GET() {}\nexport async function POST() {}\n',
          "src/app/(app)/page.tsx":
            'import { readDoorConfig } from "@/lib/platform/door";\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails a direct path, a page importing llm and a GET-only route importing media", () => {
    const out = doorCallFindings(
      ctxOf({
        "src/server/services/x.ts":
          "await fetch(`${door}/api/mail/send`, {});\n",
        "src/app/(app)/drafts/page.tsx":
          'import { complete } from "@/lib/platform/llm";\n',
        "src/app/api/v1/images/route.ts":
          'import { generateImage } from "@/lib/platform/media";\nexport const GET = async () => null;\n',
        "src/app/(app)/campaigns/page.tsx":
          'import { llmAvailable } from "../../../lib/platform/llm";\nimport { complete } from "../../../lib/platform/llm";\n',
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^src\/server\/services\/x\.ts:1: calls the platform door path directly/,
      ),
      expect.stringMatching(
        /^src\/app\/\(app\)\/campaigns\/page\.tsx: a page or layout imports a paid door module/,
      ),
      expect.stringMatching(
        /^src\/app\/\(app\)\/drafts\/page\.tsx: a page or layout imports a paid door module/,
      ),
      expect.stringMatching(
        /^src\/app\/api\/v1\/images\/route\.ts: a GET-only route imports a paid door module/,
      ),
    ]);
  });

  it("passes a page that imports only a helper or a type, a developer fake door and a unit test (real Lab constructs)", () => {
    expect(
      doorCallFindings(
        ctxOf({
          "src/app/(app)/campaigns/[campaignId]/page.tsx":
            'import { llmAvailable, LLM_MAX_FILE_BYTES } from "@/lib/platform/llm";\nimport type { LlmResult } from "@/lib/platform/llm";\n',
          "src/app/(app)/x/page.tsx":
            'import { aiRefusalCode, type LlmMessage } from "@/lib/platform/llm";\n',
          "scripts/dev-fake-platform.mjs":
            'app.post("/api/llm/complete", reply);\n',
          "src/server/advisor/engine.test.ts":
            'mock("/api/llm/complete", { model: "x" });\n',
        }),
      ),
    ).toEqual([]);
  });

  it("reads exported handlers in all three forms", () => {
    expect(
      [
        ...exportedMethods(
          "export async function GET() {}\nexport const HEAD = 1;\nexport { handler as POST };",
        ),
      ].sort(),
    ).toEqual(["GET", "HEAD", "POST"]);
  });
});

describe("block 30: no staff mail, no own push", () => {
  it("passes the frame's emergency path", () => {
    expect(
      staffMailFindings(
        ctxOf({
          "src/lib/platform/ops.ts":
            'const to = process.env.OPS_ALERT_EMAIL ?? "alerts@beyondles.ai";\n',
          "src/lib/suite-url.ts":
            'export const SUPPORT_MAILTO = "mailto:support@beyondles.ai";\n',
          "src/server/mail.ts": 'const from = "noreply@example.com";\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails a staff address, the emergency setting, web-push and ntfy", () => {
    const out = staffMailFindings(
      ctxOf({
        "package.json": JSON.stringify({ dependencies: { "web-push": "3" } }),
        "src/server/services/x.ts":
          'sendMail({ to: "alerts@beyondles.ai" });\nconst a = process.env.OPS_ALERT_EMAIL;\nfetch("https://ntfy.sh/topic");\n',
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(/^package\.json: depends on web-push/),
      expect.stringMatching(
        /^src\/server\/services\/x\.ts:1: names a Beyondles address/,
      ),
      expect.stringMatching(
        /^src\/server\/services\/x\.ts:2: reads the emergency address setting/,
      ),
      expect.stringMatching(
        /^src\/server\/services\/x\.ts:3: pushes through ntfy/,
      ),
    ]);
  });
});

/**
 * Block 31 (Dev #453). The fixtures are small files of their own, not this
 * repo's: a Lab writes its registry on its own things, so the cases would
 * otherwise test the Lab instead of the rule.
 */
const accessFixture = (name: string) =>
  readFileSync(path.join(repoRoot, "tests", "fixtures", "check-frame", "access", `${name}.ts.txt`), "utf8");

describe("block 31: no local access code", () => {
  const moved = {
    "src/lib/access/registry.ts": accessFixture("registry"),
    "src/lib/access/lab-principals.ts": accessFixture("lab-principals"),
  };
  const findings = (files: Record<string, string>): string[] => accessCodeFindings(ctxOf({ ...moved, ...files }));

  it("passes a service on the lists, with the filter inside AND and a variable that holds the rule's answer", () => {
    expect(findings({ "src/server/services/reports.ts": accessFixture("service") })).toEqual([]);
  });

  it("passes a status or capability flag that is not an access decision (real Lab constructs)", () => {
    expect(
      findings({
        "src/app/(app)/posts/[id]/page.tsx": 'const canEdit = pub.status === "SCHEDULED";\nconst canManage = true;\n',
        "src/app/(app)/settings/page.tsx": 'const canEdit = canAdmin("settings:write");\n',
        "src/app/(app)/publications/page.tsx":
          'const canEdit = publication.capability !== "viewer";\nconst canSee =\n  postStatus === "DRAFT" || postStatus === "FAILED";\n',
        "src/lib/permissions.ts": "export function can(axes: Axes, permission: string): boolean {\n  return axes.has(permission);\n}\n",
      }),
    ).toEqual([]);
  });

  it("fails a page that opens the access dialog from a button of its own without the hook of the notices' link", () => {
    const ownButton = 'export const Own = () => <AccessDialog open={open} onOpenChange={set} />;\n';
    expect(findings({ "src/components/notes/OwnButton.tsx": ownButton })).toEqual([
      expect.stringMatching(/^src\/components\/notes\/OwnButton\.tsx: renders <AccessDialog> without useAccessLink\(\)/),
    ]);
    // A comment that names the hook is no call of it.
    expect(findings({ "src/components/notes/OwnButton.tsx": `// useAccessLink(props)\n${ownButton}` })).toHaveLength(1);
  });

  it("passes the dialog with the hook, the shared button, and the shared folder itself", () => {
    expect(
      findings({
        "src/components/notes/OwnButton.tsx":
          'const link = useAccessLink(props);\nexport const Own = () => <AccessDialog open={link.part !== null} />;\n',
        "src/app/(app)/notes/[noteId]/page.tsx": "export default () => <ThingAccessButton />;\n",
        "src/components/share/access/AccessButton.tsx": "export const B = () => <AccessDialog open />;\n",
      }),
    ).toEqual([]);
  });

  it("demands the registry and the Lab's own groups", () => {
    expect(accessCodeFindings(ctxOf({ "src/lib/x.ts": "export {};\n" }))).toEqual([
      expect.stringMatching(/^missing: src\/lib\/access\/registry\.ts/),
      expect.stringMatching(/^missing: src\/lib\/access\/lab-principals\.ts/),
    ]);
  });

  it.each([
    ["an object made by hand", "export const accessRegistry = { types: {} };\n"],
    ["a function of the same name from elsewhere", 'import { defineAccessRegistry } from "@/lib/own";\nexport const accessRegistry = defineAccessRegistry({});\n'],
    ["the shared function only in a comment", `// ${accessFixture("registry").replace(/\n/g, "\n// ")}\n`],
  ])("fails a registry that is %s", (_what, text) => {
    expect(findings({ "src/lib/access/registry.ts": text })).toEqual([
      expect.stringMatching(/^src\/lib\/access\/registry\.ts: does not build the registry with defineAccessRegistry/),
    ]);
  });

  it("fails groups that do not carry the type of the shared package", () => {
    expect(findings({ "src/lib/access/lab-principals.ts": 'export const labPrincipals = () => ["public"];\n' })).toEqual([
      expect.stringMatching(/^src\/lib\/access\/lab-principals\.ts: does not export/),
    ]);
  });

  it("names every file that still uses the old rule, once, and leaves the two old files alone", () => {
    const out = findings({
      "src/lib/access-extra.ts": "export const SEE_ONLY_RULES = {};\n",
      "src/lib/access-rules.ts":
        'import { canSee as shared } from "@/lib/platform-client/core/rules";\nimport { SEE_ONLY_RULES } from "@/lib/access-extra";\nexport function canSee() { return shared(SEE_ONLY_RULES); }\n',
      "src/server/services/a.ts":
        'import { db } from "@/lib/db";\nimport { canEdit } from "@/lib/access-rules";\nimport { SEE_ONLY_RULES } from "@/lib/access-extra";\n',
      "src/server/services/b.ts": 'const { canSee } = await import("../../lib/platform-client/core/rules");\n',
      "src/server/services/c.ts": 'export { visibleWhere } from "@/lib/access-rules";\n',
      "src/lib/d.ts": '/* x */ import { chooseContainer } from "./access-rules";\n',
      "src/components/e.tsx": 'import {\n  VisibilityBadge,\n  type Visibility,\n} from "@/components/share";\n',
      "src/components/f.tsx": 'import { PeoplePicker } from "@/components/share";\nimport { AccessBadge } from "@/components/share/access";\n',
      "src/lib/g.ts": '// once: import { canEdit } from "@/lib/access-rules";\n',
    });
    expect(out.map((finding) => finding.split(";")[0])).toEqual([
      "src/components/e.tsx:1: still uses the old container rule (VisibilityBadge of @/components/share)",
      "src/lib/d.ts:1: still uses the old container rule (./access-rules)",
      "src/server/services/a.ts:2: still uses the old container rule (@/lib/access-rules, @/lib/access-extra)",
      "src/server/services/b.ts:1: still uses the old container rule (../../lib/platform-client/core/rules)",
      "src/server/services/c.ts:1: still uses the old container rule (@/lib/access-rules)",
    ]);
  });

  it.each([
    ["directly", "const rows = await db.report.findMany({ where: { ...whereAccess(caller, reg), OR: search } });\n", 1],
    ["over two lines", "const where = {\n  ...whereAccess(\n    caller, reg),\n};\n", 2],
    ["in brackets", "const where = { ...(whereAccess(caller, reg)), OR: search };\n", 1],
    ["through a variable", "const mine = whereAccess(caller, reg);\nconst where = { ...mine, OR: search };\n", 2],
  ])("fails a spread of whereAccess %s", (_how, text, line) => {
    expect(findings({ "src/server/services/x.ts": text })).toEqual([
      expect.stringMatching(new RegExp(`^src/server/services/x\\.ts:${line}: spreads whereAccess`)),
    ]);
  });

  it("fails an own definition, old or new name, also as an arrow or a comparison", () => {
    const out = findings({
      "src/server/services/x.ts": "export function canEdit(ctx: Ctx) { return true; }\n",
      "src/server/services/y.ts": "export async function* listPlan(ctx: Ctx) {}\nconst levelOf = async (thing) => 'owner';\n",
      "src/app/api/share/route.ts": "const canManage =\n  object.ownerUserId === ctx.access.userId;\n",
      "src/lib/container.ts": "export const chooseContainer = (ctx: Ctx) => null;\n",
      "src/lib/platform/access.ts": "export function whereAccess(caller) { return {}; }\n",
    });
    expect(out.map((finding) => finding.split(";")[0])).toEqual([
      "src/app/api/share/route.ts:1: defines its own canManage",
      "src/lib/container.ts:1: defines its own chooseContainer",
      "src/lib/platform/access.ts:1: defines its own whereAccess",
      "src/server/services/x.ts:1: defines its own canEdit",
      "src/server/services/y.ts:1: defines its own listPlan",
      "src/server/services/y.ts:2: defines its own levelOf",
    ]);
  });
});

describe("block 15: no usage figure in a Lab", () => {
  it("passes a start page without usage and a comment that names the rule", () => {
    expect(
      usageInLabFindings([
        {
          rel: "src/app/(app)/page.tsx",
          text: "// no fetchSuiteUsage here: usage lives in the Suite\nexport default function P() {}\n",
        },
      ]),
    ).toEqual([]);
  });

  it("fails the tile, the fetch and the import", () => {
    const out = usageInLabFindings([
      {
        rel: "src/app/(app)/page.tsx",
        text: 'import { fetchSuiteUsage } from "@/lib/suite-usage";\nconst tile = packageUsageTile(u);\nfetch("/api/platform/usage-status");\n',
      },
    ]);
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      "src/app/(app)/page.tsx:1: fetches the Suite's usage (fetchSuiteUsage)",
      "src/app/(app)/page.tsx:1: imports the usage view (suite-usage / package-usage-view)",
      "src/app/(app)/page.tsx:2: renders a usage tile (packageUsageTile)",
      "src/app/(app)/page.tsx:3: calls the Suite's usage endpoint (/api/platform/usage-status)",
    ]);
  });
});

describe("block 4: the retired PLATFORM_SSO_URL until its end date", () => {
  const reader =
    'const NEW_NAME = "NEXT_PUBLIC_PLATFORM_URL";\nconst OLD_NAME = "PLATFORM_SSO_URL";\nexport const url = () => process.env[NEW_NAME] ?? process.env[OLD_NAME];\n';
  const before = new Date("2027-01-15T12:00:00Z");
  const after = new Date("2027-02-01T00:00:00Z");
  const sso = (out: string[]) => out.filter((f) => f.includes("PLATFORM_SSO_URL"));

  it("passes one src file that reads it only as the fallback of NEXT_PUBLIC_PLATFORM_URL, before the end date", () => {
    expect(sso(providerFindings(ctxOf({ "src/lib/platform/url.ts": reader }), { today: before }))).toEqual([]);
  });
  it("still fails after the end date, in a second file, without the new name, or as a setting", () => {
    expect(sso(providerFindings(ctxOf({ "src/lib/platform/url.ts": reader }), { today: after }))).toHaveLength(1);
    expect(
      sso(providerFindings(ctxOf({ "src/lib/platform/url.ts": reader, "src/lib/b.ts": reader }), { today: before })),
    ).toHaveLength(2);
    expect(
      sso(providerFindings(ctxOf({ "src/lib/a.ts": 'const u = process.env.PLATFORM_SSO_URL;\n' }), { today: before })),
    ).toHaveLength(1);
    expect(
      sso(providerFindings(ctxOf({ ".env.example": "PLATFORM_SSO_URL=\n", "docker/docker-compose.yml": "PLATFORM_SSO_URL: x\n" }), { today: before })),
    ).toHaveLength(2);
  });
});

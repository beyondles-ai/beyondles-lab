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
 * Block 31 cases work on the template's access wrappers as fixtures, not on
 * this repo's files: a Lab types access-rules.ts on its own model, so its
 * copy differs and the cases would test the Lab instead of the rule.
 */
const ACCESS_RULES_FIXTURE = path.join(repoRoot, "tests", "fixtures", "check-frame", "access", "access-rules.ts.txt");
const ACCESS_EXTRA_FIXTURE = path.join(repoRoot, "tests", "fixtures", "check-frame", "access", "access-extra.ts.txt");

describe("block 31: no local access code", () => {
  const isTemplate = (JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { name: string }).name === ["example", "lab"].join("");
  it.runIf(isTemplate)("its fixtures are the template's own wrappers (checked only in the template)", () => {
    expect(readFileSync(ACCESS_RULES_FIXTURE, "utf8")).toBe(readFileSync(path.join(repoRoot, "src", "lib", "access-rules.ts"), "utf8"));
    expect(readFileSync(ACCESS_EXTRA_FIXTURE, "utf8")).toBe(readFileSync(path.join(repoRoot, "src", "lib", "access-extra.ts"), "utf8"));
  });

  it("passes imports, calls, the wrappers and a variable holding one shared answer", () => {
    expect(
      accessCodeFindings(
        ctxOf({
          "src/server/services/x.ts":
            'import { canEdit } from "@/lib/access-rules";\nif (!canEdit(ctx, "note", row)) throw e;\n',
          "src/lib/access-rules.ts": readFileSync(
            ACCESS_RULES_FIXTURE,
            "utf8",
          ),
          "src/app/(app)/settings/page.tsx":
            'const canEdit = canAdmin("settings:write");\n',
        }),
      ),
    ).toEqual([]);
  });

  it("passes a status or capability flag that is not an access decision (real Lab constructs)", () => {
    expect(
      accessCodeFindings(
        ctxOf({
          "src/app/(app)/posts/[id]/page.tsx":
            'const canEdit = pub.status === "SCHEDULED";\nconst canManage = true;\n',
          "src/app/(app)/publications/page.tsx":
            'const canEdit = publication.capability !== "viewer";\nconst canSee =\n  postStatus === "DRAFT" || postStatus === "FAILED";\n',
        }),
      ),
    ).toEqual([]);
  });

  it("fails own access code inside the access-rules wrapper", () => {
    const template = readFileSync(
      ACCESS_RULES_FIXTURE,
      "utf8",
    );
    const out = accessCodeFindings(
      ctxOf({
        "src/lib/access-rules.ts": template.replace(
          "return sharedCanEdit(ctx, type, row);",
          "return row.ownerUserId === ctx.userId;",
        ),
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(
        /^src\/lib\/access-rules\.ts:\d+: canEdit must be only `return sharedCanEdit\(\.\.\.\)`/,
      ),
    ]);
  });

  it("passes the template's see-only wiring and a data-only access-extra.ts", () => {
    expect(
      accessCodeFindings(
        ctxOf({
          "src/lib/access-rules.ts": readFileSync(ACCESS_RULES_FIXTURE, "utf8"),
          "src/lib/access-extra.ts": readFileSync(ACCESS_EXTRA_FIXTURE, "utf8"),
        }),
      ),
    ).toEqual([]);
  });

  it("fails see-only rules used for edit, read elsewhere, or importing code", () => {
    const template = readFileSync(ACCESS_RULES_FIXTURE, "utf8");
    const out = accessCodeFindings(
      ctxOf({
        "src/lib/access-rules.ts": template.replace(
          "return sharedCanEdit(ctx, type, row);",
          "return sharedCanEdit(ctx, type, row) || seeOnlyMatch(ctx, type, row);",
        ),
        "src/lib/access-extra.ts": 'import { db } from "@/lib/db";\nexport const SEE_ONLY_RULES = {};\n',
        "src/server/services/x.ts": 'import { SEE_ONLY_RULES } from "@/lib/access-extra";\n',
      }),
    );
    expect(out).toEqual([
      expect.stringMatching(/^src\/lib\/access-rules\.ts:\d+: canEdit must be only/),
      expect.stringMatching(/^src\/lib\/access-extra\.ts:1: imports @\/lib\/db/),
      expect.stringMatching(/^src\/server\/services\/x\.ts:1: reads the see-only rules/),
    ]);
  });

  it("fails a forged context, a discarded shared visibility, or hidden imports in the see-only wiring", () => {
    const template = readFileSync(ACCESS_RULES_FIXTURE, "utf8");
    const extra = readFileSync(ACCESS_EXTRA_FIXTURE, "utf8");
    const run = (rules: string, extraFile = extra) =>
      accessCodeFindings(ctxOf({ "src/lib/access-rules.ts": rules, "src/lib/access-extra.ts": extraFile }));
    const forged = run(
      template.replace(
        "|| seeOnlyMatch(ctx, type, row);",
        "|| seeOnlyMatch({ ...ctx, organisationId: (row as any).organisationId }, type, row);",
      ),
    );
    expect(forged).toEqual([expect.stringMatching(/canSee must be only/)]);
    const otherArgs = run(template.replace("|| seeOnlyMatch(ctx, type, row);", "|| seeOnlyMatch(other, type, row);"));
    expect(otherArgs).toEqual([expect.stringMatching(/canSee must be only/)]);
    const spread = run(template.replace("return sharedCanEdit(ctx, type, row);", "return sharedCanEdit({ ...ctx, userId: row.ownerUserId }, type, row);"));
    expect(spread).toEqual([expect.stringMatching(/canEdit must be only/)]);
    const discarded = run(
      template.replace("const shared = visibilityWhere(ctx, type);", "const shared = (visibilityWhere(ctx, type), { OR: [{}] });"),
    );
    expect(discarded).toEqual([expect.stringMatching(/seeWhere is frame code/)]);
    const matchChanged = run(template.replace("if (record.organisationId !== ctx.organisationId) return false;", ""));
    expect(matchChanged).toEqual([expect.stringMatching(/seeOnlyMatch is frame code/)]);
    expect(run(template, '/* x */ import { db } from "@/lib/db";\n' + extra)).toEqual([
      expect.stringMatching(/access-extra\.ts:1: imports @\/lib\/db/),
    ]);
    expect(run(template, 'import "@/lib/db";\n' + extra)).toEqual([expect.stringMatching(/access-extra\.ts:1: imports @\/lib\/db/)]);
    expect(run(template, extra + '\nconst m = require("@/lib/db");\n').join()).toMatch(/imports @\/lib\/db/);
  });

  it("fails an own definition, also as an arrow or a comparison", () => {
    const out = accessCodeFindings(
      ctxOf({
        "src/server/services/x.ts":
          "export function canEdit(ctx: Ctx) { return true; }\n",
        "src/app/api/share/route.ts":
          "const canManage =\n  object.ownerUserId === ctx.access.userId;\n",
        "src/lib/container.ts":
          "export const chooseContainer = (ctx: Ctx) => null;\n",
      }),
    );
    expect(out.map((f: string) => f.split(";")[0])).toEqual([
      "src/app/api/share/route.ts:1: defines its own canManage",
      "src/lib/container.ts:1: defines its own chooseContainer",
      "src/server/services/x.ts:1: defines its own canEdit",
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

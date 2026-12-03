import { describe, expect, it } from "vitest";
import { credentialReaderFindings, exportFilesFindings, healthExtraFindings, publicPathFindings, toolAliasFindings, devPortFindings, customerDomainFindings, bearerVerifierFindings, labPlatformRouteFindings, sessionStateFindings } from "../../scripts/support/lab-extensions.mjs";

describe("check 35c: a method, a rewrite and a static file name", () => {
  const rel = "src/lib/public-paths.ts";
  const of = (body: string) => publicPathFindings([{ rel, text: `export const LAB_PUBLIC_PATHS = [${body}];` }]);
  it("passes a POST-only entry, a POST rewrite into the Lab's api and a file name", () => {
    expect(
      of(
        '{ path: "/unsubscribe", reason: "one-click unsubscribe", methods: ["POST"], rewriteTo: "/api/public/unsubscribe" }, { path: "/share-target", reason: "shared post", methods: ["POST"] }, { path: "/embed.js", reason: "embed script" }',
      ),
    ).toEqual([]);
  });
  it("still passes a Lab's own public api path and a webhook (existing Lab use)", () => {
    expect(of('{ path: "/api/public", reason: "r" }, { path: "/api/webhooks/email", reason: "r" }')).toEqual([]);
  });
  it("fails other methods, a rewrite without POST, a rewrite outside /api or onto frame ground, and a dot in the middle", () => {
    for (const body of [
      '{ path: "/a", reason: "r", methods: ["GET"] }',
      '{ path: "/a", reason: "r", rewriteTo: "/api/a" }',
      '{ path: "/a", reason: "r", methods: ["POST"], rewriteTo: "/other/a" }',
      '{ path: "/a", reason: "r", methods: ["POST"], rewriteTo: "/api/v1/a" }',
      '{ path: "/a.b/c", reason: "r" }',
      // Security review: frame pages, dot files, a target outside /api/public/, onto itself, or with "//".
      '{ path: "/settings", reason: "r" }',
      '{ path: "/settings/x", reason: "r" }',
      '{ path: "/.env", reason: "r" }',
      '{ path: "/x/.git", reason: "r" }',
      '{ path: "/a//b", reason: "r" }',
      '{ path: "/a", reason: "r", methods: ["POST"], rewriteTo: "/api/a" }',
      '{ path: "/api/public/x", reason: "r", methods: ["POST"], rewriteTo: "/api/public/x" }',
      '{ path: "/a", reason: "r", methods: ["POST"], rewriteTo: "/api/public/x//v1" }',
      '{ path: "/a", reason: "r", methods: ["POST"], rewriteTo: "/api/public" }',
    ]) {
      expect(of(body).join(), body).toContain("check 35c");
    }
  });
});

describe("check 35d: nested health fields keep the same rules", () => {
  const rel = "src/lib/health-extra.ts";
  it("passes a nested object of state words and an array of names", () => {
    expect(
      healthExtraFindings([
        {
          rel,
          text: 'export function labHealthFields() { return { workers: { mail: process.env.MAIL_ON ? "ok" : "off" }, queues: ["mail", "video"] }; }',
        },
      ]),
    ).toEqual([]);
  });
  it("still fails a setting's value one level deep", () => {
    expect(
      healthExtraFindings([
        { rel, text: "export function labHealthFields() { return { workers: { mail: process.env.MAIL_HOST } }; }" },
      ]).join(),
    ).toContain("check 35d");
  });
});

describe("check 35a: one reader of the Authorization header", () => {
  it("passes the frame helper and a route that uses readCredential", () => {
    expect(
      credentialReaderFindings([
        { rel: "src/lib/credential.ts", text: 'request.headers.get("authorization")' },
        { rel: "src/app/api/v1/x/route.ts", text: "const c = readCredential(request);" },
        { rel: "src/app/api/v1/y/route.ts", text: '// never call headers.get("authorization") here' },
      ]),
    ).toEqual([]);
  });

  it("fails a Lab route that reads Authorization for a key itself", () => {
    const findings = credentialReaderFindings([
      { rel: "src/app/api/v1/x/route.ts", text: "const k = request.headers.get('Authorization');" },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("check 35a");
  });
});

describe("check 35d: Lab health fields", () => {
  const rel = "src/lib/health-extra.ts";
  it("passes the template file and state words from settings", () => {
    expect(
      healthExtraFindings([
        {
          rel,
          text: 'export function labHealthFields() { return { worker: process.env.WORKER_URL ? "ok" : "unconfigured", queue: Boolean(process.env.QUEUE) }; }',
        },
      ]),
    ).toEqual([]);
  });

  it("fails a raw setting value, async code and a database import", () => {
    const findings = healthExtraFindings([
      {
        rel,
        text: 'import { db } from "@/lib/db";\nexport async function labHealthFields() { await db.x.count(); return { url: process.env.WORKER_URL }; }',
      },
    ]);
    expect(findings.join("\n")).toMatch(/async code/);
    expect(findings.join("\n")).toMatch(/imports the database/);
    expect(findings.join("\n")).toMatch(/process\.env\.WORKER_URL/);
  });
});

describe("check 35c: Lab public paths", () => {
  const rel = "src/lib/public-paths.ts";
  it("passes the empty template list and a narrow page path with a reason", () => {
    expect(publicPathFindings([{ rel, text: "export const LAB_PUBLIC_PATHS = [];" }])).toEqual([]);
    expect(
      publicPathFindings([
        { rel, text: 'export const LAB_PUBLIC_PATHS = [{ path: "/share", reason: "share page by link token" }];' },
      ]),
    ).toEqual([]);
  });

  it("fails frame ground, wildcards, root, a missing reason and imports", () => {
    const findings = publicPathFindings([
      {
        rel,
        text: 'import x from "y";\nexport const LAB_PUBLIC_PATHS = [{ path: "/api/v1/x", reason: "r" }, { path: "/api", reason: "r" }, { path: "/a/*", reason: "r" }, { path: "/", reason: "r" }, { path: "/b", reason: "" }, { path: "c", reason: "r" }];',
      },
    ]).join("\n");
    expect(findings).toMatch(/imports/);
    expect(findings).toMatch(/"\/api\/v1\/x".*frame path/);
    expect(findings).toMatch(/"\/api".*frame path/);
    expect(findings).toMatch(/"\/a\/\*".*wildcard/);
    expect(findings).toMatch(/"\/".*root/);
    expect(findings).toMatch(/"\/b".*reason/);
    expect(findings).toMatch(/"c".*start with/);
  });
});

describe("check 35b: Lab export files", () => {
  const rel = "src/server/services/platform-export-files.ts";
  it("passes the template default and a Lab that filters by organisation through its storage", () => {
    expect(exportFilesFindings([{ rel, text: "export const EXPORT_FILES: ExportFiles = null;" }])).toEqual([]);
    expect(
      exportFilesFindings([
        {
          rel,
          text: [
            'import { storage } from "@/server/storage";',
            "export const EXPORT_FILES: ExportFiles = async function* (organisationId) {",
            "  const rows = await db.upload.findMany({ where: { organisationId } });",
            "  for (const r of rows) yield { path: r.name, read: () => storage.read(r.key) };",
            "};",
          ].join("\n"),
        },
      ]),
    ).toEqual([]);
  });

  it("fails a missing export, a file list without organisation filter, fs and fetch", () => {
    expect(exportFilesFindings([{ rel, text: "export const FILES = null;" }])[0]).toContain("check 35b");
    const findings = exportFilesFindings([
      {
        rel,
        text: [
          'import { createReadStream } from "node:fs";',
          "export const EXPORT_FILES: ExportFiles = async function* () {",
          "  const rows = await db.upload.findMany({});",
          '  for (const r of rows) yield { path: r.name, read: () => fetch(r.url).then((x) => x.bytes()) };',
          "};",
        ].join("\n"),
      },
    ]);
    expect(findings).toHaveLength(3);
  });
});

describe("check 35e: legacy tool aliases", () => {
  const rel = "src/lib/mcp/catalog.ts";
  it("passes a catalogue without aliases and one with narrow, unique aliases", () => {
    expect(toolAliasFindings([{ rel, text: "name: `${TOOL_PREFIX}list_notes`," }])).toEqual([]);
    expect(
      toolAliasFindings([
        { rel, text: 'name: `${TOOL_PREFIX}list_notes`,\n    aliases: ["notes_list", "list_all_notes"],\n    scopes: ["read"],' },
      ]),
    ).toEqual([]);
  });

  it("fails a bad pattern, a duplicate, another tool's name and an own scope or area", () => {
    const findings = toolAliasFindings([
      {
        rel,
        text: [
          "name: `${TOOL_PREFIX}list_notes`,",
          'aliases: ["Notes-List", "dup", "dup", "get_note"],',
          "name: `${TOOL_PREFIX}get_note`,",
          'aliases: [{ name: "old", scopes: ["admin"], area: "x" }],',
        ].join("\n"),
      },
    ]);
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(findings.every((f) => f.includes("check 35e"))).toBe(true);
  });

  it("passes a legacy entry whose legacyOf is one literal tool name of the catalogue (round 6)", () => {
    const text = [
      "name: `${TOOL_PREFIX}source_list`,",
      'name: "examplelab_thing_sources",',
      "legacyOf: `${TOOL_PREFIX}source_list`,",
      'name: "examplelab_thing_run",',
      'legacyOf: "examplelab_thing_sources",',
    ].join("\n");
    expect(toolAliasFindings([{ rel, text }])).toEqual([]);
  });

  it("fails a computed legacyOf and one that names no tool", () => {
    const findings = toolAliasFindings([
      {
        rel,
        text: ["name: `${TOOL_PREFIX}source_list`,", "legacyOf: target,", 'legacyOf: "examplelab_nothing",', "legacyOf: `${TOOL_PREFIX}gone`,"].join("\n"),
      },
    ]);
    expect(findings).toHaveLength(3);
    expect(findings.every((f) => f.includes("check 35e"))).toBe(true);
  });
});

describe("check 35g: the MCP self-call dev port equals the dev script", () => {
  const lab = (port: string) => ({ rel: "src/lib/lab.ts", text: `export const LAB_DEV_PORT = ${port};` });
  const pkg = { scripts: { dev: "next dev -p 3390" } };

  it("passes when LAB_DEV_PORT equals the port in package.json dev", () => {
    expect(devPortFindings([lab("3390")], pkg)).toEqual([]);
  });

  it("still fails a different port, a missing constant or a dev script without -p", () => {
    expect(devPortFindings([lab("3391")], pkg)[0]).toContain("check 35g");
    expect(devPortFindings([{ rel: "src/lib/lab.ts", text: "" }], pkg)[0]).toContain("check 35g");
    expect(devPortFindings([lab("3390")], { scripts: { dev: "next dev" } })[0]).toContain("check 35g");
  });
});

describe("check 35f: customer domains", () => {
  const cd = (text: string) => ({ rel: "src/lib/customer-domains.ts", text });
  const imp = { text: 'import { requestHost } from "@/lib/request-host";\n' };
  const off = "export const CUSTOMER_DOMAINS_ENABLED = false;\nexport function isCustomerDomain(_h: string): boolean { return false; }\n";
  const on = 'const LIST = [{ host: "a.test", verified: true }];\nexport const CUSTOMER_DOMAINS_ENABLED = true;\nexport function isCustomerDomain(h: string): boolean { return LIST.some((d) => d.verified && d.host === h); }\n';
  it("passes the default and an enabled list filtered by verified", () => {
    expect(customerDomainFindings([cd(off)])).toEqual([]);
    expect(customerDomainFindings([cd(on), { rel: "src/middleware.ts", ...imp }])).toEqual([]);
  });
  it("fails an enabled list without verified filter, an await, a missing file and another importer", () => {
    const unverified = 'export const CUSTOMER_DOMAINS_ENABLED = true;\nexport function isCustomerDomain(h: string): boolean { return h.endsWith(".test"); }\n';
    expect(customerDomainFindings([cd(unverified)])[0]).toContain("verified flag");
    expect(customerDomainFindings([cd(off + 'const x = await fetch("u");\n')])[0]).toContain("no await");
    expect(customerDomainFindings([])[0]).toContain("missing");
    expect(customerDomainFindings([cd(off), { rel: "src/server/mail.ts", ...imp }])[0]).toContain("src/server/mail.ts");
  });
});

describe("block 35 hardening: bypasses found in review stay closed", () => {
  it("35a fails a header name kept in a variable, an index read and a full header dump", () => {
    const rel = "src/app/api/v1/x/route.ts";
    for (const text of [
      'const H = "authorization"; const v = r.headers.get(H);',
      'const v = Object.fromEntries(r.headers)["authorization"];',
      "for (const [k, v] of r.headers.entries()) use(k, v);",
      "r.headers.forEach((v, k) => use(k, v));",
      "const all = [...request.headers];",
    ]) {
      expect(credentialReaderFindings([{ rel, text }]), text).toHaveLength(1);
    }
    // An outbound header object naming the header still passes.
    expect(credentialReaderFindings([{ rel, text: 'return { header: "authorization", value: v };' }])).toEqual([]);
    expect(credentialReaderFindings([{ rel, text: 'return json(b, { headers: { ...error.headers, "Cache-Control": "no-store" } });' }])).toEqual([]);
  });

  it("35a passes a plain array named headers (CSV column names)", () => {
    const rel = "src/lib/import-file.ts";
    for (const text of [
      "const headers: string[] = rows[0]; headers.forEach((h, i) => index.set(h, i));",
      "for (const [i, h] of headers.entries()) use(i, h);",
      "const map = Object.fromEntries(headers.map((h, i) => [h, i]));",
    ]) {
      expect(credentialReaderFindings([{ rel, text }]), text).toEqual([]);
    }
  });

  it("35a still fails request headers iterated through an alias or next/headers", () => {
    const rel = "src/app/api/v1/x/route.ts";
    for (const text of [
      "const headers = request.headers; headers.forEach((v, k) => use(k, v));",
      "const h = await headers(); for (const [k, v] of h.entries()) use(k, v);",
      "const hs = new Headers(req.headers); const all = Object.fromEntries(hs);",
      "const all = Object.fromEntries(await headers());",
      "const h = new Headers(request.headers); const list = [...h];",
      "const { headers } = request; headers.forEach((v, k) => use(k, v));",
    ]) {
      expect(credentialReaderFindings([{ rel, text }]), text).toHaveLength(1);
    }
  });

  it("35d fails a destructured or aliased environment", () => {
    const rel = "src/lib/health-extra.ts";
    for (const body of [
      "const { DATABASE_URL } = process.env; return { db: DATABASE_URL ?? null };",
      "const e = process.env; return { k: e.PLATFORM_EXPORT_KEY ?? null };",
    ]) {
      const findings = healthExtraFindings([{ rel, text: `export function labHealthFields() { ${body} }` }]);
      expect(findings.join("\n"), body).toContain("check 35d");
    }
  });

  it("35b fails an inverted filter, an unused filter and a query without the organisation", () => {
    const rel = "src/server/services/platform-export-files.ts";
    const wrap = (body: string) =>
      `export const EXPORT_FILES: ExportFiles = async function* (organisationId) {\n${body}\n  for (const r of rows) yield { organisationId: r.organisationId, path: r.name, read: () => storage.read(r.key) };\n};`;
    for (const body of [
      "  const rows = await db.upload.findMany({ where: { organisationId: { not: organisationId } } });",
      "  const unused = { where: { organisationId: 1 } };\n  const rows = await db.upload.findMany();",
      "  const rows = await db.upload.findMany({ where: { organisationId } });\n  const more = await db.other.findMany({});",
      "  const rows = await db.$queryRaw`select * from upload`;",
    ]) {
      expect(exportFilesFindings([{ rel, text: wrap(body) }]).join("\n"), body).toContain("check 35b");
    }
    expect(
      exportFilesFindings([{ rel, text: wrap("  const rows = await db.upload.findMany({ where: { organisationId } });") }]),
    ).toEqual([]);
  });

  it("35e fails an alias equal to another tool's full prefixed name", () => {
    const findings = toolAliasFindings([
      { rel: "src/lib/lab.ts", text: 'export const LAB_KEY = "mylab";' },
      {
        rel: "src/lib/mcp/catalog.ts",
        text: 'name: `${TOOL_PREFIX}read_item`,\n aliases: ["mylab_delete_item"],\nname: `${TOOL_PREFIX}delete_item`,',
      },
    ]);
    expect(findings.join("\n")).toContain("check 35e");
  });

  it("35f fails an enabled list that only names a verified variable", () => {
    const text =
      "export const CUSTOMER_DOMAINS_ENABLED = true;\nconst verified = true;\nexport function isCustomerDomain(h: string): boolean { return verified; }\n";
    expect(customerDomainFindings([{ rel: "src/lib/customer-domains.ts", text }]).join("\n")).toContain("verified flag");
  });
});


describe("check 35h: registered bearer verifiers", () => {
  const rel = "src/lib/bearer-verifiers.ts";
  const oauthModule = {
    rel: "src/lib/oauth.ts",
    text: 'import { createOAuthDoor } from "@/lib/oauth-door";\nexport const oauthDoor = createOAuthDoor({ settings, store, session, checkPerson });',
  };
  it("passes the empty template list and the two factories with a door built by the shared module", () => {
    expect(bearerVerifierFindings([{ rel, text: "export const BEARER_VERIFIERS: readonly BearerVerifier[] = [];" }])).toEqual([]);
    expect(
      bearerVerifierFindings([
        oauthModule,
        {
          rel,
          text: [
            'import { oauthDoorVerifier, suiteSessionVerifier, type BearerVerifier } from "@/lib/bearer-door";',
            'import { oauthDoor } from "@/lib/oauth";',
            "export const BEARER_VERIFIERS: readonly BearerVerifier[] = [",
            '  oauthDoorVerifier({ name: "oauth", door: oauthDoor, doors: ["v1", "mcp"], scopes: ["read", "write"] }),',
            '  suiteSessionVerifier({ name: "suite-session", doors: ["v1"], scopes: ["read"] }),',
            "];",
          ].join("\n"),
        },
      ]),
    ).toEqual([]);
  });

  it("fails an inline verifier, a skipped scope list, '*' and a door not built by the shared module", () => {
    const findings = bearerVerifierFindings([
      { rel: "src/lib/my-door.ts", text: "export const myDoor = { verifyBearer: async () => ({ ok: true }) };" },
      {
        rel,
        text: [
          'import { oauthDoorVerifier } from "@/lib/bearer-door";',
          'import { myDoor } from "@/lib/my-door";',
          "export const BEARER_VERIFIERS = [",
          '  { kind: "oauth-door", name: "x", matches: () => true, verify: async () => ({ ok: true }) },',
          '  oauthDoorVerifier({ name: "o", door: myDoor, doors: ["v1"], skipScopeCheck: true }),',
          '  oauthDoorVerifier({ name: "p", door: myDoor, doors: ["v1"], scopes: ["*"] }),',
          "];",
        ].join("\n"),
      },
    ]).join("\n");
    expect(findings).toMatch(/arrow function/);
    expect(findings).toMatch(/inline verifier part/);
    expect(findings).toMatch(/is not a call of/);
    expect(findings).toMatch(/key "skipScopeCheck"/);
    expect(findings).toMatch(/no literal scopes list/);
    expect(findings).toMatch(/scope "\*"/);
    expect(findings).toMatch(/createOAuthDoor/);
    expect(findings).toMatch(/check 35h/);
  });

  it("fails a Lab file that builds a verifier outside the registration", () => {
    const findings = bearerVerifierFindings([
      { rel: "src/app/api/v1/x/route.ts", text: 'import { suiteSessionVerifier } from "@/lib/bearer-door";\nsuiteSessionVerifier({});' },
    ]);
    expect(findings).toHaveLength(1);
  });
});

describe("check 35i: Lab platform routes", () => {
  const list = (body: string) => ({ rel: "src/lib/lab-platform-routes.ts", text: `export const LAB_PLATFORM_ROUTES: readonly LabPlatformRoute[] = [${body}];` });
  const entry = '{ id: "events", keyVariable: "LAB_PLATFORM_EVENTS_KEY", reason: "event feed of a product for all organisations" }';
  const route = (text: string) => ({ rel: "src/app/api/lab-platform/events/route.ts", text });
  const good =
    'import { checkLabPlatformKey } from "@/lib/lab-platform-door";\nexport async function POST(request: Request) {\n  const auth = checkLabPlatformKey(request, "events");\n  if (!auth.ok) return fail(auth);\n}';

  it("passes the empty template list and a listed, keyed route", () => {
    expect(labPlatformRouteFindings([list("")])).toEqual([]);
    expect(labPlatformRouteFindings([list(entry), route(good)], "LAB_PLATFORM_EVENTS_KEY=\n")).toEqual([]);
  });

  it("fails an unlisted route, a missing key check, the machine door, a bad key name and a missing .env.example line", () => {
    const findings = labPlatformRouteFindings(
      [
        list('{ id: "events", keyVariable: "EVENTS_SECRET", reason: "event feed of a product" }'),
        route('export async function GET(request: Request) {\n  const caller = await openMachineDoor(request, "listEvents");\n}'),
        { rel: "src/app/api/lab-platform/other/route.ts", text: good },
        { rel: "src/app/api/v1/x/route.ts", text: 'checkLabPlatformKey(request, "events");' },
      ],
      "",
    ).join("\n");
    expect(findings).toMatch(/LAB_PLATFORM_<NAME>_KEY/);
    expect(findings).toMatch(/\.env\.example/);
    expect(findings).toMatch(/never opens the machine door/);
    expect(findings).toMatch(/GET does not start with checkLabPlatformKey/);
    expect(findings).toMatch(/other\/route\.ts: platform route not listed/);
    expect(findings).toMatch(/outside src\/app\/api\/lab-platform/);
    expect(findings).toMatch(/check 35i/);
  });
});

describe("check 35j: an unavailable Suite is not 'signed out'", () => {
  it("passes a Lab route that answers 503 through getSessionState, and the frame files", () => {
    expect(
      sessionStateFindings([
        {
          rel: "src/app/api/share/route.ts",
          text: 'const s = await getSessionState(); if (s.state === "unavailable") return new Response(null, { status: 503 }); if (s.state !== "ok") return new Response(null, { status: 401 });',
        },
        { rel: "src/app/page.tsx", text: "const s = await getSession(); if (!s) redirect('/');" },
        { rel: "src/lib/auth.ts", text: "export async function getSession() {} // 401" },
        { rel: "src/app/api/x/route.ts", text: "// getSession() once answered status: 401 here" },
      ]),
    ).toEqual([]);
  });

  it("fails a Lab route that answers 401 from getSession() or verifySuiteToken()", () => {
    const findings = sessionStateFindings([
      { rel: "src/app/api/share/route.ts", text: "if (!(await getSession())) return Response.json({}, { status: 401 });" },
      { rel: "src/lib/request-auth.ts", text: "const s = await verifySuiteToken(t); if (!s) throw new ApiError(401, 'x', 'y');" },
    ]);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain("check 35j");
  });

  it("passes a file whose 401 comes from elsewhere and that reads getSession() only for display, through ?. and ??", () => {
    const text =
      'const caller = await openMachineDoor(request, fn); if (!caller.userId) return NextResponse.json({}, { status: 401 });\n' +
      "const session = await getSession();\nconst name = session?.name ?? session?.email ?? caller.label;\n" +
      "const mail = (await getSession())?.email ?? caller.label;";
    expect(sessionStateFindings([{ rel: "src/lib/chat-endpoint.ts", text }])).toEqual([]);
  });

  it("still fails when any getSession() result is branched on, read without ?., or the call is not assigned", () => {
    const base = 'return NextResponse.json({}, { status: 401 });\nconst session = await getSession();\nconst n = session?.name;\n';
    for (const extra of ["if (!session) return null;", "const e = session.email;", "if (session === null) x();", "const ok = Boolean(await getSession());"]) {
      expect(sessionStateFindings([{ rel: "src/lib/x.ts", text: base + extra }]), extra).toHaveLength(1);
    }
  });
});

describe("check 35c: the OAuth door's endpoints are frame ground", () => {
  it("fails a Lab entry for them", () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/oauth/token"]) {
      expect(
        publicPathFindings([{ rel: "src/lib/public-paths.ts", text: `export const LAB_PUBLIC_PATHS = [{ path: "${path}", reason: "r" }];` }]).join(),
        path,
      ).toContain("check 35c");
    }
  });
});

import { describe, expect, it } from "vitest";
import { credentialReaderFindings, exportFilesFindings, healthExtraFindings, publicPathFindings, toolAliasFindings, devPortFindings, customerDomainFindings } from "../../scripts/support/lab-extensions.mjs";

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

import { describe, expect, it } from "vitest";
import { credentialReaderFindings, healthExtraFindings } from "../../scripts/support/lab-extensions.mjs";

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

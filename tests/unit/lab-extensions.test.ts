import { describe, expect, it } from "vitest";
import { credentialReaderFindings } from "../../scripts/support/lab-extensions.mjs";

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

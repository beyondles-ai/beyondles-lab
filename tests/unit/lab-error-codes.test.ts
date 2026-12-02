import { describe, expect, it, vi } from "vitest";

// A Lab that already answered its own stable codes lists them here.
vi.mock("@/lib/lab-error-codes", () => ({
  LAB_ERROR_CODES: { owner_required: 409, personal_not_allowed: 409, not_found: 400 },
}));

import { ServiceError, toApiError, toToolResult, actionErrorCode } from "@/lib/service-errors";
import { withErrorEnvelope } from "@/lib/api-errors";
import { labErrorCodeFindings } from "../../scripts/support/lab-extensions.mjs";

describe("Lab-owned stable error codes", () => {
  it("keeps a Lab code and its status on every door", async () => {
    const error = new ServiceError("owner_required" as never, "Only the owner may do this.");
    const api = toApiError(error);
    expect(api.status).toBe(409);
    expect(api.code).toBe("owner_required");
    expect(api.message).toBe("Only the owner may do this.");
    expect(actionErrorCode(error)).toBe("owner_required");
    expect(toToolResult(error).content[0].text).toBe(
      "owner_required (HTTP 409): Only the owner may do this.",
    );
    const res = await withErrorEnvelope(async () => {
      throw error;
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: "owner_required", message: "Only the owner may do this." },
    });
  });

  it("never lets a Lab code change a frame code", () => {
    const api = toApiError(new ServiceError("not_found", "secret detail"));
    expect(api.status).toBe(404);
    expect(api.message).toBe("Not found.");
  });

  it("keeps the frame's own codes unchanged", () => {
    expect(toApiError(new ServiceError("container_required", "x")).code).toBe("invalid_request");
    expect(toApiError(new ServiceError("conflict", "x")).status).toBe(409);
  });
});

describe("check 35k: Lab error codes stay narrow", () => {
  const file = (text: string) => [{ rel: "src/lib/lab-error-codes.ts", text }];

  it("passes literal snake_case codes with an allowed status", () => {
    expect(
      labErrorCodeFindings(
        file(
          "export type LabErrorStatus = 400 | 403 | 409 | 422;\nexport const LAB_ERROR_CODES = {\n  owner_required: 409,\n  personal_not_allowed: 409,\n} satisfies Record<string, LabErrorStatus>;",
        ),
      ),
    ).toEqual([]);
    expect(labErrorCodeFindings([])).toEqual([]);
  });

  it("fails imports, frame codes, bad names and statuses outside the allowed set", () => {
    const findings = labErrorCodeFindings(
      file(
        'import { db } from "@/lib/db";\nexport const LAB_ERROR_CODES = {\n  forbidden: 403,\n  Bad: 400,\n  gone: 404,\n  down: 503,\n};',
      ),
    );
    expect(findings.join("\n")).toContain("imports");
    expect(findings.join("\n")).toContain('"forbidden"');
    expect(findings.join("\n")).toContain('"Bad"');
    expect(findings.join("\n")).toContain("404");
    expect(findings.join("\n")).toContain("503");
    expect(findings.every((f) => f.includes("check 35k"))).toBe(true);
  });

  it("fails a file without LAB_ERROR_CODES and a value that is not a literal", () => {
    expect(labErrorCodeFindings(file("export const X = {};"))[0]).toContain("LAB_ERROR_CODES");
    expect(
      labErrorCodeFindings(file("const s = 409;\nexport const LAB_ERROR_CODES = { owner_required: s };")).join(),
    ).toContain("literal");
  });
});

import { describe, expect, it, vi } from "vitest";

// A Lab that already answered its own stable codes lists them here.
vi.mock("@/lib/lab-error-codes", () => ({
  LAB_ERROR_CODES: { owner_required: 409, personal_not_allowed: 409, not_found: 400, digest_not_configured: 503 },
  get LAB_CONTAINER_REQUIRED_CODE() {
    return labContainerCode.value;
  },
}));
const labContainerCode = vi.hoisted(() => ({ value: "invalid_request" as string }));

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

  it("keeps a Lab's 503 code (a feature the server is not configured for)", () => {
    const api = toApiError(new ServiceError("digest_not_configured" as never, "Not configured."));
    expect(api.status).toBe(503);
    expect(api.code).toBe("digest_not_configured");
  });

  it("answers 503 maintenance while an organisation moves to the access lists", () => {
    const api = toApiError(new ServiceError("maintenance", "Try again in a few minutes."));
    expect(api.status).toBe(503);
    expect(api.code).toBe("maintenance");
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

  it("fails the frame codes of the access lists", () => {
    for (const code of ["maintenance", "key_frozen", "key_audience_ended"]) {
      expect(labErrorCodeFindings(file(`export const LAB_ERROR_CODES = {\n  ${code}: 503,\n};`)).join(), code).toContain(
        "is a frame code",
      );
    }
  });

  it("fails a file without LAB_ERROR_CODES and a value that is not a literal", () => {
    expect(labErrorCodeFindings(file("export const X = {};"))[0]).toContain("LAB_ERROR_CODES");
    expect(
      labErrorCodeFindings(file("const s = 409;\nexport const LAB_ERROR_CODES = { owner_required: s };")).join(),
    ).toContain("literal");
  });
});

describe("container_required: one named choice per Lab", () => {
  it("answers invalid_request by default and container_required when the Lab chose it", async () => {
    vi.resetModules();
    labContainerCode.value = "container_required";
    const mod = await import("@/lib/service-errors");
    const api = mod.toApiError(new mod.ServiceError("container_required", "Name a container."));
    expect(api.status).toBe(400);
    expect(api.code).toBe("container_required");
    labContainerCode.value = "invalid_request";
    vi.resetModules();
    const again = await import("@/lib/service-errors");
    expect(again.toApiError(new again.ServiceError("container_required", "x")).code).toBe("invalid_request");
  });

  const file = (choice: string) => [
    {
      rel: "src/lib/lab-error-codes.ts",
      text: `export const LAB_ERROR_CODES = {};
export const LAB_CONTAINER_REQUIRED_CODE = ${choice};`,
    },
  ];

  it("check 35k passes the two literal choices and fails anything else", () => {
    expect(labErrorCodeFindings(file('"invalid_request"'))).toEqual([]);
    expect(labErrorCodeFindings(file('"container_required"'))).toEqual([]);
    expect(labErrorCodeFindings(file('"forbidden"')).join()).toContain("LAB_CONTAINER_REQUIRED_CODE");
    expect(labErrorCodeFindings(file("process.env.X")).join()).toContain("LAB_CONTAINER_REQUIRED_CODE");
  });
});

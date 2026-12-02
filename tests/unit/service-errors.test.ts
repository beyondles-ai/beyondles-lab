import { describe, expect, it } from "vitest";

import { ApiError, apiErrorResponse } from "@/lib/api-errors";
import { ServiceError, toApiError, toToolResult, toolErrorFromHttp } from "@/lib/service-errors";

const text = (r: { content: { text: string }[] }) => r.content[0]!.text;

describe("service error hint (extension point)", () => {
  it("a ServiceError hint reaches the HTTP body and the tool text", async () => {
    const error = new ServiceError("conflict", "The slot is taken.", undefined, "Pick another start time.");
    const api = toApiError(error);
    const body = (await apiErrorResponse(api).json()) as { error: { hint?: string } };
    expect(body.error.hint).toBe("Pick another start time.");
    expect(text(toToolResult(error))).toBe("conflict (HTTP 409): The slot is taken. Hint: Pick another start time.");
  });

  it("toolErrorFromHttp appends the hint from the envelope, capped and without control characters", () => {
    const long = `a\u0007b\n${"x".repeat(400)}`;
    const out = text(toolErrorFromHttp(409, JSON.stringify({ error: { code: "conflict", message: "Taken.", hint: long } })));
    const hint = out.split(" Hint: ")[1]!;
    expect(hint.length).toBeLessThanOrEqual(300);
    expect(hint).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(text(toolErrorFromHttp(409, JSON.stringify({ error: { code: "conflict", message: "Taken." } })))).toBe(
      "conflict (HTTP 409): Taken.",
    );
  });

  it("no hint, no Hint text", () => {
    expect(text(toToolResult(new ServiceError("invalid_request", "Bad.")))).toBe("invalid_request (HTTP 400): Bad.");
  });
});

describe("not_found is neutral (B6)", () => {
  it("answers 'Not found.' whatever the service said, on every door", () => {
    const error = new ServiceError("not_found", "Booking 123 belongs to another organisation.");
    expect(toApiError(error).message).toBe("Not found.");
    expect(text(toToolResult(error))).toBe("not_found (HTTP 404): Not found.");
  });

  it("keeps other ApiErrors unchanged", () => {
    expect(new ApiError(409, "conflict", "x").message).toBe("x");
  });
});

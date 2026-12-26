import { describe, expect, it } from "vitest";

import { ApiError, apiErrorResponse, withErrorEnvelope } from "@/lib/api-errors";
import { AccessRefusedError, AccessUnavailableError } from "@/lib/platform-client/core/access-list";
import { ServiceError, actionErrorCode, toApiError, toToolResult, toolErrorFromHttp } from "@/lib/service-errors";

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

describe("the two errors of the access lists", () => {
  const answer = async (error: Error) => {
    const response = await withErrorEnvelope(() => Promise.reject(error));
    return { status: response.status, body: (await response.json()) as { error: { code: string; message: string } } };
  };

  it("a clear no is 403 on every door, with the code of the contract", async () => {
    expect(await answer(new AccessRefusedError("FORBIDDEN"))).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    expect(await answer(new AccessRefusedError("HUMAN_ONLY"))).toMatchObject({ status: 403, body: { error: { code: "HUMAN_ONLY" } } });
    expect(await answer(new AccessRefusedError("PERSON_GONE"))).toMatchObject({ status: 403, body: { error: { code: "PERSON_GONE" } } });
    expect(text(toToolResult(new AccessRefusedError("HUMAN_ONLY")))).toMatch(/^HUMAN_ONLY \(HTTP 403\): /);
    expect(actionErrorCode(new AccessRefusedError("HUMAN_ONLY"))).toBe("forbidden");
  });

  it("could not ask is 503, never a no and never an empty answer; the reason stays in the log", async () => {
    const error = new AccessUnavailableError(undefined, "connect ECONNREFUSED 10.0.0.7:3345");
    const { status, body } = await answer(error);
    expect(status).toBe(503);
    expect(body.error.code).toBe("access_unavailable");
    expect(JSON.stringify(body)).not.toContain("10.0.0.7");
    expect(text(toToolResult(error))).toMatch(/^access_unavailable \(HTTP 503\): /);
    expect(actionErrorCode(error)).toBe("access_unavailable");
  });
});

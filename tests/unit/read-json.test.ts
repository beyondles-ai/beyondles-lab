import { describe, expect, it } from "vitest";

import { ApiError, DEFAULT_MAX_JSON_BYTES, readJson } from "@/lib/api-errors";

/**
 * `readJson` refuses a body above its limit with 413 BEFORE parsing it: by
 * the declared length, and by counting while reading when the length is
 * missing or wrong. A small body parses as before; broken JSON stays 400.
 */

function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://examplelab.test/api/v1/notes", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    // Needed for a stream body in Node's fetch implementation.
    duplex: "half",
  } as RequestInit);
}

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

describe("readJson", () => {
  it("parses a normal body", async () => {
    expect(await readJson(post(JSON.stringify({ title: "Hello", body: "Grüße" })))).toEqual({ title: "Hello", body: "Grüße" });
  });

  it("the default limit is 1 MB", () => {
    expect(DEFAULT_MAX_JSON_BYTES).toBe(1024 * 1024);
  });

  it("answers 413 by the declared length, before reading", async () => {
    const error = await refusal(readJson(post("{}", { "content-length": String(DEFAULT_MAX_JSON_BYTES + 1) })));
    expect(error.status).toBe(413);
    expect(error.code).toBe("payload_too_large");
  });

  it("answers 413 while reading when no length is declared", async () => {
    const big = JSON.stringify({ body: "x".repeat(200) });
    const error = await refusal(readJson(post(streamOf([big.slice(0, 100), big.slice(100)])), { maxBytes: 64 }));
    expect(error.status).toBe(413);
  });

  it("counts bytes, not characters", async () => {
    const body = JSON.stringify({ t: "ü".repeat(40) }); // 80 bytes of umlauts
    expect((await refusal(readJson(post(body), { maxBytes: 60 }))).status).toBe(413);
    expect(await readJson(post(body), { maxBytes: 200 })).toEqual({ t: "ü".repeat(40) });
  });

  it("a route may allow more than the default", async () => {
    const body = JSON.stringify({ body: "x".repeat(DEFAULT_MAX_JSON_BYTES) });
    expect(await readJson(post(body), { maxBytes: 2 * DEFAULT_MAX_JSON_BYTES })).toEqual({ body: "x".repeat(DEFAULT_MAX_JSON_BYTES) });
  });

  it("broken JSON and an empty body stay 400 invalid_request", async () => {
    for (const body of ["{not json", ""]) {
      const error = await refusal(readJson(post(body)));
      expect(error.status).toBe(400);
      expect(error.code).toBe("invalid_request");
    }
  });
});

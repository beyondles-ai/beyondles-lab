import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { streamComplete } from "@/lib/platform/llm";

/**
 * `streamComplete`: the platform door's streamed answer (platform-api
 * `src/routes/llm.js`, `POST /api/llm/complete` with `stream: true`). Events
 * are `delta` ({ text }), `done` (the same data as a plain answer) and
 * `error` ({ code, message }); before the first byte an error is JSON.
 * The test also proves the `server-only` alias: no vi.mock is needed.
 */

const ORG = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
  vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function sse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const request = { organisationId: ORG, action: "answer", messages: [{ role: "user" as const, content: "hi" }] };

describe("streamComplete", () => {
  it("passes every delta on and returns the done data, also when frames are split across chunks", async () => {
    const done = { text: "Hello world", model: "m", provider: "p", usage: { inputTokens: 2, outputTokens: 2, costCents: 0.1 }, ledgerId: "l1" };
    const all = ": open\n\n" + frame("delta", { text: "Hello " }) + frame("delta", { text: "world" }) + frame("done", done);
    const seen: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return sse([all.slice(0, 17), all.slice(17, 40), all.slice(40)]);
    }) as unknown as typeof fetch;
    const deltas: string[] = [];
    const result = await streamComplete(request, (t) => deltas.push(t), fetchImpl);
    expect(deltas).toEqual(["Hello ", "world"]);
    expect(result).toMatchObject({ ok: true, text: "Hello world", model: "m", ledgerId: "l1", usage: { costCents: 0.1 } });
    expect(seen[0].url).toBe("https://platform.test/api/llm/complete");
    expect(seen[0].body).toMatchObject({ stream: true, purpose: "examplelab.answer", useCase: "general", level: "workhorse" });
  });

  it("returns an error event as a typed failure and never throws", async () => {
    const fetchImpl = (async () => sse([frame("delta", { text: "a" }), frame("error", { code: "PROVIDER_ERROR", message: "x" })])) as unknown as typeof fetch;
    const result = await streamComplete(request, () => undefined, fetchImpl);
    expect(result).toEqual({ ok: false, status: 502, code: "PROVIDER_ERROR", message: "x" });
  });

  it("returns a JSON refusal before the stream as it is, without a retry", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: false, error: { code: "USAGE_LIMIT_REACHED", message: "m" } }, { status: 402 }),
    ) as unknown as typeof fetch;
    const result = await streamComplete(request, () => undefined, fetchImpl);
    expect(result).toEqual({ ok: false, status: 402, code: "USAGE_LIMIT_REACHED", message: "m" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats a stream that ends without done as a cut answer", async () => {
    const fetchImpl = (async () => sse([frame("delta", { text: "a" })])) as unknown as typeof fetch;
    const result = await streamComplete(request, () => undefined, fetchImpl);
    expect(result).toMatchObject({ ok: false, status: 502, code: "STREAM_CUT" });
  });

  it("refuses without a door and without a call", async () => {
    vi.stubEnv("PLATFORM_API_KEY", "");
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await streamComplete(request, () => undefined, fetchImpl);
    expect(result).toMatchObject({ ok: false, code: "DOOR_NOT_CONFIGURED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

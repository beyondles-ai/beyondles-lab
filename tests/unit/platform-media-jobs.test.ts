import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  downloadMediaJob,
  findVideoJob,
  generateMusic,
  generateSpeech,
  getMediaJob,
  startVideo,
} from "@/lib/platform/media";
import { mediaDoorFindings } from "../../scripts/support/lab-extensions.mjs";

/**
 * Video jobs, text to speech and music through the media door
 * (platform-api docs/API.md "Media door"; docs/FRAME.md 7c, check 35q).
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const noSleep = async () => undefined;

type Call = { url: string; init?: RequestInit };
function door(answer: (url: string, n: number) => Response) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer(url, calls.length);
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}
const okJson = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data }), { status });
const failJson = (status: number, code: string) =>
  new Response(JSON.stringify({ success: false, error: { code, message: code } }), { status });
const bodyOf = (c: Call) => JSON.parse(String(c.init?.body)) as Record<string, unknown>;

const base = { organisationId: ORG, action: "clip", choice: { level: "workhorse" as const } };
const jobData = { id: JOB, status: "running", model: "m", durationSeconds: 4, mimeType: null, bytes: null, error: null, download: null, callerKey: "row-1", ledgerId: null, usage: null };

beforeEach(() => {
  vi.stubEnv("PLATFORM_API_URL", "https://door.test");
  vi.stubEnv("PLATFORM_API_KEY", "k");
});
afterEach(() => vi.unstubAllEnvs());

describe("startVideo", () => {
  it("posts useCase video, the level and the caller key; never a model id of the Lab", async () => {
    const { calls, fetchImpl } = door(() => okJson({ job: jobData, estimate: { costUsd: 0.3 } }, 202));
    const out = await startVideo({ ...base, prompt: "A boat", durationSeconds: 6, aspectRatio: "9:16", resolution: "720p", callerKey: "row-1" }, fetchImpl);
    expect(calls[0].url).toBe("https://door.test/api/media/video");
    expect(bodyOf(calls[0])).toMatchObject({ organisationId: ORG, useCase: "video", level: "workhorse", prompt: "A boat", durationSeconds: 6, aspectRatio: "9:16", resolution: "720p", callerKey: "row-1" });
    expect(bodyOf(calls[0])).not.toHaveProperty("model");
    expect(out).toMatchObject({ ok: true, reused: false, job: { id: JOB, status: "running", callerKey: "row-1" } });
  });

  it("reports a reused job (same caller key)", async () => {
    const { fetchImpl } = door(() => okJson({ job: { ...jobData, status: "done" }, reused: true }));
    expect(await startVideo({ ...base, prompt: "x", callerKey: "row-1" }, fetchImpl)).toMatchObject({ ok: true, reused: true, job: { status: "done" } });
  });

  it("never retries by itself: a 503 or 500 may already have cost money", async () => {
    const { calls, fetchImpl } = door(() => failJson(503, "MEDIA_NOT_MIGRATED"));
    const out = await startVideo({ ...base, prompt: "x", callerKey: "row-1" }, fetchImpl, { sleep: noSleep });
    expect(out).toMatchObject({ ok: false, status: 503, code: "MEDIA_NOT_MIGRATED" });
    expect(calls).toHaveLength(1);
  });

  it("waits for a busy door (QUOTA_BUSY, nothing ran) and asks again with the same caller key (card #498)", async () => {
    const busy = () =>
      new Response(JSON.stringify({ success: false, error: { code: "QUOTA_BUSY", message: "busy", details: { retryAfterSeconds: 5 } } }), { status: 503 });
    const { calls, fetchImpl } = door((_url, n) => (n === 1 ? busy() : okJson({ job: jobData, estimate: { costUsd: 0.3 } }, 202)));
    const waits: number[] = [];
    const out = await startVideo({ ...base, prompt: "x", callerKey: "row-1" }, fetchImpl, { sleep: async (ms) => void waits.push(ms) });
    expect(out).toMatchObject({ ok: true, reused: false, job: { id: JOB } });
    expect(calls.map((c) => bodyOf(c).callerKey)).toEqual(["row-1", "row-1"]);
    expect(waits).toEqual([5000]);
  });

  it("refuses bad input without a call", async () => {
    const { calls, fetchImpl } = door(() => okJson({}));
    for (const bad of [
      { prompt: "", callerKey: "a" },
      { prompt: "x".repeat(2001), callerKey: "a" },
      { prompt: "x", callerKey: "" },
      { prompt: "x", callerKey: "-starts-badly" },
      { prompt: "x", callerKey: "has space" },
      { prompt: "x", callerKey: "a".repeat(101) },
      { prompt: "x", callerKey: "a", durationSeconds: 2 },
      { prompt: "x", callerKey: "a", durationSeconds: 4.5 },
      { prompt: "x", callerKey: "a", aspectRatio: "1:1" },
      { prompt: "x", callerKey: "a", resolution: "8k" },
    ]) {
      expect(await startVideo({ ...base, ...(bad as { prompt: string; callerKey: string }) }, fetchImpl)).toMatchObject({ ok: false, code: "VALIDATION" });
    }
    expect(calls).toHaveLength(0);
  });

  it("answers DOOR_NOT_CONFIGURED as a result", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    const { calls, fetchImpl } = door(() => okJson({}));
    expect(await startVideo({ ...base, prompt: "x", callerKey: "a" }, fetchImpl)).toMatchObject({ ok: false, code: "DOOR_NOT_CONFIGURED" });
    expect(calls).toHaveLength(0);
  });
});

describe("video job status, lookup and download", () => {
  it("reads a job by id", async () => {
    const { calls, fetchImpl } = door(() => okJson({ job: { ...jobData, status: "done", download: `/api/media/jobs/${JOB}/download`, usage: { unit: "video_second", quantity: 4, costUsd: 0.3 } } }));
    const out = await getMediaJob(JOB, fetchImpl);
    expect(calls[0].url).toBe(`https://door.test/api/media/jobs/${JOB}`);
    expect(calls[0].init?.method).toBe("GET");
    expect((calls[0].init?.headers as Record<string, string>)["X-API-Key"]).toBe("k");
    expect(out).toMatchObject({ ok: true, job: { id: JOB, status: "done" } });
  });

  it("never puts a foreign id into the path", async () => {
    const { calls, fetchImpl } = door(() => okJson({}));
    expect(await getMediaJob("../llm/complete", fetchImpl)).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(await downloadMediaJob("x/../../y", fetchImpl)).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(calls).toHaveLength(0);
  });

  it("finds the latest job under the caller key", async () => {
    const { calls, fetchImpl } = door(() => okJson({ job: jobData }));
    const out = await findVideoJob({ organisationId: ORG, callerKey: "row-1" }, fetchImpl);
    expect(calls[0].url).toBe(`https://door.test/api/media/jobs?organisationId=${ORG}&callerKey=row-1`);
    expect(out).toMatchObject({ ok: true, job: { id: JOB } });
  });

  it("a missing job is a typed result", async () => {
    const { fetchImpl } = door(() => failJson(404, "JOB_UNKNOWN"));
    expect(await findVideoJob({ organisationId: ORG, callerKey: "row-1" }, fetchImpl)).toMatchObject({ ok: false, status: 404, code: "JOB_UNKNOWN" });
  });

  it("downloads the finished video as a stream", async () => {
    const { calls, fetchImpl } = door(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "3" } }));
    const out = await downloadMediaJob(JOB, fetchImpl);
    expect(calls[0].url).toBe(`https://door.test/api/media/jobs/${JOB}/download`);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.mimeType).toBe("video/mp4");
    expect(out.bytes).toBe(3);
    expect(new Uint8Array(await new Response(out.body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("a job that is not ready is JOB_NOT_READY, a network error is NETWORK", async () => {
    const notReady = door(() => failJson(409, "JOB_NOT_READY"));
    expect(await downloadMediaJob(JOB, notReady.fetchImpl)).toMatchObject({ ok: false, status: 409, code: "JOB_NOT_READY" });
    const broken = vi.fn(async () => {
      throw new Error("socket");
    }) as unknown as typeof fetch;
    expect(await getMediaJob(JOB, broken)).toMatchObject({ ok: false, status: 0, code: "NETWORK" });
  });
});

describe("text to speech and music", () => {
  it("speech: useCase tts, text and voice; audio comes back as bytes", async () => {
    const { calls, fetchImpl } = door(() => okJson({ model: "m", provider: "p", artefacts: [{ mimeType: "audio/wav", base64: Buffer.from("RIFF").toString("base64") }], usage: { unit: "output_token", quantity: 10, costUsd: 0.01 } }));
    const out = await generateSpeech({ ...base, text: "Hello", voice: "Kore" }, fetchImpl);
    expect(calls[0].url).toBe("https://door.test/api/media/tts");
    expect(bodyOf(calls[0])).toMatchObject({ useCase: "tts", level: "workhorse", text: "Hello", voice: "Kore" });
    expect(out.ok && out.audio[0].data.toString()).toBe("RIFF");
  });

  it("music: useCase music, prompt; audio and the lyrics text", async () => {
    const { calls, fetchImpl } = door(() => okJson({ model: "m", provider: "p", text: "Verse", artefacts: [{ mimeType: "audio/mpeg", base64: "AAEC" }], usage: {} }));
    const out = await generateMusic({ ...base, prompt: "calm piano" }, fetchImpl);
    expect(calls[0].url).toBe("https://door.test/api/media/music");
    expect(bodyOf(calls[0])).toMatchObject({ useCase: "music", prompt: "calm piano" });
    expect(out).toMatchObject({ ok: true, text: "Verse" });
    expect(out.ok && out.audio[0].mimeType).toBe("audio/mpeg");
  });

  it("refuses empty or too long input without a call", async () => {
    const { calls, fetchImpl } = door(() => okJson({}));
    expect(await generateSpeech({ ...base, text: " " }, fetchImpl)).toMatchObject({ code: "VALIDATION" });
    expect(await generateSpeech({ ...base, text: "x".repeat(5001) }, fetchImpl)).toMatchObject({ code: "VALIDATION" });
    expect(await generateMusic({ ...base, prompt: "x".repeat(2001) }, fetchImpl)).toMatchObject({ code: "VALIDATION" });
    expect(calls).toHaveLength(0);
  });

  it("a refusal of the door is a typed result", async () => {
    const { fetchImpl } = door(() => failJson(429, "QUOTA_EXCEEDED"));
    expect(await generateMusic({ ...base, prompt: "x" }, fetchImpl, { sleep: noSleep })).toMatchObject({ ok: false, code: "QUOTA_EXCEEDED" });
  });
});

describe("check 35q: media routes only from src/lib/platform/media.ts", () => {
  it("passes the frame file", () => {
    expect(mediaDoorFindings([{ rel: "src/lib/platform/media.ts", text: 'const p = "/api/media/video";' }])).toEqual([]);
  });
  it("fails a Lab's own video call, also from another platform file", () => {
    const own = mediaDoorFindings([
      { rel: "src/lib/ai/media-client.ts", text: "await fetch(`${base}/api/media/jobs/${id}`);" },
      { rel: "src/lib/platform/video.ts", text: 'const p = "/api/media/video";' },
    ]);
    expect(own).toHaveLength(2);
    expect(own[0]).toMatch(/media-client.ts: .*media\.ts.*35q/);
  });
  it("fails the split-string form", () => {
    expect(mediaDoorFindings([{ rel: "src/lib/ai/x.ts", text: 'const p = "/api/" + "media/jobs";' }])).toHaveLength(1);
    expect(mediaDoorFindings([{ rel: "src/lib/ai/x.ts", text: "const p = '/api' + '/media/video';" }])).toHaveLength(1);
  });
  it("ignores a comment that names the path", () => {
    expect(mediaDoorFindings([{ rel: "src/server/jobs/contract-edges.ts", text: "// `/api/media` itself has no GET (404).\nconst a = 1;" }])).toEqual([]);
  });
});

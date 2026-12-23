import "server-only";

import { readDoorConfig } from "@/lib/platform/door";
import { type DoorAnswer, type DoorFailure, type LlmLevel, postDoor, purposeFor, safeNumber } from "@/lib/platform/llm";

/**
 * The media door of the platform: `POST /api/media/image`, `/stt`, `/tts`,
 * `/music` and the video jobs (`POST /api/media/video`, `GET /api/media/jobs`,
 * `/jobs/:id`, `/jobs/:id/download`). The one file that names these routes
 * (docs/FRAME.md 7c, check 35q).
 *
 * Same key, envelope and retry rule as the AI door (`llm.ts`): the Lab's
 * service key, retry only on 429/503, never after a timeout (an image or a
 * transcription may already have been generated and billed). The platform
 * picks the model for the use case (`image`, `stt`) and the level, or honours
 * a model the CUSTOMER chose by name; it checks the organisation's allow
 * list and quotas and books the ledger row before it answers. Purposes are
 * `<LAB_KEY>.<action>` (`purposeFor`), stable forever.
 *
 * Contract: platform-api `src/media/choose.js` (input checks) and
 * `src/media/run.js`. A missing door is a result (`DOOR_NOT_CONFIGURED`),
 * never a throw.
 */

/** Either the platform chooses (by level) or the customer named a model. */
export type MediaModelChoice = { level: LlmLevel } | { model: string; fallback?: "auto" | "none" };

/**
 * Image quality the door accepts (`quality`, platform-api
 * `src/media/choose.js`); used by OpenAI models, the door's default is
 * `medium`. Booked like every image call; the platform prices the result.
 */
export const MEDIA_IMAGE_QUALITIES = ["low", "medium", "high"] as const;
export type MediaImageQuality = (typeof MEDIA_IMAGE_QUALITIES)[number];

/** The door's limit for image prompts. */
export const MEDIA_IMAGE_PROMPT_MAX = 4000;

const TIMEOUT_MS = 180_000;

interface MediaRequestBase {
  organisationId: string;
  /** The action part; the Lab key is prefixed automatically. */
  action: string;
  choice: MediaModelChoice;
  /** The acting person, for the ledger. Omit for worker calls. */
  userId?: string;
  metadata?: Record<string, string>;
}

export interface MediaImageRequest extends MediaRequestBase {
  prompt: string;
  /** Google models, for example "4:5". */
  aspectRatio?: string;
  /** OpenAI models, for example "1024x1536". */
  size?: string;
  /** OpenAI models: `low`, `medium` or `high`. Without it the door's default (`medium`) applies. */
  quality?: MediaImageQuality;
  /** Reference or input images (a style template, the image being edited). */
  images?: { mimeType: string; data: Buffer }[];
}

export interface MediaSttRequest extends MediaRequestBase {
  audio: Buffer;
  /** `audio/<type>`; the platform assumes `audio/wav` without it. */
  mimeType?: string;
  /** Two-letter language code. */
  language?: string;
}

export interface MediaUsage {
  unit: string | null;
  quantity: number;
  /** Null when the platform could not price the call (for example missing audio seconds). */
  costUsd: number | null;
  inputTokens: number;
  outputTokens: number;
}

interface MediaSuccessBase {
  ok: true;
  model: string;
  provider: string;
  ledgerId: string | null;
  requestId: string | null;
  usage: MediaUsage;
}

export type MediaImageResult = (MediaSuccessBase & { images: { mimeType: string; data: Buffer }[] }) | DoorFailure;
export type MediaSttResult = (MediaSuccessBase & { text: string; language: string | null }) | DoorFailure;

function invalid(message: string): DoorFailure {
  return { ok: false, status: 0, code: "VALIDATION", message };
}

type MediaUseCase = "image" | "stt" | "tts" | "music" | "video";

function choiceBody(useCase: MediaUseCase, choice: MediaModelChoice): Record<string, unknown> {
  if ("model" in choice) return { model: choice.model, fallback: choice.fallback ?? "none" };
  return { useCase, level: choice.level };
}

function base(request: MediaRequestBase): Record<string, unknown> {
  return {
    organisationId: request.organisationId,
    purpose: purposeFor(request.action),
    ...(request.userId ? { userId: request.userId } : {}),
    ...(request.metadata ? { metadata: request.metadata } : {}),
  };
}

function readUsage(data: Record<string, unknown>): MediaUsage {
  const u = (data.usage ?? {}) as Record<string, unknown>;
  const costUsd =
    typeof u.costUsd === "number" && Number.isFinite(u.costUsd)
      ? Math.max(0, u.costUsd)
      : typeof u.costCents === "number" && Number.isFinite(u.costCents)
        ? Math.max(0, u.costCents) / 100
        : null;
  return {
    unit: typeof u.unit === "string" ? u.unit : null,
    quantity: safeNumber(u.quantity),
    costUsd,
    inputTokens: safeNumber(u.inputTokens),
    outputTokens: safeNumber(u.outputTokens),
  };
}

function readBase(data: Record<string, unknown>): MediaSuccessBase {
  return {
    ok: true,
    model: String(data.model ?? ""),
    provider: String(data.provider ?? ""),
    ledgerId: data.ledgerId === null || data.ledgerId === undefined ? null : String(data.ledgerId),
    requestId: typeof data.requestId === "string" ? data.requestId : null,
    usage: readUsage(data),
  };
}

/** Generates images through the media door. */
export async function generateImage(
  request: MediaImageRequest,
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<MediaImageResult> {
  if (request.prompt.trim() === "") return invalid("The image prompt is empty.");
  if (request.prompt.length > MEDIA_IMAGE_PROMPT_MAX) {
    return invalid(`The image prompt exceeds ${MEDIA_IMAGE_PROMPT_MAX} characters.`);
  }
  if (request.aspectRatio !== undefined && !/^\d{1,2}:\d{1,2}$/.test(request.aspectRatio)) {
    return invalid("aspectRatio must look like 16:9.");
  }
  if (request.size !== undefined && !/^\d{3,4}x\d{3,4}$/.test(request.size)) {
    return invalid("size must look like 1024x1024.");
  }
  if (request.quality !== undefined && !(MEDIA_IMAGE_QUALITIES as readonly string[]).includes(request.quality)) {
    return invalid("quality must be low, medium or high.");
  }
  const answer = await postDoor(
    "/api/media/image",
    {
      ...base(request),
      ...choiceBody("image", request.choice),
      prompt: request.prompt,
      ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
      ...(request.size ? { size: request.size } : {}),
      ...(request.quality ? { quality: request.quality } : {}),
      ...(request.images?.length
        ? { images: request.images.map((i) => ({ mimeType: i.mimeType, base64: i.data.toString("base64") })) }
        : {}),
    },
    fetchImpl,
    { timeoutMs: TIMEOUT_MS, sleep: options.sleep },
  );
  if (!answer.ok) return answer;
  const artefacts = Array.isArray(answer.data.artefacts) ? answer.data.artefacts : [];
  const images = artefacts
    .map((a) => a as { mimeType?: unknown; base64?: unknown })
    .filter((a) => typeof a.base64 === "string" && a.base64.length > 0)
    .map((a) => ({
      mimeType: typeof a.mimeType === "string" ? a.mimeType : "image/png",
      data: Buffer.from(a.base64 as string, "base64"),
    }));
  return { ...readBase(answer.data), images };
}

/** Transcribes audio through the media door (speech to text). */
export async function transcribe(
  request: MediaSttRequest,
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<MediaSttResult> {
  if (request.audio.length === 0) return invalid("The audio is empty.");
  if (request.mimeType !== undefined && !/^audio\/[a-z0-9.+-]+$/i.test(request.mimeType)) {
    return invalid("mimeType must be audio/<type>.");
  }
  if (request.language !== undefined && !/^[a-z]{2}$/i.test(request.language)) {
    return invalid("language must be a two-letter code.");
  }
  const answer = await postDoor(
    "/api/media/stt",
    {
      ...base(request),
      ...choiceBody("stt", request.choice),
      audio: request.audio.toString("base64"),
      ...(request.mimeType ? { mimeType: request.mimeType } : {}),
      ...(request.language ? { language: request.language } : {}),
    },
    fetchImpl,
    { timeoutMs: TIMEOUT_MS, sleep: options.sleep },
  );
  if (!answer.ok) return answer;
  return {
    ...readBase(answer.data),
    text: typeof answer.data.text === "string" ? answer.data.text : "",
    language: typeof answer.data.language === "string" ? answer.data.language : null,
  };
}

// ---------------------------------------------------------------------------
// Text to speech and music (synchronous, like image).

/** The door's limits (platform-api docs/API.md, "Media door"). */
export const MEDIA_TTS_TEXT_MAX = 5000;
export const MEDIA_MUSIC_PROMPT_MAX = 2000;
export const MEDIA_VIDEO_PROMPT_MAX = 2000;

export interface MediaSpeechRequest extends MediaRequestBase {
  text: string;
  /** A voice name of the platform's speech model; the platform's default without it. */
  voice?: string;
}

export interface MediaMusicRequest extends MediaRequestBase {
  prompt: string;
}

type Audio = { mimeType: string; data: Buffer };
export type MediaSpeechResult = (MediaSuccessBase & { audio: Audio[] }) | DoorFailure;
export type MediaMusicResult = (MediaSuccessBase & { audio: Audio[]; text: string }) | DoorFailure;

function readArtefacts(data: Record<string, unknown>, fallbackType: string): Audio[] {
  const artefacts = Array.isArray(data.artefacts) ? data.artefacts : [];
  return artefacts
    .map((a) => a as { mimeType?: unknown; base64?: unknown })
    .filter((a) => typeof a.base64 === "string" && a.base64.length > 0)
    .map((a) => ({
      mimeType: typeof a.mimeType === "string" ? a.mimeType : fallbackType,
      data: Buffer.from(a.base64 as string, "base64"),
    }));
}

/** Text to speech through the media door. */
export async function generateSpeech(
  request: MediaSpeechRequest,
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<MediaSpeechResult> {
  if (request.text.trim() === "") return invalid("The text is empty.");
  if (request.text.length > MEDIA_TTS_TEXT_MAX) return invalid(`The text exceeds ${MEDIA_TTS_TEXT_MAX} characters.`);
  if (request.voice !== undefined && !/^[A-Za-z][\w-]{0,63}$/.test(request.voice)) {
    return invalid("voice must be a plain voice name.");
  }
  const answer = await postDoor(
    "/api/media/tts",
    {
      ...base(request),
      ...choiceBody("tts", request.choice),
      text: request.text,
      ...(request.voice ? { voice: request.voice } : {}),
    },
    fetchImpl,
    { timeoutMs: TIMEOUT_MS, sleep: options.sleep },
  );
  if (!answer.ok) return answer;
  return { ...readBase(answer.data), audio: readArtefacts(answer.data, "audio/wav") };
}

/** Music through the media door; `text` is the lyrics or structure the model returned. */
export async function generateMusic(
  request: MediaMusicRequest,
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<MediaMusicResult> {
  if (request.prompt.trim() === "") return invalid("The music prompt is empty.");
  if (request.prompt.length > MEDIA_MUSIC_PROMPT_MAX) {
    return invalid(`The music prompt exceeds ${MEDIA_MUSIC_PROMPT_MAX} characters.`);
  }
  const answer = await postDoor(
    "/api/media/music",
    { ...base(request), ...choiceBody("music", request.choice), prompt: request.prompt },
    fetchImpl,
    { timeoutMs: TIMEOUT_MS, sleep: options.sleep },
  );
  if (!answer.ok) return answer;
  return {
    ...readBase(answer.data),
    audio: readArtefacts(answer.data, "audio/mpeg"),
    text: typeof answer.data.text === "string" ? answer.data.text : "",
  };
}

// ---------------------------------------------------------------------------
// Video jobs (asynchronous): start, status, lookup by caller key, download.

/**
 * The caller's own key for a video job (its idempotency key, the door's
 * `callerKey`): 1 to 100 characters, letters, digits and `. _ : -`, starting
 * with a letter or digit. Use a row id, never free text.
 */
export const MEDIA_CALLER_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MEDIA_VIDEO_RESOLUTIONS = ["720p", "360p", "1080p", "4k"] as const;

export interface MediaVideoRequest extends MediaRequestBase {
  prompt: string;
  /** Required: the same key again answers the job that runs or ran; nothing is billed twice. */
  callerKey: string;
  /** Whole seconds, 3 to 15; the platform's default (4) without it. */
  durationSeconds?: number;
  aspectRatio?: "16:9" | "9:16";
  resolution?: (typeof MEDIA_VIDEO_RESOLUTIONS)[number];
}

export interface MediaJob {
  id: string;
  status: "running" | "done" | "failed";
  model: string | null;
  durationSeconds: number | null;
  mimeType: string | null;
  bytes: number | null;
  error: string | null;
  callerKey: string | null;
  ledgerId: string | null;
  /** Null until the job is booked. For the Lab's own logic, never shown to a customer (section 9). */
  usage: MediaUsage | null;
}

export type MediaVideoStartResult = { ok: true; job: MediaJob; reused: boolean } | DoorFailure;
export type MediaJobResult = { ok: true; job: MediaJob } | DoorFailure;
export type MediaDownloadResult =
  | { ok: true; mimeType: string; bytes: number | null; body: ReadableStream<Uint8Array> }
  | DoorFailure;

const JOB_TIMEOUT_MS = 15_000;
const VIDEO_START_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;

function toJob(value: unknown): MediaJob | null {
  if (!value || typeof value !== "object") return null;
  const j = value as Record<string, unknown>;
  if (typeof j.id !== "string" || !JOB_ID.test(j.id)) return null;
  const status = j.status === "done" || j.status === "failed" ? j.status : "running";
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    id: j.id,
    status,
    model: str(j.model),
    durationSeconds: num(j.durationSeconds),
    mimeType: str(j.mimeType),
    bytes: num(j.bytes),
    error: str(j.error),
    callerKey: str(j.callerKey),
    ledgerId: j.ledgerId === null || j.ledgerId === undefined ? null : String(j.ledgerId),
    usage: j.usage && typeof j.usage === "object" ? readUsage({ usage: j.usage }) : null,
  };
}

function jobAnswer(answer: DoorAnswer): MediaJobResult {
  if (!answer.ok) return answer;
  const job = toJob(answer.data.job);
  return job
    ? { ok: true, job }
    : { ok: false, status: 200, code: "BAD_RESPONSE", message: "The door answered without a job." };
}

/** One GET of the media door: the Lab key, no retry (the caller polls). */
async function getDoor(
  path: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: true; res: Response } | DoorFailure> {
  const config = readDoorConfig();
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  try {
    const res = await fetchImpl(`${config.baseUrl}${path}`, {
      method: "GET",
      headers: { "X-API-Key": config.apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: true, res };
  } catch (error) {
    return { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
  }
}

async function readEnvelope(res: Response): Promise<DoorAnswer> {
  const envelope = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }
    | null;
  if (res.ok && envelope?.success === true && envelope.data && typeof envelope.data === "object") {
    return { ok: true, data: envelope.data };
  }
  return {
    ok: false,
    status: res.status,
    code: envelope?.error?.code ?? (res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}`),
    message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
  };
}

/**
 * Starts a video job. Never repeated automatically: a 500 or 503 may already
 * have cost money. The one exception is `503 QUOTA_BUSY`, which the door
 * answers before anything runs: `postDoor` waits and asks again with the same
 * caller key (card #498). After a timeout or an error, ask `findVideoJob` with the
 * same caller key, or start again with the SAME key (the door then answers
 * the existing job, `reused: true`).
 */
export async function startVideo(
  request: MediaVideoRequest,
  fetchImpl: typeof fetch = fetch,
  options: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<MediaVideoStartResult> {
  if (request.prompt.trim() === "") return invalid("The video prompt is empty.");
  if (request.prompt.length > MEDIA_VIDEO_PROMPT_MAX) {
    return invalid(`The video prompt exceeds ${MEDIA_VIDEO_PROMPT_MAX} characters.`);
  }
  if (!MEDIA_CALLER_KEY.test(request.callerKey)) {
    return invalid("callerKey must be 1 to 100 letters, digits or . _ : - (a row id).");
  }
  const d = request.durationSeconds;
  if (d !== undefined && !(Number.isInteger(d) && d >= 3 && d <= 15)) {
    return invalid("durationSeconds must be a whole number from 3 to 15.");
  }
  if (request.aspectRatio !== undefined && request.aspectRatio !== "16:9" && request.aspectRatio !== "9:16") {
    return invalid("aspectRatio must be 16:9 or 9:16.");
  }
  if (
    request.resolution !== undefined &&
    !(MEDIA_VIDEO_RESOLUTIONS as readonly string[]).includes(request.resolution)
  ) {
    return invalid(`resolution must be one of ${MEDIA_VIDEO_RESOLUTIONS.join(", ")}.`);
  }
  const answer = await postDoor(
    "/api/media/video",
    {
      ...base(request),
      ...choiceBody("video", request.choice),
      prompt: request.prompt,
      callerKey: request.callerKey,
      ...(d !== undefined ? { durationSeconds: d } : {}),
      ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
      ...(request.resolution ? { resolution: request.resolution } : {}),
    },
    fetchImpl,
    { timeoutMs: VIDEO_START_TIMEOUT_MS, noRetry: true, sleep: options.sleep },
  );
  const job = jobAnswer(answer);
  if (!job.ok) return job;
  return { ...job, reused: answer.ok && answer.data.reused === true };
}

/** The job's state (only jobs this Lab started; `404 JOB_UNKNOWN` otherwise). */
export async function getMediaJob(jobId: string, fetchImpl: typeof fetch = fetch): Promise<MediaJobResult> {
  if (!JOB_ID.test(jobId)) return invalid("The job id is not a job id.");
  const got = await getDoor(`/api/media/jobs/${jobId}`, fetchImpl, JOB_TIMEOUT_MS);
  if (!got.ok) return got;
  return jobAnswer(await readEnvelope(got.res));
}

/** The latest job this Lab started for the organisation under the caller key. */
export async function findVideoJob(
  query: { organisationId: string; callerKey: string },
  fetchImpl: typeof fetch = fetch,
): Promise<MediaJobResult> {
  if (!MEDIA_CALLER_KEY.test(query.callerKey)) return invalid("callerKey must be 1 to 100 letters, digits or . _ : -.");
  const qs = `organisationId=${encodeURIComponent(query.organisationId)}&callerKey=${encodeURIComponent(query.callerKey)}`;
  const got = await getDoor(`/api/media/jobs?${qs}`, fetchImpl, JOB_TIMEOUT_MS);
  if (!got.ok) return got;
  return jobAnswer(await readEnvelope(got.res));
}

/** The finished video, streamed (`409 JOB_NOT_READY` before it is done). */
export async function downloadMediaJob(jobId: string, fetchImpl: typeof fetch = fetch): Promise<MediaDownloadResult> {
  if (!JOB_ID.test(jobId)) return invalid("The job id is not a job id.");
  const got = await getDoor(`/api/media/jobs/${jobId}/download`, fetchImpl, DOWNLOAD_TIMEOUT_MS);
  if (!got.ok) return got;
  const { res } = got;
  if (!res.ok || !res.body) {
    const failure = await readEnvelope(res);
    return failure.ok
      ? { ok: false, status: res.status, code: "BAD_RESPONSE", message: "The door answered without a video." }
      : failure;
  }
  const length = res.headers.get("content-length");
  const bytes = length !== null && /^\d+$/.test(length) ? Number(length) : null;
  return { ok: true, mimeType: res.headers.get("content-type") ?? "video/mp4", bytes, body: res.body };
}

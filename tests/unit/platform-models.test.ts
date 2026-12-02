import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The model catalogue (docs/FRAME.md 7c, check 35p): one frame reader,
 * listModels in src/lib/platform/models.ts, on GET /api/llm/models, and one
 * Lab-owned table for old model names (src/lib/model-aliases.ts).
 */

vi.mock("server-only", () => ({}));

import { listModels, resolveCatalogueModel } from "@/lib/platform/models";
import { modelCatalogueFindings } from "../../scripts/support/lab-extensions.mjs";

const CATALOGUE = {
  models: [
    { id: "model-a", provider: "p1", aliases: ["model-a-old"], allowed: true },
    { id: "model-b", provider: "p2", allowed: false, reason: "MODEL_NOT_ALLOWED" },
    { provider: "no-id" },
  ],
  mediaModels: [{ id: "image-1", kind: "image" }],
};

beforeEach(() => {
  vi.stubEnv("PLATFORM_API_URL", "https://door.test");
  vi.stubEnv("PLATFORM_API_KEY", "k");
});
afterEach(() => vi.unstubAllEnvs());

describe("listModels", () => {
  it("reads the catalogue with the Lab key and the organisation", async () => {
    const fetchImpl = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ success: true, data: CATALOGUE }), { status: 200 }));
    const out = await listModels({ organisationId: "o 1" }, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://door.test/api/llm/models?organisationId=o%201");
    expect(fetchImpl.mock.calls[0][1]?.method).toBe("GET");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(out.models[1]).toMatchObject({ allowed: false, reason: "MODEL_NOT_ALLOWED" });
    expect(out.mediaModels.map((m) => m.id)).toEqual(["image-1"]);
  });

  it("is a failure result, never an empty catalogue, when the door fails", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 502 }));
    const out = await listModels({}, fetchImpl as unknown as typeof fetch);
    expect(out).toMatchObject({ ok: false, status: 502 });
  });

  it("does not call without a door", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    const fetchImpl = vi.fn();
    const out = await listModels({}, fetchImpl as unknown as typeof fetch);
    expect(out).toMatchObject({ ok: false, code: "DOOR_NOT_CONFIGURED" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("resolveCatalogueModel", () => {
  const models = [
    { id: "model-a", provider: "p1", aliases: ["model-a-old"] },
    { id: "model-b", provider: "p2", aliases: [] },
  ];
  it("keeps a catalogue id, follows the platform's aliases and the Lab table", () => {
    expect(resolveCatalogueModel("MODEL-A", models)).toBe("model-a");
    expect(resolveCatalogueModel("model-a-old", models)).toBe("model-a");
    expect(resolveCatalogueModel("legacy-b", models, { "legacy-b": "model-b" })).toBe("model-b");
  });
  it("never sends a guessed id", () => {
    expect(resolveCatalogueModel("unknown", models)).toBeNull();
    expect(resolveCatalogueModel("legacy-x", models, { "legacy-x": "not-in-catalogue" })).toBeNull();
  });
});

describe("check 35p: one model catalogue reader", () => {
  it("passes the frame file", () => {
    const text = 'const p = "/api/llm/models";';
    expect(modelCatalogueFindings([{ rel: "src/lib/platform/models.ts", text }])).toEqual([]);
  });
  it("fails a Lab's own catalogue call", () => {
    const out = modelCatalogueFindings([
      { rel: "src/lib/platform/model-map.ts", text: "await fetch(`${base}/api/llm/models`);" },
    ]);
    expect(out[0]).toMatch(/model-map.ts: .*listModels.*35p/);
  });
});

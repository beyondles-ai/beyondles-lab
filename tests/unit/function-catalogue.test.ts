import { afterEach, describe, expect, it, vi } from "vitest";

import { GET as catalogueRoute } from "@/app/api/v1/functions.json/route";
import { parseFunctionCatalogue } from "@/lib/doors/catalogue";
import { startCataloguePublisher } from "@/lib/platform/function-catalogue";
import { functionCatalogue } from "@/server/function-catalogue";

/**
 * The function catalogue (card #495): served at GET /api/v1/functions.json
 * and pushed to the platform at start with the Lab's own service key.
 */

const PLATFORM = "https://api.platform.test";
const SERVICE_KEY = "examplelab-service-key";

type Call = { url: string; init: RequestInit };

function recordingFetch(
  answer: () => Response = () => new Response(null, { status: 204 }),
) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return answer();
    },
  ) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

const stops: (() => void)[] = [];
afterEach(() => {
  while (stops.length) stops.pop()?.();
  vi.unstubAllEnvs();
});

describe("GET /api/v1/functions.json", () => {
  it("answers the catalogue, public and cached for 5 minutes", async () => {
    const res = catalogueRoute();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    const body = (await res.json()) as unknown;
    const parsed = parseFunctionCatalogue(body);
    expect(parsed.ok).toBe(true);
    expect(body).toEqual(functionCatalogue());
  });

  it("carries no cost, price or rate field", async () => {
    const text = await catalogueRoute().text();
    expect(text).not.toMatch(
      /"(cost|costs|price|prices|euro|rate|rateLimit)"/i,
    );
  });
});

describe("the catalogue publisher", () => {
  it("PUTs the catalogue with the service key as X-API-Key and never follows a redirect", async () => {
    const { calls, fetchImpl } = recordingFetch();
    stops.push(
      startCataloguePublisher({
        env: { PLATFORM_API_URL: PLATFORM, PLATFORM_API_KEY: SERVICE_KEY },
        fetchImpl,
        log: () => undefined,
      }),
    );
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${PLATFORM}/api/registry/self/functions`);
    expect(calls[0].init.method).toBe("PUT");
    expect(calls[0].init.redirect).toBe("manual");
    expect((calls[0].init.headers as Record<string, string>)["X-API-Key"]).toBe(
      SERVICE_KEY,
    );
    const body = JSON.parse(String(calls[0].init.body)) as unknown;
    expect(parseFunctionCatalogue(body)).toMatchObject({ ok: true });
    expect(body).toMatchObject({
      catalogue: 1,
      product: "examplelab",
      name: "ExampleLab",
    });
  });

  it("does nothing without a platform door, with half a door, or during next build", async () => {
    for (const env of [
      {},
      { PLATFORM_API_URL: PLATFORM },
      { PLATFORM_API_KEY: SERVICE_KEY },
    ]) {
      const { calls, fetchImpl } = recordingFetch();
      stops.push(
        startCataloguePublisher({ env, fetchImpl, log: () => undefined }),
      );
      await settle();
      expect(calls, JSON.stringify(env)).toHaveLength(0);
    }
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    const { calls, fetchImpl } = recordingFetch();
    stops.push(
      startCataloguePublisher({
        env: { PLATFORM_API_URL: PLATFORM, PLATFORM_API_KEY: SERVICE_KEY },
        fetchImpl,
        log: () => undefined,
      }),
    );
    await settle();
    expect(calls).toHaveLength(0);
  });

  it("logs one line without the key when the platform refuses, and never throws", async () => {
    const lines: string[] = [];
    const { calls, fetchImpl } = recordingFetch(
      () => new Response("no", { status: 500 }),
    );
    stops.push(
      startCataloguePublisher({
        env: { PLATFORM_API_URL: PLATFORM, PLATFORM_API_KEY: SERVICE_KEY },
        fetchImpl,
        log: (line) => lines.push(line),
      }),
    );
    await settle();
    expect(calls).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[examplelab\] /);
    expect(lines[0]).not.toContain(SERVICE_KEY);
  });
});

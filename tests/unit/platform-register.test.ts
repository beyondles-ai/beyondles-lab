import { describe, expect, it, vi } from "vitest";

import { LAB_KEY, LAB_NAME } from "@/lib/lab";
import {
  registerInBackground,
  registerOnce,
  registrationBody,
} from "@/lib/platform/register";

/**
 * Self-registration at the platform registry: the Lab tells the platform on every start that it
 * exists, so it appears in the Suite without a manual migration. It must never block or break the
 * start, and it must do nothing without a platform door.
 */

const DOOR = {
  PLATFORM_API_URL: "https://api-staging.beyondles.ai",
  PLATFORM_API_KEY: "test-key-not-real",
};
const APP = { NEXT_PUBLIC_APP_URL: `https://${LAB_KEY}-staging.beyondles.ai/` };

/** Loopback by the platform's rule (platform-api `src/registry/local-addresses.js`), in the spellings `URL` accepts. */
const LOOPBACK = [
  "http://localhost:3390",
  "https://localhost",
  "http://LOCALHOST:3390",
  "http://localhost.:3390",
  "http://api.localhost:3390",
  "http://api.localhost.:3390",
  "http://127.0.0.1:3390",
  "https://127.0.0.2:3390",
  "http://127.255.255.254",
  "http://127.1:3390",
  "http://2130706433:3390",
  "http://[::1]:3390",
  "http://[0:0:0:0:0:0:0:1]:3390",
];

/** Platforms that do not count as local: on a server, or a name that only looks local. */
const SERVER_PLATFORMS = [
  "https://api-staging.beyondles.ai",
  "https://platform.beyondles.ai",
  "https://localhost.beyondles.ai",
  "http://localhost.evil.example",
  "http://10.0.0.5:3346",
  "http://0.0.0.0:3346",
  "http://[::ffff:127.0.0.1]:3346",
  "http://host.docker.internal:3346",
  "http://platform-api:3346",
];

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("registrationBody", () => {
  it("names the Lab, kind lab, with its own address and tool door", () => {
    expect(registrationBody(APP)).toEqual({
      name: LAB_NAME,
      kind: "lab",
      baseUrl: `https://${LAB_KEY}-staging.beyondles.ai`,
      toolDoorUrl: `https://${LAB_KEY}-staging.beyondles.ai/api/mcp`,
      toolDoorProtocol: "mcp",
    });
  });
  it("without an address only the name and kind", () => {
    expect(registrationBody({})).toEqual({ name: LAB_NAME, kind: "lab" });
    expect(registrationBody({ NEXT_PUBLIC_APP_URL: "not a url" })).toEqual({
      name: LAB_NAME,
      kind: "lab",
    });
  });
  it("leaves out addresses the platform would refuse", () => {
    for (const url of [
      `http://${LAB_KEY}.beyondles.ai`,
      "https://evil.example.com",
      "https://beyondles.ai.evil.com",
    ]) {
      expect(registrationBody({ NEXT_PUBLIC_APP_URL: url })).toEqual({
        name: LAB_NAME,
        kind: "lab",
      });
    }
  });
  it("sends a loopback address only to a platform that runs locally too", () => {
    for (const platform of LOOPBACK) {
      for (const app of LOOPBACK) {
        const { origin } = new URL(app);
        expect(
          registrationBody({
            PLATFORM_API_URL: platform,
            NEXT_PUBLIC_APP_URL: app,
          }),
        ).toEqual({
          name: LAB_NAME,
          kind: "lab",
          baseUrl: origin,
          toolDoorUrl: `${origin}/api/mcp`,
          toolDoorProtocol: "mcp",
        });
      }
    }
  });
  it("against a platform on a server a loopback address is left out (it would get a final 400, card #446)", () => {
    for (const platform of [...SERVER_PLATFORMS, undefined, "not a url"]) {
      for (const app of LOOPBACK) {
        expect([
          platform,
          app,
          registrationBody({
            PLATFORM_API_URL: platform,
            NEXT_PUBLIC_APP_URL: app,
          }),
        ]).toEqual([platform, app, { name: LAB_NAME, kind: "lab" }]);
      }
    }
  });
  it("a host that only looks local is not sent, a local platform would refuse it too", () => {
    for (const app of [
      "http://localhost.evil.example",
      "https://localhost.evil.example",
      "http://localhost.beyondles.ai",
      "http://notlocalhost:3390",
      "http://127.0.0.1.evil.example",
      "http://128.0.0.1:3390",
      "http://0.0.0.0:3390",
      "http://[::]:3390",
      "http://[::ffff:127.0.0.1]:3390",
      "http://10.0.0.5:3390",
      "http://host.docker.internal:3390",
      `http://${LAB_KEY}:3390`,
      "ftp://localhost",
    ]) {
      expect([
        app,
        registrationBody({
          PLATFORM_API_URL: "http://localhost:3346",
          NEXT_PUBLIC_APP_URL: app,
        }),
      ]).toEqual([app, { name: LAB_NAME, kind: "lab" }]);
    }
  });
  it("a Lab on https beyondles.ai sends exactly the same body, whatever the platform is", () => {
    for (const host of [
      `${LAB_KEY}.beyondles.ai`,
      `${LAB_KEY}-staging.beyondles.ai`,
      // A real name of ours, not a local one.
      "localhost.beyondles.ai",
      "beyondles.ai",
    ]) {
      for (const platform of [
        ...SERVER_PLATFORMS,
        ...LOOPBACK,
        undefined,
        "not a url",
      ]) {
        for (const app of [`https://${host}`, ` https://${host}/ `]) {
          expect(
            JSON.stringify(
              registrationBody({
                PLATFORM_API_URL: platform,
                NEXT_PUBLIC_APP_URL: app,
              }),
            ),
          ).toBe(
            `{"name":"${LAB_NAME}","kind":"lab","baseUrl":"https://${host}","toolDoorUrl":"https://${host}/api/mcp","toolDoorProtocol":"mcp"}`,
          );
        }
      }
    }
  });
  it("never carries a key, a protection flag or role labels", () => {
    const body = registrationBody(APP) as unknown as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "baseUrl",
      "kind",
      "name",
      "toolDoorProtocol",
      "toolDoorUrl",
    ]);
  });
});

describe("registerOnce", () => {
  it("does nothing without a platform door", async () => {
    const fetchImpl = vi.fn();
    expect(
      await registerOnce(fetchImpl as unknown as typeof fetch, APP),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts to /api/registry/self with the service key", async () => {
    const fetchImpl = vi.fn(async () =>
      reply(200, { success: true, data: { outcome: "registered" } }),
    );
    const result = await registerOnce(fetchImpl as unknown as typeof fetch, {
      ...DOOR,
      ...APP,
    });
    expect(result).toEqual({ ok: true, outcome: "registered" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api-staging.beyondles.ai/api/registry/self");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-API-Key"]).toBe(
      DOOR.PLATFORM_API_KEY,
    );
  });

  it("a Lab on localhost against api-staging registers by name only, so the platform accepts it", async () => {
    const fetchImpl = vi.fn(async () =>
      reply(200, { success: true, data: { outcome: "refreshed" } }),
    );
    const result = await registerOnce(fetchImpl as unknown as typeof fetch, {
      ...DOOR,
      NEXT_PUBLIC_APP_URL: "http://localhost:3390",
    });
    expect(result).toEqual({ ok: true, outcome: "refreshed" });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(init.body))).toEqual({
      name: LAB_NAME,
      kind: "lab",
    });
  });

  it("a 4xx is final, a 5xx and a network error may be retried", async () => {
    const env = { ...DOOR, ...APP };
    const conflict = await registerOnce(
      (async () =>
        reply(409, {
          success: false,
          error: { code: "PRODUCT_KIND_CONFLICT" },
        })) as unknown as typeof fetch,
      env,
    );
    expect(conflict).toEqual({
      ok: false,
      status: 409,
      code: "PRODUCT_KIND_CONFLICT",
      retry: false,
    });
    const down = await registerOnce(
      (async () => reply(503, {})) as unknown as typeof fetch,
      env,
    );
    expect(down).toMatchObject({ ok: false, status: 503, retry: true });
    const network = await registerOnce(
      (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      env,
    );
    expect(network).toMatchObject({ ok: false, code: "NETWORK", retry: true });
  });
});

describe("registerInBackground", () => {
  it("retries a platform that is still starting, then succeeds", async () => {
    const answers = [
      reply(503, {}),
      reply(200, { success: true, data: { outcome: "refreshed" } }),
    ];
    const fetchImpl = vi.fn(async () => answers.shift() as Response);
    const waits: number[] = [];
    const result = await registerInBackground(
      fetchImpl as unknown as typeof fetch,
      { ...DOOR, ...APP },
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(result).toEqual({ ok: true, outcome: "refreshed" });
    expect(waits).toHaveLength(1);
  });

  it("gives up after the last retry with one log line and never throws", async () => {
    const logs: string[] = [];
    const result = await registerInBackground(
      (async () => reply(503, {})) as unknown as typeof fetch,
      { ...DOOR, ...APP },
      async () => undefined,
      (line) => logs.push(line),
    );
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect(logs).toHaveLength(1);
  });

  it("retries 429, never throws when the fetch itself blows up synchronously", async () => {
    const answers = [
      reply(429, {}),
      reply(200, { success: true, data: { outcome: "registered" } }),
    ];
    const ok = await registerInBackground(
      (async () => answers.shift() as Response) as unknown as typeof fetch,
      { ...DOOR, ...APP },
      async () => undefined,
    );
    expect(ok).toEqual({ ok: true, outcome: "registered" });
    const logs: string[] = [];
    const boom = await registerInBackground(
      (() => {
        throw new Error("sync boom");
      }) as unknown as typeof fetch,
      { ...DOOR, ...APP },
      async () => undefined,
      (l) => logs.push(l),
    );
    expect(boom).toMatchObject({ ok: false, code: "NETWORK" });
    expect(logs[0]).toContain("NETWORK");
  });

  /** Start once with these settings; every line the start logs through `log`. */
  async function startLines(
    env: Record<string, string | undefined>,
    answers: Response[] = [],
  ): Promise<string[]> {
    const lines: string[] = [];
    await registerInBackground(
      (async () =>
        answers.shift() ??
        reply(200, {
          success: true,
          data: { outcome: "refreshed" },
        })) as unknown as typeof fetch,
      env,
      async () => undefined,
      (line) => lines.push(line),
    );
    return lines;
  }

  it("says once per start why an address is left out, not once per retry", async () => {
    const lines = await startLines(
      { ...DOOR, NEXT_PUBLIC_APP_URL: "http://localhost:3390" },
      [reply(503, {}), reply(503, {})],
    );
    expect(lines).toEqual([
      `[${LAB_KEY}] the platform registry gets no address and no tool door from this start: ` +
        "NEXT_PUBLIC_APP_URL (http://localhost:3390) is a loopback address and PLATFORM_API_URL is not.",
    ]);
    const [foreign] = await startLines({
      ...DOOR,
      NEXT_PUBLIC_APP_URL: `http://${LAB_KEY}.beyondles.ai`,
    });
    expect(foreign).toContain(
      `NEXT_PUBLIC_APP_URL (http://${LAB_KEY}.beyondles.ai) is neither https on beyondles.ai nor a loopback address.`,
    );
    for (const value of ["localhost:3390", "not a url"]) {
      const [line] = await startLines({ ...DOOR, NEXT_PUBLIC_APP_URL: value });
      expect(line).toContain("NEXT_PUBLIC_APP_URL is not an http(s) address.");
    }
  });

  it("the line about a left-out address holds no key, password, path or query", async () => {
    const lines = await startLines({
      ...DOOR,
      NEXT_PUBLIC_APP_URL: "http://dev:pass-word@localhost:3390/in?token=abc",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("(http://localhost:3390)");
    expect(lines[0]).not.toMatch(/dev:|pass-word|token|abc|\/in/);
    expect(lines[0]).not.toContain(DOOR.PLATFORM_API_KEY);
  });

  it("logs no such line when the address is sent, when there is none, or without a platform door", async () => {
    expect(await startLines({ ...DOOR, ...APP })).toEqual([]);
    expect(
      await startLines({
        ...DOOR,
        PLATFORM_API_URL: "http://localhost:3346",
        NEXT_PUBLIC_APP_URL: "http://localhost:3390",
      }),
    ).toEqual([]);
    expect(await startLines(DOOR)).toEqual([]);
    expect(
      await startLines({ NEXT_PUBLIC_APP_URL: "http://localhost:3390" }),
    ).toEqual([]);
  });

  it("does not retry a refusal", async () => {
    const fetchImpl = vi.fn(async () =>
      reply(403, { success: false, error: { code: "KEY_MAY_NOT_REGISTER" } }),
    );
    await registerInBackground(
      fetchImpl as unknown as typeof fetch,
      { ...DOOR, ...APP },
      async () => undefined,
      () => undefined,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

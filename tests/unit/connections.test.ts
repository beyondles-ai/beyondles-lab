import { afterEach, describe, expect, it, vi } from "vitest";

import {
  connections,
  connectionsAddressProblem,
  resetConnectionsForTests,
} from "@/lib/platform/connections";

/**
 * The address of Beyondles Connections and the client of this Lab for it
 * (src/lib/platform/connections.ts). The network is a fake `fetch` that plays
 * the platform's token door and Connections; everything between is the real
 * shared client and the real on-behalf token helper. Who may use what is the
 * matter of the shared client and of Connections, not of this file.
 */

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONNECTION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ENV = {
  CONNECTIONS_URL: "https://connections.test",
  PLATFORM_API_URL: "https://platform.test",
  PLATFORM_API_KEY: "lab-service-key",
  ON_BEHALF_ISSUER: "beyondles-platform:staging",
};

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};

function fakeNetwork() {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? (JSON.parse(String(init.body)) as unknown) : null,
      });
      const answer =
        url === "https://platform.test/api/on-behalf/token"
          ? {
              success: true,
              data: {
                token: "obo-token",
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
              },
            }
          : {
              connection: {
                id: CONNECTION,
                connector: "linkedin",
                status: "active",
                awaitsOwnerSignIn: false,
              },
              tools: [],
              instructions: "",
            };
      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  return calls;
}

afterEach(() => {
  resetConnectionsForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the client for Connections", () => {
  it("without an address there is no client and no error", () => {
    const warned = vi.spyOn(console, "warn");
    for (const CONNECTIONS_URL of ["", "   ", undefined])
      expect(connections({ ...ENV, CONNECTIONS_URL })).toBeNull();
    // Without the platform door no token can be had: nobody can tell either.
    expect(connections({ ...ENV, PLATFORM_API_KEY: "" })).toBeNull();
    expect(connections({ ...ENV, PLATFORM_API_URL: "" })).toBeNull();
    expect(warned).not.toHaveBeenCalled();
  });

  it("reads the setting of the server when nothing is handed in", () => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    expect(connections()).not.toBeNull();
    vi.stubEnv("CONNECTIONS_URL", "");
    expect(connections()).toBeNull();
  });

  it("builds one client per setting", () => {
    const first = connections(ENV);
    expect(first).not.toBeNull();
    expect(connections(ENV)).toBe(first);
    expect(
      connections({ ...ENV, CONNECTIONS_URL: "https://other.test" }),
    ).not.toBe(first);
  });

  it("a refused address gives no client, and says so once without repeating it", () => {
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const env = {
      ...ENV,
      CONNECTIONS_URL: "http://user:secret@connections.test",
    };
    expect(connections(env)).toBeNull();
    expect(connections(env)).toBeNull();
    expect(warned).toHaveBeenCalledTimes(1);
    const line = warned.mock.calls[0].join(" ");
    expect(line).toContain("CONNECTIONS_URL");
    expect(line).not.toContain("secret");
    expect(line).not.toContain("connections.test");
  });

  it("the token names the thing and never a person", async () => {
    const calls = fakeNetwork();
    const client = connections(ENV);
    await client!
      .asThing({
        organisationId: ORG,
        thing: { type: "note", id: "note-1" },
        scopes: ["connections:read"],
      })
      .get(CONNECTION);

    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "POST https://platform.test/api/on-behalf/token",
      `GET https://connections.test/api/service/connections/${CONNECTION}`,
    ]);
    // Exactly these members: no `userId`, so the token cannot speak for anybody.
    expect(calls[0].body).toEqual({
      type: "thing",
      audience: "connections",
      organisationId: ORG,
      thing: { type: "note", id: "note-1" },
      scopes: ["connections:read"],
    });
    expect(calls[0].headers["X-API-Key"]).toBe(ENV.PLATFORM_API_KEY);
    expect(calls[1].headers.Authorization).toBe("Bearer obo-token");
  });
});

describe("the address of Connections", () => {
  it("a staging Lab refuses the production address", () => {
    for (const url of [
      "https://apilab.beyondles.ai",
      "https://connections.beyondles.ai",
      "https://APILab.Beyondles.AI./",
      "https://apilab.beyondles.ai:8443",
    ]) {
      expect(connectionsAddressProblem(url, "staging"), url).toMatch(
        /production/,
      );
      expect(connectionsAddressProblem(url, "production"), url).toBeNull();
    }
    expect(
      connections({ ...ENV, CONNECTIONS_URL: "https://apilab.beyondles.ai" }),
    ).toBeNull();
  });

  it("a staging Lab refuses every address of Beyondles that does not say staging, also one nobody listed", () => {
    for (const url of [
      "https://apilab.beyondles.com",
      "https://connections.beyondles.com",
      "https://connections-new.beyondles.ai",
      "https://beyondles.ai",
    ])
      expect(connectionsAddressProblem(url, "staging"), url).toMatch(
        /production/,
      );
    // Not an address of Beyondles, only one that looks like it.
    expect(
      connectionsAddressProblem("https://notbeyondles.ai", "staging"),
    ).toBeNull();
  });

  it("a production Lab refuses a staging address", () => {
    for (const url of [
      "https://apilab-staging.beyondles.ai",
      "https://connections.staging.beyondles.ai",
      "https://staging-connections.beyondles.ai.",
    ]) {
      expect(connectionsAddressProblem(url, "production"), url).toMatch(
        /staging/,
      );
      expect(connectionsAddressProblem(url, "staging"), url).toBeNull();
    }
  });

  it("is https, and plain http only to this computer", () => {
    for (const url of [
      "http://localhost:3390",
      "http://127.0.0.1:3390",
      "http://[::1]:3390",
      "http://all.localhost:8390",
    ])
      expect(connectionsAddressProblem(url, "staging"), url).toBeNull();
    // A private network is not this computer: the token would travel in clear text.
    for (const url of [
      "http://10.0.0.9:3390",
      "http://apilab-staging.beyondles.ai",
      "apilab.beyondles.ai",
      "https://user@connections.test",
      "https://connections.test/?a=1",
    ])
      expect(connectionsAddressProblem(url, "unknown"), url).not.toBeNull();
  });
});

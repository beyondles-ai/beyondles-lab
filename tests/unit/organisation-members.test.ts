import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The organisation member list (docs/FRAME.md 7c, check 35o): one frame
 * function, getOrganisationMembers in src/lib/platform-access.ts, on top of
 * the shared Suite client. A disturbance is "unreachable", never an empty list.
 */

vi.mock("server-only", () => ({}));

import { __clearGateCacheForTests, getOrganisationMembers } from "@/lib/platform-access";
import { memberListFindings } from "../../scripts/support/lab-extensions.mjs";

const MEMBERS = "https://suite.test/api/organisations/current/members";
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JWT_SECRET", "");
  vi.stubEnv("ALLOW_LOCAL_JWT", "");
  vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.test");
  fetchMock = vi.fn(async (url: string) => {
    if (url === MEMBERS)
      return new Response(
        JSON.stringify({
          organisation: { id: "o1", slug: "acme", name: "Acme" },
          members: [{ userId: "u1", email: "A@Example.test", name: "A", role: "owner" }, { email: "no-id@example.test" }],
        }),
        { status: 200 },
      );
    throw new Error(`unexpected request ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  __clearGateCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("getOrganisationMembers", () => {
  it("lists the Suite organisation's members with the person's cookie", async () => {
    const list = await getOrganisationMembers("token-a");
    expect(list.mode).toBe("suite");
    if (list.mode !== "suite") return;
    expect(list.members).toEqual([{ userId: "u1", email: "a@example.test", name: "A", role: "owner", joinedAt: null }]);
    expect(String(fetchMock.mock.calls[0][1].headers.cookie)).toContain("token-a");
  });

  it("is unreachable, not empty, on a Suite error or without a Suite address", async () => {
    fetchMock.mockImplementation(async () => new Response("", { status: 502 }));
    expect(await getOrganisationMembers("token-b")).toEqual({ mode: "unreachable" });
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "");
    fetchMock.mockClear();
    expect(await getOrganisationMembers("token-c")).toEqual({ mode: "unreachable" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("check 35o: one member list", () => {
  it("passes the frame file and the shared client", () => {
    const text = 'const p = "/api/organisations/current/members";';
    expect(memberListFindings([{ rel: "src/lib/platform-access.ts", text }])).toEqual([]);
    expect(memberListFindings([{ rel: "src/lib/platform-client/core/suite.ts", text }])).toEqual([]);
  });

  it("fails a Lab's own call to the Suite member list", () => {
    const out = memberListFindings([
      { rel: "src/lib/suite-members.ts", text: 'await fetch(`${base}/api/organisations/current/members`);' },
    ]);
    expect(out[0]).toMatch(/src\/lib\/suite-members.ts: .*getOrganisationMembers.*35o/);
  });
});

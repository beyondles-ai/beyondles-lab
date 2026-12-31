import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  verifiers: [] as unknown[],
  released: true,
  access: { ok: true } as { ok: boolean; reason?: string; roles?: object },
  accessCalls: [] as unknown[],
  ensured: [] as string[],
  named: [] as unknown[],
}));

vi.mock("@/lib/db", () => ({ db: { apiKey: { findUnique: vi.fn(async () => null), update: vi.fn() } } }));
vi.mock("@/lib/bearer-verifiers", () => ({
  get BEARER_VERIFIERS() {
    return h.verifiers;
  },
}));
vi.mock("@/lib/tool-door/release-gate", () => ({
  checkLabReleased: vi.fn(async () =>
    h.released ? { ok: true } : { ok: false, status: 403, code: "lab_not_released", message: "not released" },
  ),
}));
vi.mock("@/lib/rbac", () => ({
  ensureOrganisationById: vi.fn(async (id: string, name?: string | null, options?: { create?: boolean }) => {
    h.ensured.push(id);
    h.named.push({ id, name: name ?? null, create: options?.create ?? true });
  }),
}));
vi.mock("@/lib/platform/access", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/platform/access")>();
  return {
    ...original,
    localFallbackAllowed: () => true,
    getApiKeyAccessContext: vi.fn(async (input: { organisationId: string; createdByUserId: string }) => {
      h.accessCalls.push(input);
      return h.access.ok
        ? { ok: true, context: { ...original.apiKeyAccessContext(input), userId: input.createdByUserId, ...h.access.roles } }
        : { ok: false, reason: h.access.reason };
    }),
  };
});

import { requireApiKey, requireScope } from "@/lib/api-auth";
import { ApiError } from "@/lib/api-errors";
import {
  oauthDoorVerifier,
  selectVerifier,
  suiteSessionVerifier,
  verifierProblems,
  type OAuthDoorLike,
  type OAuthDoorVerdict,
} from "@/lib/bearer-door";
import { BEARER_VERIFIERS } from "@/lib/bearer-verifiers";
import { readCredential } from "@/lib/credential";
import { API_KEY_PREFIX, LAB_KEY } from "@/lib/lab";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { FUNCTIONS } from "@/server/functions.manifest";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";
const SECRET = "test-secret-for-suite-tokens-only";
const live = `xla_${"a".repeat(64)}`;
const expired = `xla_${"b".repeat(64)}`;
const revoked = `xla_${"c".repeat(64)}`;
const refresh = `xlr_${"a".repeat(64)}`;

/** A fake of the shared oauth-door: a store with three tokens, as `verifyBearer` answers. */
function fakeDoor(prefix = { access: "xla", refresh: "xlr" }): OAuthDoorLike & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    settings: () => ({ tokenPrefixes: prefix }),
    unauthorized: () =>
      new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="x", error="invalid_token"' } }),
    async verifyBearer(token: string): Promise<OAuthDoorVerdict> {
      seen.push(token);
      if (token === live) {
        return { ok: true, grant: { organisationId: ORG, userId: USER }, tokenId: "t1", clientId: "c1", issuedAt: new Date() };
      }
      if (token === expired) return { ok: false, reason: "expired" };
      if (token === revoked) return { ok: false, reason: "revoked" };
      if (token.startsWith("xlr_")) return { ok: false, reason: "wrong_kind" };
      return { ok: false, reason: "unknown" };
    },
  };
}

function suiteToken(claims: Record<string, unknown> = {}, options: jwt.SignOptions = {}): string {
  return jwt.sign(
    { type: "access", userId: USER, email: "p@example.test", organisationId: ORG, ...claims },
    SECRET,
    { issuer: "company-brain", audience: "brain-app", expiresIn: 300, ...options },
  );
}

function req(path: string, headers: Record<string, string>, method = "GET"): Request {
  return new Request(`http://lab.test${path}`, { headers, method });
}

async function status(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    if (error instanceof ApiError) return `${error.status}:${error.code}`;
    throw error;
  }
}

let door: ReturnType<typeof fakeDoor>;

beforeEach(() => {
  door = fakeDoor();
  h.verifiers = [
    oauthDoorVerifier({ name: "oauth", door, doors: ["v1", "mcp"], scopes: ["read"] }),
    suiteSessionVerifier({ name: "suite-session", doors: ["v1"], scopes: ["read", "write"] }),
  ];
  h.released = true;
  h.access = { ok: true };
  h.accessCalls = [];
  h.ensured = [];
  h.named = [];
  process.env.JWT_SECRET = SECRET;
  process.env.ALLOW_LOCAL_JWT = "true";
  __resetRateLimitForTests();
});

afterEach(() => {
  delete process.env.JWT_SECRET;
  delete process.env.ALLOW_LOCAL_JWT;
});

describe("the template registers no extra bearer", () => {
  it("ships an empty, valid list", async () => {
    const actual = await vi.importActual<typeof import("@/lib/bearer-verifiers")>("@/lib/bearer-verifiers");
    expect(actual.BEARER_VERIFIERS).toEqual([]);
    expect(verifierProblems(actual.BEARER_VERIFIERS)).toEqual([]);
  });

  it("without a registration a foreign bearer is no credential (nothing new accepted)", () => {
    expect(readCredential(req("/api/v1/notes", { authorization: `Bearer ${live}` }), [])).toEqual({ kind: "none" });
    expect(readCredential(req("/api/v1/notes", { authorization: `Bearer ${suiteToken()}` }), [])).toEqual({ kind: "none" });
  });
});

describe("selection by one property, never trial and error", () => {
  it("routes an oauth token only to the oauth verifier and a Suite token only to the Suite verifier", () => {
    expect(selectVerifier(live, BEARER_VERIFIERS as never)?.name).toBe("oauth");
    expect(selectVerifier(refresh, BEARER_VERIFIERS as never)?.name).toBe("oauth");
    expect(selectVerifier(suiteToken(), BEARER_VERIFIERS as never)?.name).toBe("suite-session");
    expect(selectVerifier("random-value", BEARER_VERIFIERS as never)).toBeNull();
    expect(selectVerifier(`${API_KEY_PREFIX}${"a".repeat(32)}`, BEARER_VERIFIERS as never)).toBeNull();
  });

  it("a Lab key prefix still wins and an x-api-key next to a registered bearer is ambiguous", () => {
    expect(readCredential(req("/api/v1/notes", { authorization: `Bearer ${API_KEY_PREFIX}abc` })).kind).toBe("key");
    expect(() => readCredential(req("/api/v1/notes", { authorization: `Bearer ${live}`, "x-api-key": "k" }))).toThrow(
      ApiError,
    );
  });

  it("an unknown token is verified by its one verifier only", async () => {
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer xla_${"f".repeat(64)}` })))).toBe(
      "401:unauthorized",
    );
    expect(door.seen).toEqual([`xla_${"f".repeat(64)}`]);
  });

  it("refuses a registration with two verifiers of one kind, '*' or mcp without v1", () => {
    const problems = verifierProblems([
      oauthDoorVerifier({ name: "a", door, doors: ["mcp"], scopes: ["*" as never] }),
      oauthDoorVerifier({ name: "b", door, doors: ["v1"], scopes: [] }),
    ]);
    expect(problems.join("\n")).toMatch(/mcp needs v1/);
    expect(problems.join("\n")).toMatch(/"\*"/);
    expect(problems.join("\n")).toMatch(/second oauth-door/);
    expect(() => selectVerifier(live, [
      oauthDoorVerifier({ name: "a", door, doors: ["v1"], scopes: [] }),
      oauthDoorVerifier({ name: "b", door, doors: ["v1"], scopes: [] }),
    ])).toThrow(/two registered verifiers/);
  });
});

describe("a verified token is a person in an organisation with scopes, and every check still runs", () => {
  it("an oauth access token yields person, organisation and the registered scopes", async () => {
    const key = await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` }));
    expect(key).toMatchObject({
      organisationId: ORG,
      createdByUserId: USER,
      kind: "user",
      via: "bearer",
      keyId: "oauth:t1",
      scopes: ["read"],
      bearer: { verifier: "oauth", tokenId: "t1", clientId: "c1" },
    });
    expect(h.accessCalls).toHaveLength(1);
  });

  it("a program an admin signed in to is a member; the Suite's own token of the admin stays the admin", async () => {
    h.access = { ok: true, roles: { productRole: "product_admin", orgRole: "admin" } };
    const admins = [`group:org-admins:${ORG}`, `group:product-admins:${LAB_KEY}:${ORG}`];
    const as = (bearer: string) => requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${bearer}` }));

    const program = await as(live);
    expect(program.access).toMatchObject({ userId: USER, productRole: "user", orgRole: "member" });
    expect(program.caller).toMatchObject({ callerKind: "human", humanPresent: false, personUserId: USER, keyId: null, scopes: ["read"] });
    expect(program.caller.principals.filter((one) => admins.includes(one))).toEqual([]);
    expect(program.caller.principals).toContain(`user:${USER}`);

    const suite = await as(suiteToken());
    expect(suite.access).toMatchObject({ productRole: "product_admin", orgRole: "admin" });
    expect(suite.caller.humanPresent).toBe(false);
    expect(suite.caller.principals).toEqual(expect.arrayContaining(admins));
  });

  it("the function's scope check still runs: a read-only oauth token cannot write", async () => {
    const key = await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` }, "POST"));
    // One read and one write function of THIS Lab's manifest (any Lab's vocabulary).
    const entries = Object.values(FUNCTIONS) as { scopes: readonly string[] }[];
    const readOnly = entries.find((f) => f.scopes.length > 0 && f.scopes.every((s) => s === "read"));
    const writing = entries.find((f) => f.scopes.includes("write"));
    if (writing) expect(() => requireScope(key, writing as never)).toThrow(/insufficient|lacks/);
    if (readOnly) expect(() => requireScope(key, readOnly as never)).not.toThrow();
    expect(readOnly ?? writing).toBeDefined();
  });

  it("the release gate and the person's access still decide", async () => {
    h.released = false;
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` })))).toBe(
      "403:lab_not_released",
    );
    h.released = true;
    h.access = { ok: false, reason: "KEY_OWNER_NO_ACCESS" };
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` })))).toBe(
      "403:no_product_access",
    );
    h.access = { ok: false, reason: "PERSON_GONE" };
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` })))).toBe(
      "401:person_gone",
    );
  });

  it("a Suite token yields its person and organisation at /api/v1 and nothing at /api/mcp (not registered there)", async () => {
    const key = await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${suiteToken()}` }));
    expect(key).toMatchObject({ organisationId: ORG, createdByUserId: USER, via: "bearer", scopes: ["read", "write"] });
    expect(await status(requireApiKey(req("/api/mcp", { authorization: `Bearer ${suiteToken()}` }, "POST")))).toBe(
      "401:unauthorized",
    );
  });

  it("a write mirrors the organisation of the token, never one from elsewhere", async () => {
    await requireApiKey(req(`/api/v1/notes?organisationId=${OTHER_ORG}`, { authorization: `Bearer ${live}` }, "POST"));
    expect(h.ensured).toEqual([ORG]);
  });
});

it("a token whose organisation stands in capitals is the same organisation (one spelling, Dev #453)", async () => {
  const loud = "ABCDEFAB-1111-4111-8111-111111111111";
  const token = suiteToken({ organisationId: loud });
  const key = await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }, "POST"));
  expect(key.organisationId).toBe(loud.toLowerCase());
  expect(h.ensured).toEqual([loud.toLowerCase()]);
});

describe("organisation name from the verified Suite token", () => {
  it("a write names the organisation from the verified token, a read only fills in a placeholder", async () => {
    const token = suiteToken({ organisationName: "Acme GmbH" });
    await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }, "POST"));
    await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }));
    expect(h.named).toEqual([
      { id: ORG, name: "Acme GmbH", create: true },
      { id: ORG, name: "Acme GmbH", create: false },
    ]);
  });

  it("a token without a name creates nothing on a read and passes no name on a write", async () => {
    const token = suiteToken();
    await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }));
    await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }, "POST"));
    expect(h.named).toEqual([{ id: ORG, name: null, create: true }]);
  });

  it("a forged token that sets an organisation name is refused before any name is written", async () => {
    const forged = jwt.sign({ type: "access", userId: USER, organisationId: ORG, organisationName: "Evil Corp" }, "not-the-secret", {
      issuer: "company-brain",
      audience: "brain-app",
      expiresIn: 300,
    });
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${forged}` }, "POST")))).toBe("401:unauthorized");
    expect(h.named).toEqual([]);
  });

  it("an OAuth door token carries no name: the mirror row is created without one", async () => {
    await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${live}` }, "POST"));
    expect(h.named).toEqual([{ id: ORG, name: null, create: true }]);
  });
});

describe("refusals", () => {
  it("expired, revoked and refresh oauth tokens are refused with the door's challenge", async () => {
    for (const token of [expired, revoked, refresh]) {
      try {
        await requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` }));
        throw new Error("accepted");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(401);
        expect((error as ApiError).headers?.["WWW-Authenticate"]).toContain("resource_metadata");
      }
    }
  });

  it("a token of another Lab's door (other prefix) is not this Lab's and gets no verifier", () => {
    expect(readCredential(req("/api/v1/notes", { authorization: `Bearer zza_${"a".repeat(64)}` })).kind).toBe("none");
  });

  it("an expired Suite token and one for another audience or issuer are refused", async () => {
    const old = suiteToken({}, { expiresIn: -10 });
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${old}` })))).toBe("401:unauthorized");
    const otherAud = jwt.sign({ type: "access", userId: USER, organisationId: ORG }, SECRET, {
      issuer: "company-brain",
      audience: "other-app",
      expiresIn: 300,
    });
    expect(readCredential(req("/api/v1/notes", { authorization: `Bearer ${otherAud}` })).kind).toBe("none");
  });

  it("a forged Suite token (wrong signature) is refused", async () => {
    const forged = jwt.sign({ type: "access", userId: USER, organisationId: OTHER_ORG }, "not-the-secret", {
      issuer: "company-brain",
      audience: "brain-app",
      expiresIn: 300,
    });
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${forged}` })))).toBe("401:unauthorized");
    expect(h.accessCalls).toHaveLength(0);
  });

  it("a Suite token without an organisation is refused", async () => {
    const token = suiteToken({ organisationId: "" });
    expect(await status(requireApiKey(req("/api/v1/notes", { authorization: `Bearer ${token}` })))).toBe("401:unauthorized");
  });
});

describe("no credential: the registered OAuth door's discovery challenge (round 5, item 5)", () => {
  afterEach(() => {
    h.verifiers = [];
  });

  function discoveryDoor(): OAuthDoorLike {
    const door = fakeDoor();
    return {
      ...door,
      unauthorized: (options?: { tokenPresented?: boolean }) =>
        new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate": options?.tokenPresented
              ? 'Bearer resource_metadata="https://lab.test/.well-known/oauth-protected-resource", error="invalid_token"'
              : 'Bearer resource_metadata="https://lab.test/.well-known/oauth-protected-resource"',
          },
        }),
    };
  }

  it("an MCP request without any token carries resource_metadata when an OAuth door serves mcp", async () => {
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: discoveryDoor(), doors: ["v1", "mcp"], scopes: ["read"] })];
    const error = await requireApiKey(new Request("https://lab.test/api/mcp", { method: "POST" })).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(401);
    expect(error.headers["WWW-Authenticate"]).toBe(
      'Bearer resource_metadata="https://lab.test/.well-known/oauth-protected-resource"',
    );
  });

  it("no challenge without a door for that door, and none on /api/v1 when the door serves mcp only", async () => {
    h.verifiers = [];
    const none = await requireApiKey(new Request("https://lab.test/api/mcp", { method: "POST" })).catch((e) => e);
    expect(none.headers["WWW-Authenticate"]).toBeUndefined();
    h.verifiers = [oauthDoorVerifier({ name: "oauth", door: discoveryDoor(), doors: ["v1"], scopes: ["read"] })];
    const v1Only = await requireApiKey(new Request("https://lab.test/api/mcp", { method: "POST" })).catch((e) => e);
    expect(v1Only.headers["WWW-Authenticate"]).toBeUndefined();
  });
});

describe("a key with an unknown prefix (round 5, item 6)", () => {
  it("answers 401 before any database lookup", async () => {
    const { db } = await import("@/lib/db");
    const lookup = vi.mocked(db.apiKey.findUnique);
    lookup.mockClear();
    const error = await requireApiKey(
      new Request("https://lab.test/api/v1/notes", { headers: { "x-api-key": `zz_${"a".repeat(40)}` } }),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
    await requireApiKey(
      new Request("https://lab.test/api/v1/notes", { headers: { "x-api-key": `${API_KEY_PREFIX}${"a".repeat(40)}` } }),
    ).catch(() => undefined);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

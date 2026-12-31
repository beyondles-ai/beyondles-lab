import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  closed: new Set<string>(),
  /** What happens while the platform makes a token. */
  onToken: (): unknown => undefined,
}));
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async (id: string) => h.closed.has(id),
}));

import { AccessUnavailableError } from "@/lib/platform-client/core/access-list";
import {
  accessProducts,
  resetAccessProductsForTests,
} from "@/server/access/products";
import { pendingSources } from "@/server/access/sources";

/**
 * How this Lab asks another product about a thing that works with one of its own
 * (Dev #453, contract 13.7 and 18.1; src/server/access/products.ts). The network
 * is a fake `fetch` that plays the platform and Beyondles HorAIzon; everything
 * between is the real shared client and the real token helper. What the deletion
 * of a person does with the answer: tests/db/person-erased-products.db.test.ts.
 */
const PLATFORM = "https://platform.test";
const HORAIZON = "https://horaizon.test";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PERSON = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CAP = "cap:dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const TOKEN = `${PLATFORM}/api/on-behalf/token`;
const REGISTRY = `${PLATFORM}/api/registry/products`;
const SUMMARY = `${HORAIZON}/api/platform/access/things/summary`;

type Call = { url: string; init: RequestInit; body: unknown };
let calls: Call[];
let registry: () => Response;

const good = (data: object) => Response.json({ success: true, data });
const products = (...rows: object[]) => good({ products: rows });
const callsTo = (url: string) => calls.filter((call) => call.url === url);
const headersOf = (call: Call | undefined) => new Headers(call?.init.headers);

beforeEach(() => {
  h.closed.clear();
  h.onToken = () => undefined;
  calls = [];
  registry = () => products({ key: "horaizon", baseUrl: HORAIZON });
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const body =
        typeof init.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      calls.push({ url, init, body });
      if (url === REGISTRY) return registry();
      if (url === TOKEN) {
        h.onToken();
        return good({
          token: `token-for-${String(body?.organisationId)}`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        });
      }
      if (url.endsWith("/consents/register")) return good({ items: [] });
      if (url === SUMMARY)
        return good({
          items: [
            {
              usedBy: CAP,
              label: null,
              ownerName: null,
              people: 1,
              othersCanUse: false,
            },
          ],
        });
      throw new Error(`the test knows no server ${url}`);
    }),
  );
});
afterEach(() => {
  resetAccessProductsForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const ask = (product = "horaizon", organisationId = ORG) => {
  const client = accessProducts();
  if (client === undefined) throw new Error("nobody can be asked");
  return client.thingsSummary(product, organisationId, {
    userId: PERSON,
    usedBy: [CAP],
    soleUserId: PERSON,
  });
};

describe("the other products", () => {
  it("nobody can be asked without the platform door, and the setting is read at every question", () => {
    expect(pendingSources.products).toBe(accessProducts());
    expect(pendingSources.products).toBeDefined();
    for (const name of ["PLATFORM_API_URL", "PLATFORM_API_KEY"]) {
      vi.stubEnv(name, "");
      expect(pendingSources.products).toBeUndefined();
      vi.stubEnv(name, name === "PLATFORM_API_URL" ? PLATFORM : "a-new-key");
      expect(pendingSources.products).toBeDefined();
    }
    expect(calls).toEqual([]);
  });

  it("asks at the address of the platform's registry, with a token that names no person", async () => {
    await expect(ask()).resolves.toMatchObject({
      items: [{ usedBy: CAP, othersCanUse: false }],
    });
    expect(calls.map(({ url }) => url)).toEqual([REGISTRY, TOKEN, SUMMARY]);
    const [asked, token, question] = calls;
    expect(headersOf(asked).get("x-api-key")).toBe("lab-service-key");
    // Exactly these members: no `userId`, so the token cannot speak for anybody.
    expect(token?.body).toEqual({ audience: "horaizon", organisationId: ORG });
    expect(headersOf(question).get("authorization")).toBe(
      `Bearer token-for-${ORG}`,
    );
    // The key of this Lab is for the platform alone.
    expect(headersOf(question).get("x-api-key")).toBeNull();
    // Neither the key nor the question follows to another address.
    for (const call of [asked, question])
      expect(call?.init.redirect).toBe("error");
  });

  it("asks for each organisation with a token of its own, and looks the address up once", async () => {
    await ask();
    await ask("horaizon", OTHER_ORG);
    await ask();
    expect(callsTo(REGISTRY)).toHaveLength(1);
    expect(
      callsTo(SUMMARY).map((call) => headersOf(call).get("authorization")),
    ).toEqual([ORG, OTHER_ORG, ORG].map((org) => `Bearer token-for-${org}`));
  });

  it("a product that is not named here is not asked: no address, no token, no question", async () => {
    await expect(ask("leadlab")).rejects.toBeInstanceOf(AccessUnavailableError);
    expect(calls).toEqual([]);
  });

  const row = { key: "horaizon", baseUrl: HORAIZON };
  it.each<[string, () => Response]>([
    ["it does not know the product", () => products({ ...row, key: "brain" })],
    ["it knows no address", () => products({ ...row, baseUrl: null })],
    ["it cannot be read", () => good({ products: "all" })],
    ["it is no answer of ours", () => Response.json([])],
    [
      "it answers with a failure",
      () =>
        Response.json(
          { success: true, data: { products: [row] } },
          { status: 500 },
        ),
    ],
  ])(
    "the registry gives no address (%s): no token, no question",
    async (_why, says) => {
      registry = says;
      await expect(ask()).rejects.toBeInstanceOf(AccessUnavailableError);
      expect(calls.map(({ url }) => url)).toEqual([REGISTRY]);
    },
  );

  describe("telling another product who is on a list", () => {
    const REGISTER = `${HORAIZON}/api/platform/access/consents/register`;
    const tell = () =>
      accessProducts()!.registerConsents("horaizon", ORG, PERSON, {
        usedBy: CAP,
        usedByLabel: null,
        circle: [`user:${PERSON}`],
        items: [],
      } as never);

    it("open: it is told", async () => {
      await expect(tell()).resolves.toEqual({
        ok: true,
        answer: { items: [] },
      });
      expect(callsTo(REGISTER)).toHaveLength(1);
    });

    it("the writes close while the token is fetched: nothing is sent, and it counts as no answer", async () => {
      h.onToken = () => h.closed.add(ORG);
      await expect(tell()).rejects.toBeInstanceOf(AccessUnavailableError);
      expect(callsTo(TOKEN)).toHaveLength(1);
      expect(callsTo(REGISTER)).toEqual([]);
      // Asking a question goes on: it stores nothing there.
      await expect(ask()).resolves.toBeDefined();
    });
  });

  it("a registry that did not answer is asked again at the next question", async () => {
    registry = () => new Response("", { status: 502 });
    await expect(ask()).rejects.toBeInstanceOf(AccessUnavailableError);
    registry = () => products({ key: "horaizon", baseUrl: HORAIZON });
    await expect(ask()).resolves.toBeDefined();
    expect(callsTo(REGISTRY)).toHaveLength(2);
  });
});

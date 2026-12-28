import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { AGENT_ID, PEOPLE, leakCast } from "../access-kit/actors";
import type { RegisterDoorOptions } from "../access-kit";
import { APP, setWorldEnv } from "../db/access-world";
import { seedThing } from "../db/actors";
import { testDatabaseUrl } from "../db/database-url";
import { dropOrg, type SeededOrg } from "../db/seed";
import { signToken, type TestClaims } from "../support/on-behalf";
import { KEY_SCOPES } from "./key-form";
import { playPlatform } from "./platform";

/**
 * Who stands behind `consents/register` (contract 8.2, 13.7, ruling 24z.22 m):
 * the check of the shared access kit on the real route, the real token door and
 * the real rows. A chat of an administrator agrees to nothing in the name of a
 * place. Only the Suite and the platform are played, at the network.
 *
 * It lives beside the leak suite and not in tests/db, because the kit writes
 * only into a database with "_h1" in its name (tests/leak/vitest.config.ts).
 */
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const kit = await import("../access-kit");
const rule = await import("@/lib/platform-client/core/access-list");
const { withAccessTx } = await import("@/lib/access/executor");
const { forgetMaintenance } = await import("@/lib/access/maintenance");
const { accessRegistry } = await import("@/lib/access/registry");
const { db } = await import("@/lib/db");
const { LAB_KEY } = await import("@/lib/lab");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const service = await import("@/app/api/platform/access/[...path]/route");

const { ORG1, ORG2 } = kit;
const HORAIZON = "horaizon";
const OTHER_PRODUCT = "suite";
const SLOT = "register-door";

const organisation = (id: string): SeededOrg => ({
  id,
  place: `group:product-admins:${LAB_KEY}:${id}`,
});

describe.skipIf(!url)("the door where another product brings a yes", () => {
  const client = new Client({ connectionString: url });
  const platform = playPlatform(
    leakCast({ allScopes: [], readScopes: [], keyScopes: KEY_SCOPES }),
    async (): Promise<Response> => {
      throw new Error("this door calls nothing of its own Lab");
    },
  );
  /** Turns what the platform says about a person into what one test needs. */
  let retell: ((answer: Response) => Promise<Response>) | null = null;

  async function emptyOrganisations(): Promise<void> {
    for (const id of [ORG1, ORG2]) {
      await dropOrg(client, organisation(id));
      await client.query(
        `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'leak', 'Leak', now())`,
        [id],
      );
    }
  }

  async function register(
    claims: Omit<TestClaims, "aud">,
    body: unknown,
  ): Promise<{ status: number; text: string }> {
    const response = await service.POST(
      new Request(`${APP}/api/platform/access/consents/register`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${signToken({ aud: LAB_KEY, ...claims })}`,
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ path: ["consents", "register"] }) },
    );
    return { status: response.status, text: await response.text() };
  }

  const options: RegisterDoorOptions = {
    rule: rule as never,
    registry: accessRegistry,
    type: "note",
    callingProduct: OTHER_PRODUCT,
    world: {
      database: () => (work) => withAccessTx((sql) => work(sql)),
      prepare: emptyOrganisations,
      // The kit writes owner, list and keys of the row itself.
      async create(_type, _owner, state) {
        const marker = "A note of the register door";
        const id = await seedThing(client, organisation(state.organisationId), {
          title: marker,
        });
        return { id, marker };
      },
    },
    async register({ via, ...claims }, body) {
      const { status, text } = await register(
        {
          ...claims,
          // The platform signs a chat with its run and at least one scope. Without
          // them the token is broken, and it is not the door that says no.
          ...(via === undefined
            ? {}
            : { scp: [`${LAB_KEY}:write`], extra: { via, run: "r" } }),
        },
        body,
      );
      return { status, body: JSON.parse(text) as unknown };
    },
  };

  beforeAll(async () => {
    await client.connect();
    await emptyOrganisations();
  });
  beforeEach(() => {
    retell = null;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const answer = await platform.fetch(input, init);
        const aboutPerson = /\/users\/[^/]+\/context/.test(String(input));
        return retell !== null && aboutPerson ? retell(answer) : answer;
      },
    );
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    __clearAccessCacheForTests();
    __resetOboDoorForTests();
    forgetMaintenance();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    for (const id of [ORG1, ORG2]) await dropOrg(client, organisation(id));
    await client.end();
    await db.$disconnect();
  });

  kit.defineRegisterDoorCheck(options);

  const question = (cp: string, id: string) => ({
    usedBy:
      cp === HORAIZON
        ? `thing:${HORAIZON}/agent/${AGENT_ID}`
        : `thing:${cp}/register_door/check`,
    circle: [`user:${PEOPLE.ben}`],
    items: [{ type: "note", id, slot: SLOT }],
  });
  const consentsOn = (objectId: string) =>
    db.accessConsent.findMany({
      where: { organisationId: ORG1, objectId },
      select: { givenBy: true, givenAt: true },
    });

  describe("a note its person reaches by an admin role only", () => {
    it.each([
      [
        "the organisation admin",
        PEOPLE.olga,
        `group:org-admins:${ORG1}`,
      ] as const,
      [
        "the admin of this Lab",
        PEOPLE.hanna,
        organisation(ORG1).place,
      ] as const,
    ])(
      "is an unknown id for a chat of %s, and his to give through another product",
      async (_who, sub, managedBy) => {
        const id = await seedThing(client, organisation(ORG1), {
          title: "Nothing for a chat",
          managedBy,
        });
        const chat = { cp: HORAIZON, org: ORG1, sub };
        const hidden = await register(chat, question(HORAIZON, id));
        const unknown = await register(
          chat,
          question(HORAIZON, crypto.randomUUID()),
        );
        expect(hidden.status).toBe(404);
        // The same bytes: no title, no owner, no hint that there is such a note.
        expect(hidden).toEqual(unknown);
        expect(await consentsOn(id)).toEqual([]);

        const given = await register(
          { cp: OTHER_PRODUCT, org: ORG1, sub },
          question(OTHER_PRODUCT, id),
        );
        expect(given.status).toBe(200);
        expect(JSON.parse(given.text)).toMatchObject({
          data: { items: [{ result: "given" }] },
        });
        expect(await consentsOn(id)).toEqual([
          { givenBy: sub, givenAt: expect.any(Date) },
        ]);
      },
    );
  });

  describe("a person nobody may speak for any more", () => {
    /** The answer of the platform with these facts in it. */
    const saying =
      (facts: () => Record<string, unknown>) => async (answer: Response) => {
        const body = (await answer.json()) as { data: Record<string, unknown> };
        return Response.json({ ...body, data: { ...body.data, ...facts() } });
      };
    const refusals: {
      name: string;
      sub: string;
      retold: ((answer: Response) => Promise<Response>) | null;
      status: number;
      code: string;
    }[] = [
      {
        name: "signed out everywhere after the token was issued",
        sub: PEOPLE.olga,
        retold: saying(() => ({ revokedAt: new Date().toISOString() })),
        status: 401,
        code: "UNAUTHENTICATED",
      },
      {
        name: "no member of the organisation any more",
        sub: PEOPLE.olga,
        retold: saying(() => ({ memberActive: false })),
        status: 401,
        code: "UNAUTHENTICATED",
      },
      {
        name: "without this Lab",
        sub: PEOPLE.nils,
        retold: null,
        status: 401,
        code: "UNAUTHENTICATED",
      },
      {
        name: "whom the platform cannot check right now",
        sub: PEOPLE.olga,
        retold: async () => new Response("", { status: 502 }),
        status: 503,
        code: "ACCESS_UNAVAILABLE",
      },
    ];

    describe.each([HORAIZON, OTHER_PRODUCT])("a token of %s", (cp) => {
      it.each(refusals)(
        "$name: $status and nothing is stored",
        async ({ sub, retold, status, code }) => {
          // His own by name, so only the check of the person can stop it.
          const id = await seedThing(client, organisation(ORG1), {
            ownerUserId: sub,
          });
          retell = retold;
          const answer = await register(
            { cp, org: ORG1, sub },
            question(cp, id),
          );
          expect(answer.status).toBe(status);
          expect(JSON.parse(answer.text)).toMatchObject({ error: { code } });
          expect(await consentsOn(id)).toEqual([]);
        },
      );
    });
  });
});

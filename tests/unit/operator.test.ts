import { afterEach, describe, expect, it, vi } from "vitest";

import { uiActor, type Actor } from "@/lib/actor";
import {
  assertOperatorJob,
  assertPlatformOperator,
  isPlatformOperator,
  platformOperatorOrganisations,
} from "@/lib/platform/operator";

import { actorOf, companyKeyActor, contextOf, type Who } from "../db/actors";

/**
 * Who may do something for the whole platform (need N13, contract 24x.29): an
 * admin of this Lab, at the screen, in an organisation the setting names. One
 * condition less and a customer's admin, or a program, decides for everybody.
 */
const HOME = "aaaaaaaa-1111-4111-8111-111111111111";
const SECOND = "bbbbbbbb-2222-4222-8222-222222222222";
const CUSTOMER = "cccccccc-3333-4333-8333-333333333333";
const ANNA = "33333333-3333-4333-8333-333333333331";
const SCOPE = "catalogue:refresh";

const SET = { PLATFORM_OPERATOR_ORGANISATION_IDS: `${HOME}, ${SECOND}` };
const NOT_FOUND = { code: "not_found", message: "Not found." };

const admin = (organisationId: string, over: Partial<Who> = {}) =>
  actorOf(organisationId, { userId: ANNA, admin: true, ...over });
const worker = (organisationId: string, scopes: string[]): Actor => ({
  ...companyKeyActor(organisationId),
  scopes: scopes as Actor["scopes"],
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the setting", () => {
  it.each([
    ["not set", {}],
    ["empty", { PLATFORM_OPERATOR_ORGANISATION_IDS: "" }],
    ["blank", { PLATFORM_OPERATOR_ORGANISATION_IDS: " , ,\n" }],
  ])("%s means nobody", async (_, env) => {
    expect(platformOperatorOrganisations(env).size).toBe(0);
    expect(isPlatformOperator(await admin(HOME), env)).toBe(false);
  });

  it("no other setting stands in for it", async () => {
    const env = {
      OPS_ALERT_ORGANISATION_ID: HOME,
      REVIEW_ORGANISATION_IDS: HOME,
    };
    expect(platformOperatorOrganisations(env).size).toBe(0);
    expect(isPlatformOperator(await admin(HOME), env)).toBe(false);
  });

  it("is read from the process when nobody hands one in", async () => {
    vi.stubEnv("PLATFORM_OPERATOR_ORGANISATION_IDS", HOME);
    expect(isPlatformOperator(await admin(HOME))).toBe(true);
    vi.stubEnv("PLATFORM_OPERATOR_ORGANISATION_IDS", "");
    expect(isPlatformOperator(await admin(HOME))).toBe(false);
  });

  it("compares without regard to capitals, on both sides", async () => {
    const env = { PLATFORM_OPERATOR_ORGANISATION_IDS: HOME.toUpperCase() };
    expect(isPlatformOperator(await admin(HOME), env)).toBe(true);
    expect(isPlatformOperator(await admin(HOME.toUpperCase()), SET)).toBe(true);
  });

  it("drops what is no organisation id, keeps the rest, and says so once without the value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = {
      PLATFORM_OPERATOR_ORGANISATION_IDS: `*,secret-value,${HOME}x,${SECOND}`,
    };
    expect([...platformOperatorOrganisations(env)]).toEqual([SECOND]);
    platformOperatorOrganisations(env);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(
      "PLATFORM_OPERATOR_ORGANISATION_IDS",
    );
    expect(String(warn.mock.calls[0])).not.toContain("secret-value");
  });
});

describe("a person at the screen", () => {
  it("an admin of this Lab in a named organisation is the operator", async () => {
    for (const org of [HOME, SECOND]) {
      const actor = await admin(org);
      expect(isPlatformOperator(actor, SET)).toBe(true);
      expect(() => assertPlatformOperator(actor, SET)).not.toThrow();
    }
  });

  it.each([
    ["a member there", () => admin(HOME, { admin: false })],
    [
      "a team manager there",
      () => admin(HOME, { admin: false, managedTeams: [SECOND] }),
    ],
    ["an admin elsewhere", () => admin(CUSTOMER)],
    [
      "the same admin through a personal key",
      () => admin(HOME, { mode: "key" }),
    ],
    [
      "the same admin through a chat or a token",
      () => admin(HOME, { mode: "token" }),
    ],
    ["a worker key there", async () => worker(HOME, ["*", SCOPE])],
  ])(
    "%s is not, and gets the answer of a page that does not exist",
    async (_, who) => {
      const actor = await who();
      expect(isPlatformOperator(actor, SET)).toBe(false);
      expect(() => assertPlatformOperator(actor, SET)).toThrow(
        expect.objectContaining(NOT_FOUND),
      );
    },
  );

  it("each sign of a program alone is enough for a no", async () => {
    const real = await admin(HOME);
    const caller = real.caller;
    const nearly: Record<string, Actor> = {
      "another door": { ...real, door: "api-key" },
      "nobody present": { ...real, caller: { ...caller, humanPresent: false } },
      "an agent": { ...real, agentLevel: "private" },
      "another product": { ...real, callingProduct: "horaizon" },
      "a key": { ...real, caller: { ...caller, keyId: "key-1" } },
      "a capability": {
        ...real,
        caller: { ...caller, viaRef: { kind: "agent", id: "agent-1" } },
      },
      "the emergency route": {
        ...real,
        caller: { ...caller, emergency: true },
      },
      "nobody behind it": { ...real, personUserId: null },
    };
    expect(isPlatformOperator(real, SET)).toBe(true);
    for (const [name, actor] of Object.entries(nearly))
      expect(isPlatformOperator(actor, SET), name).toBe(false);
  });

  it("an actor whose parts name different organisations is nobody", async () => {
    const elsewhere = await admin(CUSTOMER);
    expect(
      isPlatformOperator({ ...elsewhere, organisationId: HOME }, SET),
    ).toBe(false);
    const access = contextOf(HOME, { userId: ANNA, admin: true });
    const mixed = uiActor({
      access,
      caller: elsewhere.caller,
      organisationId: HOME,
      token: "t",
    });
    expect(isPlatformOperator(mixed, SET)).toBe(false);
    // The rights alone from elsewhere: he is an admin there, and nothing here.
    const here = await admin(HOME);
    expect(isPlatformOperator(here, SET)).toBe(true);
    expect(isPlatformOperator({ ...here, access: elsewhere.access }, SET)).toBe(
      false,
    );
  });
});

describe("a scheduled run", () => {
  it("starts with a worker key of the operator that names the scope", () => {
    expect(() =>
      assertOperatorJob(worker(HOME, ["read", SCOPE]), SCOPE, SET),
    ).not.toThrow();
  });

  it.each([
    [
      "without the scope",
      () => worker(HOME, ["read", "write", "notes:delete"]),
      SET,
    ],
    // `*` stands for every scope, also for one that came after the key was made.
    ["with everything instead of the scope", () => worker(HOME, ["*"]), SET],
    ["of another organisation", () => worker(CUSTOMER, [SCOPE]), SET],
    ["while nobody is the operator", () => worker(HOME, [SCOPE]), {}],
  ])("a worker key %s is refused", (_, who, env) => {
    expect(() => assertOperatorJob(who(), SCOPE, env)).toThrow(
      expect.objectContaining(NOT_FOUND),
    );
  });

  it("no person starts it, in whatever way he comes", async () => {
    for (const mode of ["session", "key", "token"] as const) {
      const actor = {
        ...(await admin(HOME, { mode })),
        scopes: [SCOPE] as unknown as Actor["scopes"],
      };
      expect(() => assertOperatorJob(actor, SCOPE, SET), mode).toThrow(
        expect.objectContaining(NOT_FOUND),
      );
    }
  });

  it("a job that names no scope of its own never runs", () => {
    for (const scope of ["", " ", "*", "read", "write"])
      expect(() =>
        assertOperatorJob(worker(HOME, ["*", "read", "write", ""]), scope, SET),
      ).toThrow(/scope of its own/);
  });
});

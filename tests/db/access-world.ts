import jwt from "jsonwebtoken";
import { vi } from "vitest";

import {
  JWKS_URL,
  PLATFORM,
  TEST_ISSUER,
  keyDocument,
} from "../support/on-behalf";

/**
 * The Suite and the platform as this Lab sees them, played at the network and
 * nowhere else: sign-in, gate, contexts of people, names, events, messages.
 * The Lab's own code and its database are the real ones.
 */
export const APP = "https://examplelab.test";
export const SUITE = "https://suite.test";
export const KEYS = {
  service: "examplelab-service-key",
  reassign: "reassign-key-of-this-test",
  read: "export-key-of-this-test",
};

export interface Person {
  admin?: boolean;
  /** Without it: a colleague who may not use this Lab. */
  noProduct?: boolean;
  gone?: boolean;
  /** When the platform ended all sign-ins of this person. */
  revokedAt?: string;
  teams?: string[];
  managedTeams?: string[];
}

export interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

/** Before the first import of the routes: the address, the keys and the link secret are read then. */
export function setWorldEnv(): void {
  Object.assign(process.env, {
    JWT_SECRET: "",
    ALLOW_LOCAL_JWT: "",
    NEXT_PUBLIC_PLATFORM_URL: SUITE,
    PLATFORM_API_URL: PLATFORM,
    PLATFORM_API_KEY: KEYS.service,
    PLATFORM_REASSIGN_KEY: KEYS.reassign,
    PLATFORM_EXPORT_KEY: KEYS.read,
    ON_BEHALF_ISSUER: TEST_ISSUER,
    NEXT_PUBLIC_APP_URL: APP,
    BRAIN_API_URL: "",
  });
}

export function accessWorld(org: () => string) {
  const tokens = new Map<string, string>();
  const world = {
    people: new Map<string, Person>(),
    sent: [] as Sent[],
    /** Ids of events the platform took, each as often as it came. */
    events: [] as string[],
    messages: [] as { userId: string; type: string; link: string | null }[],
    /** `down`: no answer. `old`: a platform from before the access lists. */
    platform: "ok" as "ok" | "down" | "old",
    gate: true,
    /** Does the organisation still have this Lab? */
    released: true,
    /** Asked first for every path of the platform. */
    also: (() => undefined) as (path: string) => unknown,
    /**
     * The cookie of a person: signed once and kept, as a browser keeps it. A
     * new one per call would carry another `iat` as soon as the second changes,
     * and the Lab would rightly ask the platform again who this is.
     */
    tokenOf: (userId: string): string => {
      const key = `${org()}|${userId}`;
      const kept = tokens.get(key);
      if (kept !== undefined) return kept;
      const token = jwt.sign(
        {
          type: "access",
          userId,
          organisationId: org(),
          organisationSlug: "x",
          role: "member",
          email: "",
          name: "",
        },
        "suite-only",
      );
      tokens.set(key, token);
      return token;
    },
  };
  const good = (data: unknown, status = 200) =>
    Response.json({ success: true, data }, { status });
  const bad = (status: number, code: string, message = "no") =>
    Response.json({ success: false, error: { code, message } }, { status });

  const contextOf = (userId: string, machine: boolean) => {
    const person = world.people.get(userId);
    if (person === undefined) return bad(404, "NOT_FOUND");
    return good({
      userId,
      organisationId: org(),
      email: null,
      orgRole: person.admin ? "admin" : "member",
      ...(machine
        ? {
            revokedAt: person.revokedAt ?? null,
            memberActive: person.gone !== true,
          }
        : {}),
      collections: [
        ...(person.teams ?? []).map((id) => ({
          id,
          name: `Team ${id}`,
          isOwner: false,
          role: "member",
        })),
        ...(person.managedTeams ?? []).map((id) => ({
          id,
          name: `Team ${id}`,
          isOwner: true,
          role: "manager",
        })),
      ],
      settings: { membersMayShareOrg: true, membersMayCreateCollections: true },
      product: {
        key: "examplelab",
        productRole: person.noProduct
          ? null
          : person.admin
            ? "product_admin"
            : "user",
        mayPublish: false,
        releaseStep: null,
        accessMode: "assigned",
        personalAllowed: true,
        governed: true,
      },
      grantedObjects: {},
      grantedLevels: {},
    });
  };
  const subjectOf = (token: string | null): string => {
    const claims = jwt.decode((token ?? "").replace(/^Bearer /, ""));
    return typeof claims === "object" && claims !== null
      ? String(claims.userId)
      : "";
  };

  const answer = async (
    address: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (address === JWKS_URL) return Response.json(keyDocument());
    if (address === `${SUITE}/api/auth/me`)
      return Response.json({
        user: {
          id: subjectOf((headers.get("cookie") ?? "").replace(/^[^=]*=/, "")),
        },
      });
    if (address.startsWith(`${SUITE}/api/labs/`)) {
      return Response.json({
        allowed: world.gate,
        reason: world.gate ? "enabled" : "blocked",
        lab: { key: "examplelab", name: "ExampleLab", enabled: world.gate },
      });
    }
    if (!address.startsWith(PLATFORM))
      throw new Error(`the test knows no server ${address}`);
    const path = address.slice(PLATFORM.length);
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    world.sent.push({ method: init.method ?? "GET", path, body });
    if (world.platform === "down") return new Response("", { status: 502 });
    const special = world.also(path);
    if (special !== undefined) return good(special);
    if (path.startsWith("/api/access/me"))
      return contextOf(subjectOf(headers.get("authorization")), false);
    const person = /^\/api\/access\/orgs\/[^/]+\/users\/([^/]+)\/context/.exec(
      path,
    );
    if (person) return contextOf(person[1] as string, true);
    if (path.startsWith("/api/registry/released")) {
      return good({
        organisationId: org(),
        product: "examplelab",
        kind: "lab",
        organisationStatus: "active",
        released: world.released,
      });
    }
    if (world.platform === "old")
      return bad(
        404,
        "NOT_FOUND",
        `No route for ${init.method ?? "GET"} ${path}`,
      );
    if (path.endsWith("/principals/check")) {
      return good({
        results: (body.principals as string[]).map((principal) => ({
          principal,
          ok: true,
          label: `Name of ${principal}`,
          hasProduct: true,
        })),
      });
    }
    if (path.includes("/principals/members?")) {
      const principal = new URL(address).searchParams.get("principal") ?? "";
      return good({
        principal,
        userIds: [...world.people.keys()],
        truncated: false,
      });
    }
    if (path.endsWith("/events")) {
      const ids = (body.events as { id: string }[]).map(({ id }) => id);
      world.events.push(...ids);
      return good({ accepted: ids, rejected: [] });
    }
    if (path === "/api/v1/notify") {
      const { userId } = body.recipient as { userId: string };
      world.messages.push({
        userId,
        type: String(body.type),
        link: (body.link as string | undefined) ?? null,
      });
      return good({ id: "n", state: "planned", deduplicated: false }, 202);
    }
    if (path.includes("/requests")) return good({ requests: [] });
    if (path.includes("/people?")) return good({ people: [] });
    if (path.endsWith("/collections")) return good({ collections: [] });
    return bad(404, "NOT_FOUND", "nothing");
  };
  return Object.assign(world, {
    fetch: vi.fn((input: string | URL | Request, init?: RequestInit) =>
      answer(String(input), init),
    ),
  });
}
export type AccessWorld = ReturnType<typeof accessWorld>;

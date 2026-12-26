import jwt from "jsonwebtoken";

import type { Cast } from "../access-kit";
import { APP, SUITE } from "../db/access-world";
import { JWKS_URL, PLATFORM, keyDocument } from "../support/on-behalf";

/**
 * The Suite and the platform for the cast of the leak suite, played at the
 * network and nowhere else. Two organisations at once, so a sign-in names its
 * organisation as a real Suite token does.
 */
export const sessionToken = (userId: string, organisationId: string): string =>
  jwt.sign(
    {
      type: "access",
      userId,
      organisationId,
      organisationSlug: "leak",
      role: "member",
      email: "",
      name: "",
    },
    "suite-only",
  );

const good = (data: unknown, status = 200) =>
  Response.json({ success: true, data }, { status });
const bad = (status: number, code: string) =>
  Response.json({ success: false, error: { code, message: "no" } }, { status });

function claimsOf(token: string): { userId: string; organisationId: string } {
  const claims = jwt.decode(token);
  if (typeof claims !== "object" || claims === null)
    return { userId: "", organisationId: "" };
  return {
    userId: String(claims.userId),
    organisationId: String(claims.organisationId),
  };
}

export interface PlayedPlatform {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** The bodies the AI door got. */
  asked: Array<Record<string, unknown>>;
}

/** `self` answers a call of this Lab to itself (a tool that calls `/api/v1`). */
export function playPlatform(
  cast: Cast,
  self: (request: Request) => Promise<Response>,
): PlayedPlatform {
  const asked: Array<Record<string, unknown>> = [];

  const contextOf = (
    userId: string,
    organisationId: string,
    machine: boolean,
  ): Response => {
    const context = cast.persons
      .find((one) => one.userId === userId)
      ?.contexts.find((one) => one.organisationId === organisationId);
    if (context === undefined) return bad(404, "NOT_FOUND");
    return good({
      userId,
      organisationId,
      email: context.email,
      orgRole: context.orgRole,
      ...(machine ? { revokedAt: null, memberActive: true } : {}),
      collections: context.collections,
      settings: {
        membersMayShareOrg: context.membersMayShareOrg,
        membersMayCreateCollections: context.membersMayCreateCollections,
      },
      product: {
        key: "examplelab",
        productRole: context.productRole,
        mayPublish: context.mayPublish,
        releaseStep: null,
        accessMode: context.accessMode,
        personalAllowed: context.personalAllowed,
        governed: context.governed,
      },
      grantedObjects: {},
      grantedLevels: {},
    });
  };

  async function answer(
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const address = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    if (address === JWKS_URL) return Response.json(keyDocument());
    if (address === `${SUITE}/api/auth/me`) {
      return Response.json({
        user: {
          id: claimsOf((headers.get("cookie") ?? "").replace(/^[^=]*=/, ""))
            .userId,
        },
      });
    }
    if (address.startsWith(`${SUITE}/api/labs/`)) {
      return Response.json({
        allowed: true,
        reason: "enabled",
        lab: { key: "examplelab", name: "ExampleLab", enabled: true },
      });
    }
    if (!address.startsWith(PLATFORM)) {
      const { pathname, search } = new URL(address);
      return self(new Request(`${APP}${pathname}${search}`, init));
    }
    const path = address.slice(PLATFORM.length);
    if (path.startsWith("/api/access/me")) {
      const { userId, organisationId } = claimsOf(
        (headers.get("authorization") ?? "").replace(/^Bearer /, ""),
      );
      return contextOf(userId, organisationId, false);
    }
    const person =
      /^\/api\/access\/orgs\/([^/]+)\/users\/([^/]+)\/context/.exec(path);
    if (person)
      return contextOf(person[2] as string, person[1] as string, true);
    if (path.startsWith("/api/registry/released")) {
      const organisationId = new URL(address).searchParams.get(
        "organisationId",
      );
      return good({
        organisationId,
        product: "examplelab",
        kind: "lab",
        organisationStatus: "active",
        released: true,
      });
    }
    if (path === "/api/llm/complete") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown> & {
        messages: { content: string }[];
      };
      asked.push(body);
      // It says back what it was given, so whatever reaches the model shows up in the answer.
      return good({
        text: `Summary of ${body.messages.map((one) => one.content).join(" ")}`,
        model: "m",
        provider: "p",
        usage: {},
      });
    }
    return bad(404, "NOT_FOUND");
  }
  return { asked, fetch: answer };
}

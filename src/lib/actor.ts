import type { ApiKeyContext } from "@/lib/api-auth";
import type { Caller } from "@/lib/platform-client/core/access-list";
import type { AccessContext } from "@/lib/platform/access";
import { ALL_SCOPES, type GrantedScopes } from "@/lib/scopes";

/**
 * WHO acts, and THROUGH WHICH DOOR. Every service function takes an actor;
 * the doors only build it.
 *
 *   ui         a person in the screen (Suite cookie; server action or page)
 *   api-key    a USER key of this Lab, or a Beyondles key with a person: acts as that person
 *   on-behalf  another Beyondles product with a platform-signed token
 *              (a person, a private agent's owner, or nobody), or a Beyondles
 *              key without a person, whichever header it came in
 *   worker     a WORKER key of this Lab: nobody behind it, organisation rows only.
 *              Never a Beyondles key (Dev #453): scheduled work opens for this word
 *
 * "No person" is decided HERE and nowhere else: `personUserId` is `null` for
 * a worker key and for a token without a person (organisation or collection
 * agent). The container default and the audit form follow from it.
 */

export type Door = "ui" | "api-key" | "on-behalf" | "worker";

export interface Actor {
  door: Door;
  organisationId: string;
  /** The context of the container rule. Services on the access lists use `caller`. */
  access: AccessContext;
  /** Who asks, for the access lists (Dev #453): built by the door, never put together by hand. */
  caller: Caller;
  /** The person on whose behalf this happens, or `null` = nobody. */
  personUserId: string | null;
  /** The person's Suite token (screen only): the strongest audit form. */
  sessionToken: string | null;
  /** What the credential may do. People in the screen hold every scope; their limit is the container rule. */
  scopes: GrantedScopes;
  /** For logs: key id, `obo:<jti>` or `session`. */
  credentialId: string;
  /** The calling product of an on-behalf token, else `null`. */
  callingProduct: string | null;
  /**
   * The agent behind an on-behalf token (`private`, `collection`,
   * `organisation`), else `null`. A private agent acts in its owner's view,
   * but it is still an agent: decisions that need a human (erasing a data
   * subject's records, docs/FRAME.md 9.4) refuse every agent.
   */
  agentLevel: "private" | "collection" | "organisation" | null;
}

export function uiActor(ctx: {
  access: AccessContext;
  caller: Caller;
  organisationId: string;
  token: string | null;
}): Actor {
  return {
    door: "ui",
    organisationId: ctx.organisationId,
    access: ctx.access,
    caller: ctx.caller,
    personUserId: ctx.access.userId || null,
    sessionToken: ctx.token,
    scopes: [...ALL_SCOPES],
    credentialId: "session",
    callingProduct: null,
    agentLevel: null,
  };
}

function machineDoorOf(key: ApiKeyContext): Door {
  if (key.via === "on-behalf") return "on-behalf";
  if (key.kind !== "worker") return "api-key";
  // A Beyondles key outlives its person (contract 18.1): going on is not gaining.
  return key.beyondlesKeyId === null ? "worker" : "on-behalf";
}

export function machineActor(key: ApiKeyContext): Actor {
  const door = machineDoorOf(key);
  return {
    door,
    organisationId: key.organisationId,
    access: key.access,
    caller: key.caller,
    personUserId:
      door === "worker"
        ? null
        : key.access.userId || key.createdByUserId || null,
    sessionToken: null,
    scopes: key.scopes,
    credentialId: key.keyId,
    callingProduct: key.onBehalf?.callingProduct ?? null,
    agentLevel: key.onBehalf?.agent?.level ?? null,
  };
}

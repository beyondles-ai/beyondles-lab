import "server-only";

import { leaving, personHadAccess } from "@/lib/access/lab-principals";
import { verifySuiteTokenState } from "@/lib/auth";
import { LAB_KEY } from "@/lib/lab";
import {
  AccessUnavailableError,
  type Caller,
} from "@/lib/platform-client/core/access-list";
import type { AccessServiceConfig } from "@/lib/platform-client/next/access-routes";
import { exportKeyEquals, exportKeyFromEnv } from "@/lib/platform-export-auth";
import { reassignKeyFromEnv } from "@/lib/platform-reassign-auth";
import {
  accessClient,
  callerOfPerson,
  getTokenAccess,
  localAccessContext,
  personCaller,
} from "@/lib/platform/access";
import { door } from "@/lib/platform/door";
import type { OnBehalfClaims } from "@/lib/platform/on-behalf";
import { checkOnBehalfToken } from "@/lib/tool-door/obo-door";
import { accessHealth } from "@/server/access/health";
import { countingKeysWithoutMaker } from "@/server/access/keys-without-maker";

/**
 * The proofs behind `/api/platform/access` and `/api/platform/offboarding`
 * (Dev #453, contract 13.7, HOST-CONTRACT 9.4). One purpose per proof: a key
 * that may move ownership opens nothing else, and a token that names a person
 * is no token of a service. A wrong proof is `false` or `null`; a proof nobody
 * could check throws, so that the answer is 503 and never "wrong".
 */

/** In constant time (sha256 of both sides). An unset key refuses everybody. */
function keyFits(expected: string | null, presented: string): boolean {
  return expected !== null && exportKeyEquals(expected, presented);
}

/** A classic token of another product for this Lab. An agent and a Beyondles key are no product. */
async function productToken(token: string): Promise<OnBehalfClaims | null> {
  const check = await checkOnBehalfToken(token, LAB_KEY);
  if (!check.ok) {
    if (check.status === 401) return null;
    throw new AccessUnavailableError(check.message);
  }
  const { claims } = check;
  // The four newer types name a run, a chat, a thing or a company key: never a product alone.
  if (claims.typ !== undefined && claims.typ !== "beyondles-obo+jwt")
    return null;
  const classic = claims as OnBehalfClaims;
  return classic.agt === undefined && classic.key === undefined
    ? classic
    : null;
}

async function serviceToken(
  token: string,
): Promise<{ organisationId: string; callingProduct: string } | null> {
  const claims = await productToken(token);
  return claims === null || claims.sub !== undefined
    ? null
    : { organisationId: claims.org, callingProduct: claims.cp };
}

/**
 * The caller comes from the verified claims, as at every other door. So a token
 * of Beyondles HorAIzon loses the admin roles of its person here as well: a
 * chat of an administrator gives no yes in the name of a place (contract 8.2,
 * 24z.22 m). The leak suite asks for it (tests/leak/register-door.test.ts).
 */
async function personToken(
  token: string,
): Promise<{ caller: Caller; callingProduct: string } | null> {
  const claims = await productToken(token);
  if (claims === null || claims.sub === undefined) return null;
  const access = await getTokenAccess(claims);
  if (access.ok) return { caller: access.caller, callingProduct: claims.cp };
  if (access.reason === "KEY_CHECK_UNAVAILABLE")
    throw new AccessUnavailableError();
  return null;
}

/** The person's own Suite token, checked exactly as the cookie is. */
async function userToken(token: string): Promise<Caller | null> {
  const found = await verifySuiteTokenState(token);
  if (found.state === "unavailable") throw new AccessUnavailableError();
  if (found.state !== "ok") return null;
  const { session } = found;
  if (door().state === "local")
    return personCaller(localAccessContext(session), { mode: "token" });

  const answer = await accessClient.me(token.trim());
  if (answer.status === "unavailable") throw new AccessUnavailableError();
  if (answer.status !== "ok") return null;
  if (
    answer.context.organisationId.toLowerCase() !==
    session.organisationId.toLowerCase()
  )
    throw new AccessUnavailableError();
  return personCaller(answer.context, { mode: "token" });
}

export const accessService: AccessServiceConfig = {
  reassignKey: (presented) => keyFits(reassignKeyFromEnv(), presented),
  readKey: (presented) => keyFits(exportKeyFromEnv(), presented),
  serviceToken,
  personToken,
  userToken,
  callerOf: (organisationId, userId) => callerOfPerson(organisationId, userId),
  health: accessHealth,
  personHadAccess,
  leaving: countingKeysWithoutMaker(leaving),
};

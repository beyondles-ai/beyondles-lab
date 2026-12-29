import "server-only";

import { db } from "@/lib/db";
import {
  AccessUnavailableError,
  parsePrincipal,
  peopleBehind as peopleBehindOf,
  personsMay as personsMayOf,
  principalMay as principalMayOf,
  whoHears as whoHearsOf,
  type Caller,
  type PrincipalKind,
} from "@/lib/platform-client/core/access-list";
import {
  accessClient,
  callerOfPerson,
  companyKeyCaller,
  getApiKeyAccessContext,
} from "@/lib/platform/access";
import { door } from "@/lib/platform/door";
import { audienceSources } from "@/server/access/sources";

/**
 * People who are not asking right now (Dev #453, contract 24x.19 and 24x.21):
 * somebody a mail is meant for, somebody whose job was stored, somebody who
 * asked before a slow call. Everything here is judged by the lists as they are
 * at this moment.
 *
 * ONLY FOR THE SERVER'S OWN WORK. These answers say who has access, so no
 * route, page, action or browser file may import this file: a person could ask
 * it what a colleague sees (tests/unit/access-people.test.ts).
 *
 * "Unknown", `complete: false` and `AccessUnavailableError` all mean that
 * somebody could not be asked. Tell those who are named, wait for the rest,
 * delete nothing. All of this asks the network: never inside a transaction.
 */

type Question<Of extends (sources: never, question: never) => unknown> =
  Parameters<Of>[1];

/** May these persons still do `min` with these things? "yes", "no" or "unknown" for each pair. */
export const personsMay = (question: Question<typeof personsMayOf>) =>
  personsMayOf(audienceSources, question);

/** The same for one person, the company or a company key that a job was stored for. */
export const principalMay = (question: Question<typeof principalMayOf>) =>
  principalMayOf(audienceSources, question);

/** Everybody behind the list of a thing who really has `min` now. */
export const peopleBehind = (question: Question<typeof peopleBehindOf>) =>
  peopleBehindOf(audienceSources, question);

/** Who hears about a thing: its owner, else the managers of its place. */
export const whoHears = (ref: Question<typeof whoHearsOf>) =>
  whoHearsOf(audienceSources, ref);

/**
 * Who set up a stored job. There is no "company": such a job uses a named read (contract 24x.10).
 *
 * - `person`: at the screen. The job runs with everything he may do, also as an admin.
 * - `key`: a key of this Lab. It is looked up again at every run.
 * - `member`: a person who came by an outside program or by a Beyondles key, so
 *   whenever `caller.actsAsMember` is set and the key is none of this Lab. Store
 *   `keyId` and `scopes` of that caller as they are. As `person` the job would
 *   wake up with the admin roles the call did not have.
 */
export type StoredStarter =
  | { kind: "person"; userId: string }
  | { kind: "key"; keyId: string }
  | {
      kind: "member";
      userId: string;
      keyId: string | null;
      scopes: readonly string[] | null;
    };

async function hasProduct(organisationId: string): Promise<boolean> {
  const { organisationHasProduct } = audienceSources;
  if (organisationHasProduct === undefined)
    throw new AccessUnavailableError(
      "audienceSources has no organisationHasProduct, so nobody can tell.",
    );
  return organisationHasProduct(organisationId);
}

/**
 * The starter of a stored job as he is now, to run the job with his rights. A
 * key is one of this Lab and of this organisation; a personal key answers with
 * its person as a member, limited to the scopes of the key, as at the door. So does
 * a `member`. This Lab cannot look up a key of somebody else: when only that key or
 * sign-in ended, the job goes on until the person himself is gone.
 *
 * `null` = gone: the person left or lost this Lab, the key is revoked, frozen
 * or not there. Throws `AccessUnavailableError` when nobody can tell.
 */
export async function callerOfStored(
  organisationId: string,
  starter: StoredStarter,
): Promise<Caller | null> {
  if (starter.kind === "person")
    return callerOfPerson(organisationId, starter.userId);
  if (starter.kind === "member") {
    const { userId, keyId, scopes } = starter;
    return callerOfPerson(organisationId, userId, new Date(), {
      keyId,
      scopes,
    });
  }

  const key = await db.apiKey.findFirst({
    where: {
      id: starter.keyId,
      organisationId,
      revokedAt: null,
      frozenAt: null,
    },
    select: {
      id: true,
      kind: true,
      scopes: true,
      createdByUserId: true,
      createdAt: true,
    },
  });
  if (key === null || !(await hasProduct(organisationId))) return null;
  const { id, scopes } = key;
  if (key.kind === "WORKER")
    return companyKeyCaller({ id, organisationId, scopes });

  if (key.createdByUserId === null) return null;
  // As of the day the key was made: a token floor of its person above that ends the key.
  return callerOfPerson(organisationId, key.createdByUserId, key.createdAt, {
    keyId: id,
    scopes: [...scopes],
  });
}

/* ------------------------------------------------- the same caller, asked again */

/** What says how a call came in, and is no fact about a person. It stays; everything else is asked again. */
const OF_THE_WAY: readonly PrincipalKind[] = [
  "cap",
  "runs",
  "svc",
  "key",
  "thing",
];

const kindOf = (principal: string) => parsePrincipal(principal)?.kind;

/** The old caller with the principals of today. */
function withPrincipals(caller: Caller, today: readonly string[]): Caller {
  const kept = caller.principals.filter((one) => {
    const kind = kindOf(one);
    return kind !== undefined && OF_THE_WAY.includes(kind);
  });
  return {
    ...caller,
    principals: Object.freeze([...new Set([...today, ...kept])].sort()),
  };
}

/**
 * The person whose view the caller has. An agent of the old kind names its
 * owner beside `personUserId`, and sees his private things all the same.
 */
const personBehind = (caller: Caller): string | null =>
  caller.personUserId ??
  (caller.reach === "agt:private" ? caller.capabilityOwnerUserId : null);

/**
 * Asks the platform now, past the memory of 60 seconds: the answer from before
 * the slow call would say nothing about what happened during it. The new answer
 * is remembered, so whoever asks next gets it too.
 */
async function askPlatformNow(
  organisationId: string,
  userId: string,
): Promise<void> {
  const answer = await accessClient.userContext(organisationId, userId, {
    fresh: true,
  });
  if (answer.status === "unavailable" && answer.reason !== "not-configured")
    throw new AccessUnavailableError();
}

/**
 * Is whoever stood behind this caller still there? For `saveIfStill` and `showIfStill` alone. The
 * answer never replaces the old caller: built from the person it could carry the
 * admin roles a chat must not have, so both have to reach the level.
 *
 * `undefined` = neither a person nor a key stands behind the call. `null` = the
 * person left, or the key is dead. The two are never the same.
 *
 * `fromToken`: the key id in the caller is that of the platform or of another
 * product. This Lab cannot look it up; the token itself lives for minutes only.
 */
export async function askedAgain(
  caller: Caller,
  fromToken: boolean,
): Promise<Caller | null | undefined> {
  const { organisationId, keyId } = caller;
  const person = personBehind(caller);
  if (person === null && keyId === null) return undefined;
  // Development without a platform: there is nobody to ask, and the door built the caller alone.
  if (
    person !== null &&
    door().state === "local" &&
    (keyId === null || fromToken)
  )
    return { ...caller };
  if (person !== null) await askPlatformNow(organisationId, person);

  if (keyId !== null && !fromToken) {
    const now = await callerOfStored(organisationId, { kind: "key", keyId });
    return now === null ? null : withPrincipals(caller, now.principals);
  }
  if (person === null)
    return (await hasProduct(organisationId)) ? caller : null;

  const now = await callerOfPerson(organisationId, person);
  if (now !== null) return withPrincipals(caller, now.principals);
  if (caller.callerKind !== "run") return null;
  // As at the door (contract 3.4): what a capability got by name outlives its owner's access to
  // this Lab, but not his membership.
  const why = await getApiKeyAccessContext({
    keyId: "",
    kind: "user",
    organisationId,
    createdByUserId: person,
    mintedAt: new Date(),
  });
  if (why.ok || why.reason !== "KEY_OWNER_NO_ACCESS") return null;
  return {
    ...caller,
    principals: caller.principals.filter((one) => kindOf(one) === "cap"),
  };
}

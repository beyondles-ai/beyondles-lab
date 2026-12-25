import type { Actor } from "@/lib/actor";
import { BASE_SCOPES, FULL_ACCESS } from "@/lib/doors/scopes";
import { isProductAdmin } from "@/lib/platform/access";
import { ServiceError } from "@/lib/service-errors";

/**
 * THE PLATFORM OPERATOR: who may do something in this Lab that counts for all
 * customers at once (a shared catalogue, a figure over the whole platform).
 *
 * `PLATFORM_OPERATOR_ORGANISATION_IDS` names the organisations, separated by
 * commas. Not set or empty = nobody. No other setting stands in for it, so a
 * Lab that needs it sets it on its server as a step of its release.
 *
 * It gives NO right on anything that carries an access list: a customer's
 * private note stays "not found" for the operator too.
 *
 * In the manifest such a function carries the level
 * `{ kind: "role", needs: "platform-operator" }`.
 *
 * Without `server-only`, like `door.ts`: jobs and pure unit tests load it.
 */

type Env = Record<string, string | undefined>;

/** Written out as `process.env.NAME`: `tests/unit/deployment-env.test.ts` compares that form with Compose. */
function currentEnv(): Env {
  return {
    PLATFORM_OPERATOR_ORGANISATION_IDS:
      process.env.PLATFORM_OPERATOR_ORGANISATION_IDS,
  };
}

const ORGANISATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The setting that was complained about last: one line per process, not one per request. */
let reported: string | null = null;

/** Empty or not set = nobody. No fallback to any other setting. */
export function platformOperatorOrganisations(
  env: Env = currentEnv(),
): ReadonlySet<string> {
  const setting = env.PLATFORM_OPERATOR_ORGANISATION_IDS ?? "";
  const named = setting
    .split(",")
    .map((one) => one.trim().toLowerCase())
    .filter((one) => one !== "");
  const good = named.filter((one) => ORGANISATION_ID.test(one));
  if (good.length < named.length && reported !== setting) {
    reported = setting;
    // Never the value: somebody may have pasted a key into the wrong line.
    console.warn(
      `[operator] PLATFORM_OPERATOR_ORGANISATION_IDS: ${named.length - good.length} of ${named.length} values are no organisation id and are ignored.`,
    );
  }
  return new Set(good);
}

function ofOperator(actor: Actor, env: Env | undefined): boolean {
  const organisationId = actor.organisationId.toLowerCase();
  return (
    platformOperatorOrganisations(env).has(organisationId) &&
    actor.access.organisationId.toLowerCase() === organisationId &&
    actor.caller.organisationId.toLowerCase() === organisationId
  );
}

/**
 * An admin of this Lab, in an operator organisation, at the screen. Never a
 * chat, an agent, a personal key or a token, also not of the same admin: what
 * counts for all customers is decided by a person who sees the page.
 */
export function isPlatformOperator(actor: Actor, env?: Env): boolean {
  const { caller } = actor;
  return (
    actor.door === "ui" &&
    actor.personUserId !== null &&
    actor.agentLevel === null &&
    actor.callingProduct === null &&
    caller.callerKind === "human" &&
    caller.humanPresent &&
    caller.keyId === null &&
    caller.viaRef === null &&
    caller.emergency !== true &&
    isProductAdmin(actor.access) &&
    ofOperator(actor, env)
  );
}

/** 404, so a customer learns nothing. */
export function assertPlatformOperator(actor: Actor, env?: Env): void {
  if (!isPlatformOperator(actor, env)) throw notFound();
}

/**
 * For a scheduled run: a worker key of an operator organisation that carries
 * the scope the job names. Never for a screen.
 *
 * The scope has no default and must be the job's own. `read` and `write` stand
 * on every harmless key, and a key with full access (`*`) is older than the
 * scope: neither may start work over all customers. A refusal is a 404.
 */
export function assertOperatorJob(
  actor: Actor,
  scope: string,
  env?: Env,
): void {
  if (
    scope.trim() === "" ||
    scope === FULL_ACCESS ||
    (BASE_SCOPES as readonly string[]).includes(scope)
  )
    throw new Error("assertOperatorJob needs a scope of its own for this job.");
  const allowed =
    actor.door === "worker" &&
    actor.personUserId === null &&
    actor.caller.callerKind === "key" &&
    actor.scopes.includes(scope) &&
    ofOperator(actor, env);
  if (!allowed) throw notFound();
}

const notFound = () => new ServiceError("not_found", "Not found.");

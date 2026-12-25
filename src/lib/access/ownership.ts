import "server-only";

import { accessPlatform } from "@/lib/access/platform";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  AccessUnavailableError,
  AccessUsageError,
  isUuid,
  ownershipForCreate,
  type Caller,
  type CapabilityCircle,
  type Ownership,
} from "@/lib/platform-client/core/access-list";
import { callerOfPerson } from "@/lib/platform/access";
import { ServiceError } from "@/lib/service-errors";

/**
 * Who may see what a capability with the reach of the whole company creates.
 * Asked BEFORE the transaction. No answer is `null`: the thing then belongs to
 * the owner and the capability alone, which is narrower and can be widened.
 */
async function circleOf(caller: Caller): Promise<CapabilityCircle | null> {
  if (
    caller.callerKind !== "run" ||
    caller.reach !== "org" ||
    caller.capabilityId === null
  )
    return null;
  try {
    return await accessPlatform().capabilityCircle(
      caller.organisationId,
      caller.capabilityId,
    );
  } catch (error) {
    if (!(error instanceof AccessUnavailableError)) throw error;
    console.warn(
      `[access] circle=unavailable capability=${caller.capabilityId}: created for its owner only.`,
    );
    return null;
  }
}

export interface NewThing {
  insideParent: boolean;
  /**
   * What a worker key or a job creates of this type is for the whole
   * organisation, as it always was.
   */
  companyWide?: boolean;
  /**
   * A job makes something for ONE named person: it belongs to him, and the
   * product of the job gets its entry. Only for a caller of the kind
   * `service`, and never from a body.
   */
  forPersonUserId?: string;
  /**
   * The verified caller whose click this Lab's own service carries out, for
   * example an admin who puts a thing into the place of the Lab. For the
   * protocol only: it gives nobody a right. WHETHER HE MAY DO THAT IS NOT ASKED
   * HERE, the service checks his role first.
   */
  askedBy?: Caller;
}

/** Mistakes in the code of the Lab, so they throw. Dropped in silence, the thing would end up with somebody else. */
function checkNamedPeople(caller: Caller, options: NewThing): void {
  const { forPersonUserId, askedBy, insideParent } = options;
  const forPerson = "forPersonUserId" in options;
  const asked = "askedBy" in options;
  if (forPerson && asked)
    throw new Error("forPersonUserId and askedBy exclude each other.");
  if (forPerson) {
    if (caller.callerKind !== "service")
      throw new Error("Only a job creates something for a named person.");
    // The package answers for a contained thing first and would forget the wish.
    if (insideParent)
      throw new Error(
        "A contained thing belongs to the owner of its container, not to a named person.",
      );
    if (!isUuid(forPersonUserId?.toLowerCase()))
      throw new Error("forPersonUserId is the id of a person.");
  }
  if (
    asked &&
    (askedBy?.humanPresent !== true ||
      askedBy.personUserId === null ||
      askedBy.organisationId !== caller.organisationId)
  )
    throw new Error(
      "askedBy is the verified caller of a person who is present, in the same organisation.",
    );
}

/** Whose a new thing is and who is on its list, from the verified caller alone. */
export async function ownershipOfNew(
  caller: Caller,
  type: AccessType,
  options: NewThing,
): Promise<Ownership> {
  checkNamedPeople(caller, options);
  const forPersonUserId = options.forPersonUserId?.toLowerCase();
  if (
    forPersonUserId !== undefined &&
    (await callerOfPerson(caller.organisationId, forPersonUserId)) === null
  )
    throw new ServiceError(
      "forbidden",
      "This person has no access here, so nothing was created.",
    );
  const askedBy = options.askedBy?.personUserId;
  const machine =
    caller.callerKind === "key" || caller.callerKind === "service";
  const circle = options.insideParent ? null : await circleOf(caller);
  try {
    return ownershipForCreate(accessRegistry, caller, {
      type,
      insideParent: options.insideParent,
      companyWideToday: machine && options.companyWide === true,
      circle,
      ...(forPersonUserId === undefined ? {} : { forPersonUserId }),
      ...(askedBy ? { askedBy } : {}),
    });
  } catch (error) {
    // A caller nothing can belong to. Every other mistake is one of this code.
    if (error instanceof AccessUsageError && error.code === "NO_CREATE_RULE") {
      throw new ServiceError(
        "forbidden",
        "This credential cannot create anything here.",
      );
    }
    throw error;
  }
}

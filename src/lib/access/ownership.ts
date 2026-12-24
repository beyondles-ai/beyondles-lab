import "server-only";

import { accessPlatform } from "@/lib/access/platform";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  AccessUnavailableError,
  AccessUsageError,
  ownershipForCreate,
  type Caller,
  type CapabilityCircle,
  type Ownership,
} from "@/lib/platform-client/core/access-list";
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

/**
 * Whose a new thing is and who is on its list, from the verified caller alone.
 * `companyWide`: what a worker key or a job creates of this type is for the
 * whole organisation, as it always was.
 */
export async function ownershipOfNew(
  caller: Caller,
  type: AccessType,
  options: { insideParent: boolean; companyWide?: boolean },
): Promise<Ownership> {
  const machine =
    caller.callerKind === "key" || caller.callerKind === "service";
  const circle = options.insideParent ? null : await circleOf(caller);
  try {
    return ownershipForCreate(accessRegistry, caller, {
      type,
      insideParent: options.insideParent,
      companyWideToday: machine && options.companyWide === true,
      circle,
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

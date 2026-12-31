import "server-only";

import { headers } from "next/headers";

import { AccessError, lockedOf } from "@/components/share/access/endpoint";
import type {
  LockedDetails,
  NotAvailable,
} from "@/components/share/access/types";
import { withAccessTx } from "@/lib/access/executor";
import { openThing, type OpenedThing } from "@/lib/access/load";
import { accessLinkProofs } from "@/lib/access/platform";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  addressOf,
  type Caller,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { publicBaseUrl, selfBaseUrl } from "@/lib/self-address";

/** What the pages of one thing need: its level, the address to copy, and the locked page. */

type Ref = { type: AccessType; id: string };
/** `searchParams` of a page as far as they say how somebody came here. */
export type WayHere = { al?: string | string[]; via?: string | string[] };

export interface Locked {
  details: LockedDetails | NotAvailable;
  /** The proof that counted. A request for access has to bring it again. */
  way: { al: string } | { via: string };
}

/** The thing with the caller's level, or `null` for everything he does not see. */
export function openForPage(
  caller: Caller,
  { type, id }: Ref,
): Promise<OpenedThing | null> {
  return withAccessTx((sql) => openThing(sql, caller, type, id));
}

/**
 * The address behind "Copy link", with the proof that lets a colleague ask for
 * access. Only for a thing the person sees: the proof says that it exists.
 */
export function linkToCopyOf(ref: ThingRef & Ref): string {
  const link = accessRegistry.types[ref.type].link(ref.id);
  // Without a usable address of this Lab a path stays a path. Anything else that
  // is no address of the thing is not handed on.
  const address =
    addressOf(accessRegistry, ref, publicBaseUrl() ?? "") ??
    (/^\/(?!\/)/.test(link) ? link : "");
  return accessLinkProofs().address(address, ref);
}

export function linkToCopy({ thing }: OpenedThing): string {
  const { id, organisationId } = thing;
  return linkToCopyOf({ type: thing.type as AccessType, id, organisationId });
}

const one = (value: string | string[] | undefined): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/**
 * The page of a thing that `openForPage` did not find. `null` means the page
 * answers `notFound()`, as for an address that never existed.
 *
 * Whether the way here proves anything is decided by one place only, the route
 * `GET /api/access/<type>/<id>`. It is asked with the person's own cookie, and
 * just two of its answers may show something. Nothing here looks at the thing.
 */
export async function lockedThing(
  caller: Caller,
  { type, id }: Ref,
  from: WayHere,
): Promise<Locked | null> {
  const al = one(from.al);
  const via = one(from.via);
  // Only the cookie is passed on. Without this check a caller that came with
  // another proof next to it would be asked for as if a person sat there.
  if ((al === null && via === null) || !caller.humanPresent) return null;

  const incoming = await headers();
  const query = new URLSearchParams({
    ...(al === null ? {} : { al }),
    ...(via === null ? {} : { via }),
  });
  const response = await fetch(
    `${selfBaseUrl()}/api/access/${type}/${encodeURIComponent(id)}?${query}`,
    {
      headers: {
        accept: "application/json",
        cookie: incoming.get("cookie") ?? "",
      },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status >= 500)
    throw new Error(`The access route answered ${response.status}.`);
  if (response.status !== 403) return null;

  const { error } = (await response.json()) as {
    error?: { code?: string; details?: Record<string, unknown> };
  };
  const details = lockedOf(
    new AccessError(403, error?.code ?? "", error?.details ?? {}),
  );
  if (details === null) return null;
  const byLink =
    al !== null &&
    accessLinkProofs().proves(
      { type, id, organisationId: caller.organisationId },
      al,
    );
  if (byLink || via === null)
    return al === null ? null : { details, way: { al } };
  return { details, way: { via } };
}

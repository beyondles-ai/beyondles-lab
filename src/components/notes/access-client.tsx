"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import {
  AccessButton,
  LockedItem,
  LockedPage,
  OwnerLabel,
  useOwnerLabels,
  type LockedDetails,
  type NotAvailable,
  type OwnerLabels,
} from "@/components/share/access";
import { accessEndpoint } from "@/components/notes/access-endpoint";
import type { AccessType } from "@/lib/access/registry";
import { LAB_KEY, LAB_NAME } from "@/lib/lab";
import { SUPPORT_MAILTO } from "@/lib/suite-url";

/** The button "Access" of a note or a section. The dialog asks the server for everything it shows. */
export function ThingAccessButton({
  type,
  id,
  linkUrl,
}: {
  type: AccessType;
  id: string;
  linkUrl: string;
}) {
  const router = useRouter();
  return (
    <AccessButton
      thing={{ type, id }}
      endpoint={accessEndpoint}
      linkUrl={linkUrl}
      productName={LAB_NAME}
      supportHref={SUPPORT_MAILTO}
      // The page was built with the old rights, also the person's own.
      onChanged={() => router.refresh()}
    />
  );
}

/** What stands in place of a thing the person came to with a proof, but may not see. */
export function LockedThing({
  type,
  id,
  details,
  way,
}: {
  type: AccessType;
  id: string;
  details: LockedDetails | NotAvailable;
  way: { al: string } | { via: string };
}) {
  const props = {
    thing: { product: LAB_KEY, type, id },
    details,
    endpoint: accessEndpoint,
  };
  return "al" in way ? (
    <LockedPage {...props} al={way.al} />
  ) : (
    <LockedItem {...props} via={way.via} />
  );
}

const Owners = createContext<OwnerLabels>({});

/** Asks once for the owners of a whole list; `NoteOwner` shows one of them. */
export function NoteOwners({
  ids,
  children,
}: {
  ids: string[];
  children: ReactNode;
}) {
  const owners = useOwnerLabels(
    accessEndpoint,
    ids.map((id) => ({ type: "note", id })),
  );
  return <Owners.Provider value={owners}>{children}</Owners.Provider>;
}

/** Whose note it is. Nothing on own notes and until the names are there. */
export function NoteOwner({ id }: { id: string }) {
  return (
    <OwnerLabel thing={{ type: "note", id }} owners={useContext(Owners)} />
  );
}

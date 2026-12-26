"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { accessEndpoint } from "@/components/access/access-endpoint";
import {
  AccessButton,
  LockedItem,
  LockedPage,
  OwnerLabel,
  useOwnerLabels,
  type AccessButtonProps,
  type LockedDetails,
  type NotAvailable,
  type OwnerLabels,
} from "@/components/share/access";
import type { AccessType } from "@/lib/access/registry";
import { LAB_KEY, LAB_NAME } from "@/lib/lab";
import { SUPPORT_MAILTO } from "@/lib/suite-url";

/** The button "Access" of a thing. The dialog asks the server for everything it shows. */
export function ThingAccessButton({
  type,
  id,
  linkUrl,
  slots,
  refusals,
}: {
  type: AccessType;
  id: string;
  linkUrl: string;
  /** A block of the Lab in the dialog: what sharing this means here. Never a rule. */
  slots?: AccessButtonProps["slots"];
  /** The Lab's own reasons to refuse a change, by code, in the language of the page. */
  refusals?: AccessButtonProps["refusals"];
}) {
  const router = useRouter();
  return (
    <AccessButton
      thing={{ type, id }}
      endpoint={accessEndpoint}
      linkUrl={linkUrl}
      productName={LAB_NAME}
      supportHref={SUPPORT_MAILTO}
      slots={slots}
      refusals={refusals}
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

/** Asks once for the owners of a whole list, of one type or several; `ThingOwner` shows one of them. */
export function ThingOwners({
  things,
  children,
}: {
  things: { type: AccessType; id: string }[];
  children: ReactNode;
}) {
  const owners = useOwnerLabels(accessEndpoint, things);
  return <Owners.Provider value={owners}>{children}</Owners.Provider>;
}

/** Whose thing it is. Nothing on own things and until the names are there. */
export function ThingOwner({ type, id }: { type: AccessType; id: string }) {
  return <OwnerLabel thing={{ type, id }} owners={useContext(Owners)} />;
}

"use client";

import { useRouter } from "next/navigation";

import { accessEndpoint } from "@/components/access/access-endpoint";
import { TrashView } from "@/components/share/access";
import type { AccessType } from "@/lib/access/registry";

/**
 * The shared trash with its own loading, empty and error state. It asks the
 * server what this person may see in it.
 */
export function TrashList({
  types,
  refusals,
}: {
  /** `trashTypes()`, from the page. */
  types: AccessType[];
  /** The Lab's own reasons not to restore or delete something, by code, in the language of the page. */
  refusals?: Readonly<Record<string, string>>;
}) {
  const router = useRouter();
  return (
    <TrashView
      endpoint={accessEndpoint}
      types={types}
      refusals={refusals}
      onChanged={() => router.refresh()}
    />
  );
}

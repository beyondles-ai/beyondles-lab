"use client";

import { useRouter } from "next/navigation";

import { TrashView } from "@/components/share/access";
import { accessEndpoint } from "@/components/notes/access-endpoint";
import type { AccessType } from "@/lib/access/registry";

/** The types of this Lab, in the order the trash lists them. */
const TYPES: AccessType[] = ["note", "note_section"];

/** The shared trash with its own loading, empty and error state. It asks the server what this person may see in it. */
export function TrashList() {
  const router = useRouter();
  return (
    <TrashView
      endpoint={accessEndpoint}
      types={TYPES}
      onChanged={() => router.refresh()}
    />
  );
}

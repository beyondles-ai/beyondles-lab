import "server-only";

import { accessRegistry, type AccessType } from "@/lib/access/registry";

/**
 * The types of this Lab that can lie in the trash, in the order of its registry
 * (contract 14). The trash page hands them to `TrashList`: the registry itself
 * holds server code and never goes to the browser.
 */
export const trashTypes = (): AccessType[] =>
  (Object.keys(accessRegistry.types) as AccessType[]).filter(
    (type) => accessRegistry.types[type].trashable !== false,
  );

/** Is there a trash at all? A Lab without such a type shows no way to it. */
export const hasTrash = (): boolean => trashTypes().length > 0;

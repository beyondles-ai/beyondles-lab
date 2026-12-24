import { createAccessEndpoint } from "@/components/share/access";

/**
 * The access routes of this Lab for the browser (`/api/access`). An object of
 * functions cannot travel from a server page to a client component, so every
 * client component of the notes takes it from here.
 */
export const accessEndpoint = createAccessEndpoint();

import { accessRoutes } from "@/server/access/routes";

/**
 * The access lists for the pages of this Lab: dialog, trash, requests,
 * consents, people (contract 13 and 14). Signed in by the Suite cookie; a write
 * needs a person at the screen of this site. See src/server/access/routes.ts.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const { GET, POST, PUT, DELETE } = accessRoutes.all;

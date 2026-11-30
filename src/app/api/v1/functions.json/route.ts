import { functionCatalogueResponse } from "@/lib/doors/catalogue";
import { functionCatalogue } from "@/server/function-catalogue";

/**
 * `GET /api/v1/functions.json` — the function catalogue of this Lab (card
 * #495): its areas, extra scopes and every function with a machine door, for
 * the Suite's key screen. Generated from the functions manifest
 * (`src/server/function-catalogue.ts`). PUBLIC like `openapi.json`: it
 * describes the Lab's surface, never tenant data. Cached for 5 minutes.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return functionCatalogueResponse(functionCatalogue());
}

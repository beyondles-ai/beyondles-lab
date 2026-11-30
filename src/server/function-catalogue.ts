import { AREAS } from "@/lib/areas";
import {
  buildFunctionCatalogue,
  type FunctionCatalogue,
  type FunctionCatalogueInput,
  type LocalisedText,
} from "@/lib/doors/catalogue";
import { LAB_KEY, LAB_NAME } from "@/lib/lab";
import { TOOL_DEFINITIONS } from "@/lib/mcp/catalog";
import { BASE_SCOPES, SCOPE_MODEL, SCOPE_TEXTS } from "@/lib/scopes";
import { FUNCTIONS } from "@/server/functions.manifest";

/**
 * The FUNCTION CATALOGUE of this Lab (card #495): its areas, its extra
 * scopes with texts and flags, and every function with a machine door, all
 * built from the manifest, `src/lib/areas.ts`, `src/lib/scopes.ts` and the
 * MCP catalogue's titles. Nothing is kept by hand anywhere else.
 *
 *  - `GET /api/v1/functions.json` serves it (public, like `openapi.json`).
 *  - `src/instrumentation.ts` pushes it to the platform at start and every
 *    6 hours (`PUT <PLATFORM_API_URL>/api/registry/self/functions` with
 *    `PLATFORM_API_KEY`); the Suite's key screen shows it from there.
 *  - The parity test asserts `manifestProblems(catalogueInput())` is empty.
 *
 * Left out of the document by the shared rule: screen-only functions, worker
 * functions and functions without a scope. They still need an area.
 */

/** Function titles: the MCP tool's German and English title. */
const TOOL_TITLES: Record<string, LocalisedText> = Object.fromEntries(
  TOOL_DEFINITIONS.map((tool) => [
    tool.name,
    { en: tool.title.en, de: tool.title.de },
  ]),
);

export function catalogueInput(): FunctionCatalogueInput {
  return {
    product: LAB_KEY,
    name: LAB_NAME,
    functions: FUNCTIONS,
    areas: AREAS,
    baseScopes: BASE_SCOPES,
    scopes: SCOPE_TEXTS,
    // Every name the Lab checks anywhere. The legacy marker `*` is not a
    // scope name and stays out.
    vocabulary: SCOPE_MODEL.ALL_SCOPES,
    toolTitles: TOOL_TITLES,
  };
}

export function functionCatalogue(): FunctionCatalogue {
  return buildFunctionCatalogue(catalogueInput());
}

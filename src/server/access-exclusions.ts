import type { ReasonList } from "@/lib/doors/access-checks";

/**
 * Handlers below `src/app/api` that belong to no function of the manifest, each
 * with the reason (check "access 3" of `tests/unit/parity.test.ts`). Lab-owned.
 *
 * A route that reads or changes things of a customer belongs into the manifest,
 * not here. The key is `"POST /api/x"`; `"/api/x"` alone stands for every method
 * and is only for a file whose handlers come from one shared table. An entry
 * nothing needs any more fails the check.
 */
const ACCESS =
  "The shared access routes (contract 13): each one checks the caller, his level and the proof itself.";
const FEED =
  "The bell of the shared notification door: a person's own messages, read from the platform with his cookie.";
const MCP =
  "The MCP door itself: every tool behind it is a function of the manifest and is checked there.";
const PLATFORM =
  "Called by the platform with its own key; the person or organisation is named in the call and checked.";

export const ACCESS_EXCLUSIONS: ReasonList = {
  "/api/access/{...path}": ACCESS,
  "/api/platform/access/{...path}": ACCESS,
  "/api/platform/offboarding/{...path}":
    "The shared offboarding steps (contract 15): the platform's reassign key and the acting admin's token.",
  "/api/platform-notifications/{...path}": FEED,
  "GET /api/mcp": MCP,
  "POST /api/mcp": MCP,
  "DELETE /api/mcp": MCP,
  "GET /api/mcp/describe":
    "The list of tools for a signed-in key, no data of a customer.",
  "GET /api/health":
    "State of the process, numbers and yes or no only, no data of a customer.",
  "GET /api/embed-policy":
    "Which pages may show this Lab in a frame; asked by the middleware, no data of a customer.",
  "GET /api/v1/functions.json":
    "The public function catalogue, the same for everybody.",
  "GET /api/v1/openapi.json":
    "The public description of the API, the same for everybody.",
  "GET /api/platform/brain-status": PLATFORM,
  "GET /api/platform/export": PLATFORM,
  "DELETE /api/platform/member": PLATFORM,
  "DELETE /api/platform/organisation": PLATFORM,
  "POST /api/platform/reassign-owner": PLATFORM,
};

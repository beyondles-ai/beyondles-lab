import { NextResponse, type NextRequest } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { callLogSub, MCP_DISABLED_MESSAGE, mcpEnabled, requireApiKey, type ApiKeyContext } from "@/lib/api-auth";
import { ApiError } from "@/lib/api-errors";
import { discoveryChallenge } from "@/lib/bearer-door";
import { BEARER_VERIFIERS } from "@/lib/bearer-verifiers";
import { createMcpServer, resolveSelfBaseUrl, type McpCredential } from "@/lib/mcp/server";
import { readCredential } from "@/lib/credential";

/**
 * `POST /api/mcp` — the Lab as a tool for agents, over HTTP.
 *
 * Streamable HTTP, stateless (`sessionIdGenerator: undefined`), JSON answers
 * (`enableJsonResponse: true`). The credential is checked BEFORE anything
 * else; the route is on the middleware's public list because an agent has no
 * Suite cookie. Its security boundary is `requireApiKey`, the same as
 * `/api/v1`: an `x-api-key` (a key of this Lab or a Beyondles key), or an
 * on-behalf token the platform signed for this Lab (connection layer
 * contract, stage 6; door contract in `src/lib/doors/door-contract.md`).
 *
 * Nothing else happens here: no Prisma, no service. The tools call the own
 * `/api/v1` with exactly the credential this request carried
 * (`src/lib/mcp/server.ts`).
 */
export const dynamic = "force-dynamic";

function jsonRpcError(
  status: number,
  code: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): NextResponse {
  return NextResponse.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { ...headers, "Cache-Control": "no-store" } },
  );
}

/** HTTP status of a refusal → JSON-RPC error code (contract stage 6, 2.4). */
function rpcCodeFor(status: number): number {
  if (status === 400) return -32600;
  if (status === 401) return -32001;
  if (status === 403) return -32002;
  if (status === 429) return -32029;
  if (status === 503) return -32003;
  return -32603;
}

const ACCEPT = "application/json, text/event-stream";

/**
 * Streamable HTTP demands that the client accepts BOTH answer forms; the SDK
 * answers 406 otherwise. `curl` sends an Accept that names neither, so a
 * hand check would fail for the wrong reason. Missing forms are ADDED.
 */
async function withAcceptHeader(request: NextRequest): Promise<Request> {
  const accept = request.headers.get("accept") ?? "";
  if (accept.includes("application/json") && accept.includes("text/event-stream")) return request;
  const headers = new Headers(request.headers);
  headers.set("accept", ACCEPT);
  return new Request(request.url, { method: "POST", headers, body: await request.text() });
}

/** Exactly the credential that was accepted, for the self-call. Never both. */
function receivedCredential(request: Request, key: ApiKeyContext): McpCredential {
  // readCredential already ran (and passed) in requireApiKey. A Lab key sent as
  // Bearer is forwarded in x-api-key, so the self-call sees one plain key.
  const credential = readCredential(request);
  if (key.via === "on-behalf" || key.via === "bearer") {
    // An on-behalf token or a registered bearer token goes on unchanged.
    const token =
      credential.kind === "on-behalf" || credential.kind === "registered-bearer" ? credential.token : "";
    return { header: "authorization", value: `Bearer ${token}` };
  }
  return { header: "x-api-key", value: credential.kind === "key" ? credential.value : "" };
}

/**
 * The headers of a refusal. A 401 of this door always points an MCP client to
 * the Lab's sign-in when the Lab registered an OAuth door for `mcp`
 * (src/lib/bearer-verifiers.ts): the challenge the credential check set, else
 * the door's discovery challenge (also for an unknown key or token). A browser
 * client may read it. Without such a door nothing is added.
 */
function refusalHeaders(status: number, headers: Readonly<Record<string, string>> = {}): Record<string, string> {
  const out: Record<string, string> = { ...headers };
  if (status === 401 && !Object.keys(out).some((k) => k.toLowerCase() === "www-authenticate")) {
    const challenge = discoveryChallenge(BEARER_VERIFIERS, "mcp");
    if (challenge) out["WWW-Authenticate"] = challenge;
  }
  const challenge = Object.entries(out).find(([k]) => k.toLowerCase() === "www-authenticate")?.[1] ?? "";
  if (/(^|[\s,])resource_metadata=/.test(challenge)) out["Access-Control-Expose-Headers"] = "WWW-Authenticate";
  return out;
}

export async function POST(request: NextRequest): Promise<Response> {
  if (!mcpEnabled()) return jsonRpcError(503, -32000, `mcp_disabled: ${MCP_DISABLED_MESSAGE}`);
  let key: ApiKeyContext;
  try {
    key = await requireApiKey(request);
  } catch (error) {
    if (error instanceof ApiError) {
      return jsonRpcError(error.status, rpcCodeFor(error.status), error.message, refusalHeaders(error.status, error.headers));
    }
    console.error("[mcp] credential check failed:", error);
    return jsonRpcError(500, -32603, "Internal error in the MCP endpoint.");
  }

  const server = createMcpServer({
    baseUrl: resolveSelfBaseUrl(),
    credential: receivedCredential(request, key),
    caller: {
      // The shared call log knows two kinds; a registered bearer acts as a USER key of its person.
      via: key.via === "bearer" ? "api-key" : key.via,
      callingProduct: key.onBehalf?.callingProduct ?? null,
      organisationId: key.organisationId,
      userId: callLogSub(key),
      agentLevel: key.onBehalf?.agent?.level ?? null,
      tokenId: key.onBehalf?.tokenId ?? null,
      keyId: key.beyondlesKeyId,
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(await withAcceptHeader(request));
  } catch (error) {
    console.error("[mcp] request failed:", error);
    return jsonRpcError(500, -32603, "Internal error in the MCP endpoint.");
  } finally {
    await server.close().catch((error: unknown) => console.error("[mcp] server close failed:", error));
    await transport.close().catch((error: unknown) => console.error("[mcp] transport close failed:", error));
  }
}

/** GET/DELETE belong to the session mechanics of Streamable HTTP; stateless has none. */
export function GET(): NextResponse {
  return jsonRpcError(405, -32601, "This MCP endpoint is stateless — use POST.");
}

export function DELETE(): NextResponse {
  return jsonRpcError(405, -32601, "This MCP endpoint is stateless — nothing to end.");
}

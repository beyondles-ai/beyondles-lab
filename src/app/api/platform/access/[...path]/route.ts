import { accessRoutes } from "@/server/access/routes";

/**
 * What other products and the platform ask about the access lists (contract
 * 13.7). No cookie: every route checks its own key or token first.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const { GET, POST, PUT, DELETE } = accessRoutes.service;

import { accessRoutes } from "@/server/access/routes";

/**
 * The three steps of the platform when a person leaves (contract 18.1), proven
 * by `PLATFORM_REASSIGN_KEY`.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const { GET, POST, PUT, DELETE } = accessRoutes.offboarding;

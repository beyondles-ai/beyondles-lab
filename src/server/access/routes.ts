import "server-only";

import { resolveLocale } from "@/i18n/locale";
import { withAccessTx } from "@/lib/access/executor";
import { asksBeforeOutside } from "@/lib/access/jobs-wait";
import {
  checkLabGroups,
  labGroupLabels,
  labGroups,
  membersOf,
} from "@/lib/access/lab-principals";
import { accessChanged } from "@/lib/access/loop";
import { accessLinkSecret, accessPlatform } from "@/lib/access/platform";
import { accessRegistry } from "@/lib/access/registry";
import { getAuthToken } from "@/lib/auth";
import {
  createAccessRoutes,
  type RouteHandlers,
} from "@/lib/platform-client/next/access-routes";
import { requireEmergencyCaller, requireSessionCaller } from "@/lib/rbac";
import {
  callerMayWrite,
  guarded,
  outsideRequest,
  platformMayWrite,
  routeTransaction,
  serviceMayWrite,
} from "@/server/access/maintenance";
import { accessProducts } from "@/server/access/products";
import { accessService } from "@/server/access/service";
import { accessLog, pendingSources } from "@/server/access/sources";

/**
 * The access routes of this Lab (Dev #453): the dialog, trash, requests and
 * consents under `/api/access`, and what other services ask under
 * `/api/platform/access` and `/api/platform/offboarding`. The handlers are the
 * shared ones; this file only hands in who asks and where the rows are.
 *
 * Built once at module scope, because the limits are counted in it.
 */
const routes = createAccessRoutes({
  registry: asksBeforeOutside(accessRegistry),
  caller: callerMayWrite(requireSessionCaller),
  emergency: callerMayWrite(requireEmergencyCaller),
  userToken: async () => (await getAuthToken())?.trim() || null,
  transaction: routeTransaction((work) => withAccessTx((sql) => work(sql))),
  platform: platformMayWrite(accessPlatform()),
  // The neighbours (`products.ts`): a departure asks them who else can use what works with the
  // leaver's private things (contract 18.1), the dialog names them, a link can be proven by them.
  products: accessProducts(),
  linkSecret: accessLinkSecret(),
  pending: pendingSources,
  membersOf,
  labGroupLabels,
  checkLabGroups,
  labGroups,
  onChanged: outsideRequest(accessChanged),
  service: serviceMayWrite(accessService),
  language: () => resolveLocale(),
  log: accessLog,
});

export const accessRoutes: Record<
  "all" | "service" | "offboarding",
  RouteHandlers
> = {
  all: guarded(routes.all, "/api/access"),
  service: guarded(
    routes.service,
    "/api/platform/access",
    undefined,
    Object.values(accessRegistry.types).some(
      (type) => type.sources !== undefined,
    ),
  ),
  offboarding: guarded(
    routes.offboarding,
    "/api/platform/offboarding",
    (request) =>
      accessService.reassignKey(request.headers.get("x-api-key") ?? ""),
  ),
};

import { getAuthToken } from "@/lib/auth";
import { createNotificationRoutes } from "@/lib/notifications/next/routes";

/**
 * Same-origin routes of the notification bell (docs/FRAME.md 9.7, platform-api
 * docs/notify.md B.11.2). The browser never calls the platform: the bell of the
 * shared frame asks this route, which takes the person's Suite token from the
 * session cookie (the Lab's own reader, `getAuthToken`) and passes the call to
 * the platform's notification door with the Lab's service key.
 *
 * The route checks the session itself and answers 401 without one, so
 * `src/middleware.ts` lists `/api/platform-notifications` as a public path (a
 * redirect to the Suite login would break a background `fetch`). Settings
 * routes are not mounted here: they exist in the Suite only, the bell links
 * to them.
 *
 * The handlers are wrapped once so that Next 15's route type check sees the
 * `params` promise it requires (the shared factory also accepts the plain
 * object of Next 14).
 */
export const dynamic = "force-dynamic";

const routes = createNotificationRoutes({
  getToken: async () => (await getAuthToken()) ?? null,
});

type Context = { params: Promise<{ path?: string[] }> };

export const GET = (request: Request, context: Context) => routes.GET(request, context);
export const POST = (request: Request, context: Context) => routes.POST(request, context);
export const PUT = (request: Request, context: Context) => routes.PUT(request, context);
export const DELETE = (request: Request, context: Context) => routes.DELETE(request, context);

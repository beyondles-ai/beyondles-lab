import { getAuthToken, getSessionState } from "@/lib/auth";
import { createNotificationRoutes } from "@/lib/notifications/next/routes";

/**
 * Same-origin routes of the notification bell (docs/FRAME.md 9.7, platform-api
 * docs/notify.md B.11.2). The browser never calls the platform: the bell of the
 * shared frame asks this route, which takes the person's Suite token from the
 * session cookie (the Lab's own reader, `getAuthToken`) and passes the call to
 * the platform's notification door with the Lab's service key.
 *
 * The route forwards only after the Lab's own session check (`getSession`)
 * passed: a forged or expired cookie gets a local 401 and the platform is
 * never called with it next to the Lab's service key. Because the route
 * answers 401 itself,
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

/** 401 without a session the Lab itself accepts, 503 when the Suite could not be asked; no platform call. */
async function withSession(
  handler: (request: Request, context: Context) => Promise<Response>,
  request: Request,
  context: Context,
): Promise<Response> {
  const session = await getSessionState();
  if (session.state === "unavailable") {
    return Response.json(
      { success: false, error: { code: "UNAVAILABLE", message: "Notifications could not be loaded right now; try again later." } },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } },
    );
  }
  if (session.state !== "ok") {
    return Response.json(
      { success: false, error: { code: "UNAUTHENTICATED", message: "Sign in to see notifications." } },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  return handler(request, context);
}

export async function GET(request: Request, context: Context) {
  return withSession(routes.GET, request, context);
}

export async function POST(request: Request, context: Context) {
  return withSession(routes.POST, request, context);
}

export async function PUT(request: Request, context: Context) {
  return withSession(routes.PUT, request, context);
}

export async function DELETE(request: Request, context: Context) {
  return withSession(routes.DELETE, request, context);
}

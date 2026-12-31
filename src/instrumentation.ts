/**
 * Boot check, run ONCE when the Node server starts (Next.js instrumentation).
 *
 * 1. A production process with `JWT_SECRET` and without `ALLOW_LOCAL_JWT`
 *    REFUSES TO START (throws). See `src/lib/jwt-guard.ts`.
 * 2. The state of the access door, reported once in the shared wording
 *    (`reportDoorOnce`): one loud line when the Suite is configured but the
 *    platform door is not, so the operator sees why nobody gets in.
 *    `/api/health` reports the same as `access: "unconfigured"`.
 * 3. Self-registration at the platform registry (`src/lib/platform/register.ts`),
 *    in the background: the Lab appears in the Suite without a manual
 *    migration. Never blocks the start, does nothing without a platform door.
 * 4. The function catalogue (card #495, `src/lib/platform/function-catalogue.ts`):
 *    pushed to the platform now and every 6 hours, so the Suite's key screen
 *    shows this Lab's areas and functions. Same rules as 3; nothing during
 *    `next build`.
 * 5. The notification types of this Lab (`src/lib/notification-types.ts`) are
 *    registered at the platform's notification door, idempotently, on every
 *    start of this web process (the ONE registering process, never the worker
 *    route), only AFTER the self-registration (3.) has answered: the door
 *    refuses a Lab that is not yet a registry product. Never blocks the start,
 *    never throws (docs/FRAME.md 9.7). A Lab without member events removes this
 *    item together with the notification block below.
 * 6. The deliverer of the access events (Dev #453, `src/server/access/outbox.ts`):
 *    messages and the platform's audit log for every change of a list. One
 *    unref'd loop per process, never during `next build` or a test run.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertProductionEnvSane } = await import("@/lib/jwt-guard");
  const { reportDoorOnce } = await import("@/lib/platform-client/core/config");
  const { door } = await import("@/lib/platform/door");
  const { LAB_NAME } = await import("@/lib/lab");
  const { registerInBackground } = await import("@/lib/platform/register");
  const { startCataloguePublisher } =
    await import("@/lib/platform/function-catalogue");

  assertProductionEnvSane();
  reportDoorOnce(door(), LAB_NAME);
  // Timers are unref'd and it never throws; without a platform door it does nothing.
  startCataloguePublisher();

  // Steps that wait for the self-registration's answer, in order. Each step
  // catches everything itself.
  const afterRegistration: Array<() => Promise<void>> = [];

  // Notification types (item 5). Inside a literal `=== "nodejs"` test on
  // purpose: the Edge compile then drops the import (an early `return` does
  // not), and the notifications module reads `node:crypto`.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    afterRegistration.push(async function registerNotificationTypesOnStart() {
      try {
        const { registerNotificationTypes } =
          await import("@/lib/notifications/core");
        const { NOTIFICATION_TYPES } = await import("@/lib/notification-types");
        await registerNotificationTypes(NOTIFICATION_TYPES);
      } catch (error) {
        console.warn(
          `notify_types=failed reason=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    });
  }

  // The access outbox (item 6). It needs no registration: what the platform does
  // not take yet waits in the database. Inside the literal test for the Edge compile.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { startAccessOutbox } = await import("@/server/access/outbox");
      startAccessOutbox();
    } catch (error) {
      console.error(
        `access_outbox=failed reason=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }

  // Fire and forget: never awaited, never rejects (it catches everything itself).
  void registerInBackground().then(async () => {
    for (const step of afterRegistration) await step();
  });
}

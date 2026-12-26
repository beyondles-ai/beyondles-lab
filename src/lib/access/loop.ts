import type { AccessOutboxLoop } from "@/lib/platform-client/core/access-list";

/**
 * The deliverer of this process, if one runs (src/server/access/outbox.ts
 * starts it from src/instrumentation.ts). It lives on `globalThis`, because
 * the instrumentation file and the routes are separate bundles.
 */
const holder = globalThis as unknown as { __accessLoop?: AccessOutboxLoop };

export function accessLoop(): AccessOutboxLoop | undefined {
  return holder.__accessLoop;
}

export function setAccessLoop(loop: AccessOutboxLoop | undefined): void {
  holder.__accessLoop = loop;
}

/** After a write on a list: deliver its events now instead of at the next round. Does nothing without a loop. */
export function accessChanged(): void {
  holder.__accessLoop?.kick();
}

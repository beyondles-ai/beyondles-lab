import "server-only";

import { withAccessTx } from "@/lib/access/executor";
import { membersOf } from "@/lib/access/lab-principals";
import { accessLoop, setAccessLoop } from "@/lib/access/loop";
import { accessLinkProofs, accessPlatform } from "@/lib/access/platform";
import { accessRegistry } from "@/lib/access/registry";
import { LAB_NAME } from "@/lib/lab";
import {
  addressOf,
  startAccessOutboxLoop,
  type AccessOutboxLoopInput,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";
import { callerOfPerson } from "@/lib/platform/access";
import { publicBaseUrl } from "@/lib/self-address";
import { recordOutboxRun } from "@/server/access/health";
import { accessLog, pendingSources } from "@/server/access/sources";

/**
 * The deliverer of the access events (Dev #453, contract 11): the audit log of
 * the platform, the messages in the bell, and entries that wait for a consent.
 * Every write leaves its events in its own transaction; this loop sends them
 * afterwards, as often as it takes. Several processes are safe together.
 */
/** A path of this Lab behind its address, an address of the Suite as it is (24m.8). */
function linkOf(ref: ThingRef): string | null {
  const address = addressOf(accessRegistry, ref, publicBaseUrl() ?? "");
  return address === null ? null : accessLinkProofs().address(address, ref);
}

export function accessOutboxInput(): AccessOutboxLoopInput {
  return {
    transaction: (work) => withAccessTx((sql) => work(sql)),
    registry: accessRegistry,
    platform: accessPlatform(),
    notices: {
      productName: LAB_NAME,
      callerOf: (organisationId, userId) =>
        callerOfPerson(organisationId, userId),
      link: linkOf,
      membersOf,
    },
    pending: pendingSources,
    heartbeat: recordOutboxRun,
    log: accessLog,
  };
}

/** Once per process, from src/instrumentation.ts. Never during a build and never in a test run. */
export function startAccessOutbox(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (
    accessLoop() !== undefined ||
    env.NODE_ENV === "test" ||
    env.NEXT_PHASE === "phase-production-build"
  )
    return false;
  setAccessLoop(startAccessOutboxLoop(accessOutboxInput()));
  return true;
}

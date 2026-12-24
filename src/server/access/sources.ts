import "server-only";

import { writesClosed } from "@/lib/access/maintenance";
import {
  AccessUnavailableError,
  type LogEntry,
  type PendingSources,
} from "@/lib/platform-client/core/access-list";
import { callerOfPerson } from "@/lib/platform/access";

/** What the access routes and the outbox loop share: the same object in both (HOST-CONTRACT 9.1, 9.6). */

/** Ids only, never a title or a name: the package sees to it. */
export function accessLog({ level, code, message, detail }: LogEntry): void {
  console[level](`[access] ${code} ${message}`, detail ?? {});
}

/**
 * Who asked for an entry that waits for a consent. While the writes of his
 * organisation are closed nobody can tell, so the entry keeps waiting. A Lab
 * whose things work with things of other products adds `products` here.
 */
export const pendingSources: PendingSources = {
  async callerOf(organisationId, userId) {
    if (await writesClosed(organisationId))
      throw new AccessUnavailableError("Writes are closed.");
    return callerOfPerson(organisationId, userId);
  },
};

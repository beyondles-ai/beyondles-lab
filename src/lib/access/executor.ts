import "server-only";

import type { Prisma } from "@prisma/client";

import { db } from "@/lib/db";
import { fromPrisma, type SqlExecutor } from "@/lib/platform-client/core/access-list";

/** Prisma's default is 5 s; a list with many entries writes several rows per entry. */
const TIMEOUT_MS = 15_000;

/**
 * One transaction for the access lists. A service gets both views of the SAME
 * transaction: `sql` for the functions of the shared package, `tx` for its own
 * rows. When `work` throws, everything rolls back. Never ask another service
 * inside it.
 *
 * Fits the package's `RunInTransaction`.
 */
export function withAccessTx<T>(work: (sql: SqlExecutor, tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return db.$transaction((tx) => work(fromPrisma(tx), tx), { timeout: TIMEOUT_MS });
}

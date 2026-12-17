/**
 * Lab-owned (docs/FRAME.md 9.7, block 33): an old notification table the Lab
 * no longer writes to, kept ONLY so the tenant export and the deletion plans
 * still cover its old customer rows until their retention ends. Plain data:
 * `{ model: "<Prisma model>", reason: "<one sentence>" }`. The model must be in
 * platform-export.ts and platform-delete.ts, and no code may write to it.
 */
export const RETIRED_TABLES: readonly { model: string; reason: string }[] = [];

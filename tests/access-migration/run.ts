/**
 * `npm run access:kit -- <command> --org <organisation id>`: moves the data of
 * one organisation to the access lists. The commands and their order stand in
 * docs/ACCESS-LISTS.md, "Moving the data"; the settings in config.ts.
 */
import "dotenv/config";

import { Pool } from "pg";

import { db } from "@/lib/db";

import { accessKitConfig } from "./config";
import { runWithOpening, startFollower } from "./open-writes";

async function main(): Promise<number> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set.");
  const pool = new Pool({ connectionString, max: 25 });
  try {
    return await runWithOpening(
      process.argv.slice(2),
      accessKitConfig(process.env, pool),
      undefined,
      undefined,
      startFollower,
    );
  } finally {
    await pool.end();
    await db.$disconnect();
  }
}

// Load check (tests/support/tsx-entry-load.ts): one line, before any work.
if (process.env.TSX_ENTRY_LOAD_CHECK === "1") {
  console.log("tsx-entry-loaded tests/access-migration/run.ts");
} else {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      // The message alone: a driver error carries parameters, and they are ids of people.
      console.error(
        `access-kit: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      process.exitCode = 1;
    },
  );
}

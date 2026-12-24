import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * The database tests (`npm run test:db`): only tests/db, against a REAL,
 * migrated Postgres named by TEST_DATABASE_URL. CI job "Migrations ·
 * postgres" runs them; `npm test` (job "Quality Gates · app") never does,
 * because it has no database. In CI a missing TEST_DATABASE_URL is a failure,
 * never a skip (tests/db/database-url.ts).
 */
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    environment: "node",
    globals: true,
    // One file after the other: the nightly jobs and the outbox work on the whole database.
    fileParallelism: false,
    include: ["tests/db/**/*.{test,spec}.ts"],
    exclude: ["node_modules", ".next", "mcp"],
  },
  resolve: {
    alias: { "@": fileURLToPath(new URL("../../src", import.meta.url)) },
  },
});

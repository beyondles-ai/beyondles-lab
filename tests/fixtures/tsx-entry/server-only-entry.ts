/**
 * Fixture of tests/unit/tsx-entries.test.ts: an entry that imports the
 * `server-only` marker the way the frame's platform clients do.
 */
import "server-only";

if (process.env.TSX_ENTRY_LOAD_CHECK === "1") {
  console.log("tsx-entry-loaded tests/fixtures/tsx-entry/server-only-entry.ts");
}

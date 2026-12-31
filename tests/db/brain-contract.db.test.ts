/**
 * The contract test with The Brain in the run with a database (Dev #453, T8b).
 * `npm run test:db` takes the files of tests/db only, and the runner behind the
 * cases needs one. In CI a missing database fails here instead of skipping.
 */
import { testDatabaseUrl } from "./database-url";

import "../contract/brain-contract.test";

testDatabaseUrl();

/**
 * Rewrites `definitionHash` in src/lib/notification-types.ts.
 * Run: `npm run notifications:hash` after every change of the list (and once
 * after `npm run rename`, because the type keys carry the Lab key). Raise
 * `definitionVersion` by 1 BEFORE you run it when the list changed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { NOTIFICATION_TYPES } from "../src/lib/notification-types";
import { notifyDefinitionHash } from "../src/lib/notifications/core";

const file = path.resolve(__dirname, "..", "src", "lib", "notification-types.ts");
const { definitionVersion, groups, types } = NOTIFICATION_TYPES;
const hash = notifyDefinitionHash({ definitionVersion, groups, types });

const before = readFileSync(file, "utf8");
const after = before.replace(/definitionHash: "[0-9a-f]{64}"/, `definitionHash: "${hash}"`);
if (after === before && !before.includes(hash)) {
  console.error("definitionHash line not found in src/lib/notification-types.ts");
  process.exit(1);
}
writeFileSync(file, after, "utf8");
console.log(`definitionVersion ${definitionVersion}, definitionHash ${hash}`);

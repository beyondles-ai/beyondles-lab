import type { DescribeCaller } from "@/lib/api-auth";

/**
 * Lab-owned EXTRA RIGHTS for `GET /api/mcp/describe` (docs/FRAME.md 7c,
 * check 35l).
 *
 * The one place where a Lab says that a tool's real call needs a right the
 * scopes do not carry (for example a publish right that a token never has).
 * The describe route ANDs the rule with the scope check, so a rule can only
 * turn `available` from true to false; it never opens a tool the scopes do not
 * cover. A rule that throws or returns anything but `true` counts as "no".
 * The real call keeps its own check; this only keeps describe honest.
 *
 * Rules are synchronous predicates over the caller. The frame check (35l)
 * fails this file when it imports anything but `import type` from
 * @/lib/api-auth, uses async, fetch or process.env, and fails any other file
 * than the describe route that reads it.
 *
 * Two facts are there for a Lab whose own door at /api/v1 is narrower than the
 * one of the frame: `keyOfOtherEnvironment`, and `beyondlesKeyId` together with
 * `via: "api-key"` for a Beyondles key that was sent as it is.
 *
 * Example (not active):
 *   lab_publish_post: (caller) => caller.via === "api-key" && caller.kind === "user",
 */
export const TOOL_EXTRA_RIGHTS: Record<string, (caller: DescribeCaller) => boolean> = {};

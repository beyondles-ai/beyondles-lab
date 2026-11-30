/**
 * notifications, core: the product side of the platform notification door (Dev #474,
 * platform-api `docs/notify.md` Part B). Server side only, framework-free, no `server-only`:
 * web processes, jobs and workers load it. The browser never calls the door; the bell in
 * app-shell talks to the product's own same-origin routes (`../next/routes`).
 */
export { notify, notifyDedupeKey, checkNotificationChannels } from "./notify";
export { registerNotificationTypes, notifyDefinitionHash } from "./types-registry";
export { NOTIFY_SKIP_REASONS } from "./types";
export type {
  NotifyChannelCounts,
  NotifyCheckPerson,
  NotifyCheckResult,
  NotifyDefinition,
  NotifyDoorConfig,
  NotifyFailure,
  NotifyFailureReason,
  NotifyGroupDefinition,
  NotifyInput,
  NotifyMailPart,
  NotifyOptions,
  NotifyPriority,
  NotifyRecipient,
  NotifyResult,
  NotifySkipReason,
  NotifyTexts,
  NotifyTypeDefinition,
  RegisterOptions,
  RegisterResult,
} from "./types";

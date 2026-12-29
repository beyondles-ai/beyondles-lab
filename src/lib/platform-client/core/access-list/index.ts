/**
 * Access lists (Dev #453): the barrel of this folder. It is separate from `core`, which has
 * none, so a product takes the new rule in one import and never the old one by accident.
 */
export * from "./types";
export * from "./principals";
export * from "./origin";
// Without `levelJudge`: what it remembers must not outlive one evaluation (24j).
export {
  OWNING_KINDS,
  accessKeysOf,
  can,
  canDerived,
  canPurge,
  canRestore,
  canTrash,
  decodeEntry,
  encodeEntry,
  inTrashView,
  isPublic,
  levelOf,
  levelOfDerived,
  levelOfOwn,
  levelOnAll,
  requireHuman,
  sourceMinimum,
} from "./levels";
export * from "./filters";
export * from "./search-keys";
export * from "./registry";
// Named on purpose: what writes single rows stays inside. A list, an owner or a consent changes
// through `writeAccess` and the consent functions only. A product that settles agreements of its own
// (`askConsent`) writes their events with `recordConsentChanges(consentSave(...), changes)`.
// `noteNobodyAsked` is the one exception (24w.5): for a move tool only, never for a request.
export { assertInTransaction, fromPg, fromPrisma, isUuid, keptAmong, loadEntries, loadThing, type LoadedThing } from "./executor";
export { accessIds, judgedIds, listPlan } from "./ids";
export {
  ENTRY_CONSENT,
  askConsent,
  circleOf,
  consentCovers,
  consentGaps,
  consentNeeded,
  coveredCapability,
  grantThroughSlot,
  levelThroughSlot,
  loadConsents,
  loadConsentsOf,
  noteNobodyAsked,
  wholeCircleMayUse,
  type ConsentChange,
  type ConsentKey,
} from "./consents";
export {
  ENTRIES_MAX,
  PATCH_PRINCIPALS_MAX,
  entriesOfEvent,
  ownershipForCreate,
  parseAccessPatch,
  planAccessChange,
  warningName,
  type EntryChange,
} from "./patch";
export {
  consentSave,
  endConsentsOn,
  eraseByNight,
  hold,
  reconcileAccess,
  recordConsentChanges,
  release,
  sourcesChanged,
  writeAccess,
  type RestOptions,
} from "./write";
export {
  CONSENT_ITEMS_MAX,
  checkConsents,
  decideConsent,
  endConsent,
  endConsentsFor,
  registerConsents,
  usedByConsents,
  type AskedConsent,
  type ItemOwner,
  type ServiceAnswer,
  type ServiceRefusal,
} from "./consent-service";
export {
  createAccessPlatformClient,
  createAccessProductClient,
  type AccessPlatformClientOptions,
  type AccessProductClientOptions,
} from "./platform";
export { accessNoticeDefinitions, recordAccessEvent, recordOutsiderData, type AccessNoticeDefinitions } from "./notices";
export { accessOutboxHealth, deleteDeliveredEvents, deliverAccessEvents, startAccessOutboxLoop } from "./outbox";
export {
  checkConsentLocally,
  recheckPendingEntries,
  type RecheckPendingInput,
  type RecheckPendingResult,
} from "./pending";
export {
  offboardingExecute,
  offboardingInventory,
  offboardingReinstate,
  ownedSharedThings,
  personDeletion,
  purgeDue,
  type Leaver,
  type LeavingStep,
  type OffboardingExecuteInput,
  type OffboardingInventoryInput,
  type OffboardingRefusal,
  type OffboardingReinstateInput,
  type PersonDeletionResult,
  type PurgeDueInput,
} from "./offboarding";
export { brainOfList, brainOfThing, type BrainOfList } from "./brain-of-list";
export { levelNow, recordWithheld, type LevelNow } from "./ask-again";
export {
  peopleBehind,
  personsMay,
  principalMay,
  whoHears,
  type Audience,
  type AudienceSources,
  type MayAnswer,
  type PersonsMay,
} from "./audience";
// Without `eraseWith`: the job of this folder alone writes something of its own into the last step (24y.5).
export { eraseThing, type EraseThingInput } from "./erase";
export { NO_OTHER_PRODUCTS, askSoleUses, type AskSoleUsesInput, type OtherProducts } from "./using";
export { exportableAccessRows } from "./export";
export { accessLinks, parseVia, type AccessLinks, type HmacSha256 } from "./links";
export {
  AccessNames,
  COMPANY_WORDS,
  accessBody,
  applyChange,
  applyMove,
  confirmedChange,
  consentDecidedBy,
  decidersOf,
  loadDialogFacts,
  loadLockedFacts,
  loadNames,
  lockedDetails,
  mayShareWithCompany,
  ownerLabels,
  prepareChange,
  previewBody,
  refreshWaiting,
  seesTeam,
  summarizeThings,
  trashPage,
  type AccessLanguage,
  type AccessViewSources,
  type DialogFacts,
  type DialogReader,
  type LockedFacts,
  type PreparedChange,
  type Refused,
  type TrashCursor,
} from "./view";

/**
 * access-kit: the test and migration kit of the access lists (Dev #453). A product carries it
 * beside its tests and imports it from there; its application code never does.
 */
export { LEAK_CHECKS, defineLeakSuite, runLeakSuite, type Leak, type LeakCheck, type LeakSuiteOptions, type TestRunner } from "./leak-suite";
export { storeState, type DerivedRule, type LeakDerived, type LeakWorld, type StateConsent, type ThingState } from "./world";
export { defineRegisterDoorCheck, runRegisterDoorCheck, type RegisterDoorFault, type RegisterDoorOptions } from "./register-door";
export { ORG1, ORG2 } from "./actors";
export type { Actor, Cast, CastPerson, CastTeam, MachineKind, SignIn } from "./actors";
export type { AccessRaise, AccessRequirement, AccessRule, AccessStep, BrainOfList, LeakFunction, Manifest, SqlExecutor, ThingRef } from "./rule";
export {
  compareRoutes,
  compareRules,
  contextFromExport,
  legacyJudge,
  loadAccepted,
  parseAccepted,
  type AcceptedDifference,
  type CompareResult,
  type ComparedThing,
  type Difference,
  type DifferenceCause,
  type DifferenceMatch,
  type LegacyJudge,
  type LegacyThing,
  type Seen,
} from "./compare";
export { RECORD_ROLES, recordAnswers, type RecordRole, type RecordWorld, type Recorded } from "./record";
export { mapThing, personOf, type MapFacts, type Mapped, type MigrationMap, type PlatformExport, type TodayThing, type TypeMap } from "./map";
export {
  MigrationError,
  brainFile,
  completeHeld,
  migrate,
  restoreOwners,
  type BrainAfterMove,
  type CompleteResult,
  type MigrationConfig,
  type MigrationDatabase,
  type MigrationReport,
  type MigrationRun,
  type OwnerBefore,
} from "./migrate";
export { nothingToMove, nothingToMoveFile, type NothingToMove, type NothingToMoveOptions, type TableCount } from "./nothing-to-move";
export { changedSince, outsidersFile, type ChangedSinceOptions, type OutsiderDoor, type OutsidersFile } from "./changed-since";
export { checkLines, type CheckLinesResult, type Line, type LinesFile } from "./check-lines";
export {
  importSlots,
  writeSlotFile,
  type ImportSlotsOptions,
  type ImportSlotsResult,
  type SlotFile,
  type SlotItem,
} from "./import-slots";
export { SEED_PEOPLE, SEED_TEAM, measure, seed, type Measured, type SeedDerived, type SeedDerivedRow, type SeedOptions } from "./seed";
export { USAGE, runAccessKit, type AccessKitConfig } from "./cli";

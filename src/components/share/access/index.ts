/**
 * The access dialog (list per thing: who may see, use, change it). Products
 * import it from `<dest>/access`; the older share blocks next to it stay as they
 * are. Generated from beyondles-ai/beyondles-shared, see share-ui/HOST-CONTRACT.md.
 */
export { AccessBadge, type AccessBadgeProps } from './AccessBadge';
export { AccessButton, type AccessButtonProps } from './AccessButton';
export { AccessDialog, type AccessDialogProps } from './AccessDialog';
export { AccessLost, type AccessLostProps } from './AccessLost';
export { badgeOf, hasOwnAccess, type BadgeState, type BadgeThing } from './badge';
export { ConsentQuestion, ConsentWaiting, type ConsentQuestionProps } from './ConsentQuestion';
export {
  AccessError,
  createAccessEndpoint,
  lockedOf,
  type AccessEndpoint,
  type EmergencyEndpoint,
  type RequestInput,
  type TypeSearchEndpoint,
} from './endpoint';
export {
  CouldNotOpen,
  LockedItem,
  type CouldNotOpenProps,
  type LockedItemProps,
  type LockedProps,
} from './LockedItem';
export { LockedPage, type LockedPageProps } from './LockedPage';
export { confirmRef } from './model';
export { OwnerLabel, type OwnerLabelProps } from './OwnerLabel';
export { useOwnerLabels } from './owner-labels';
export { RequestAccess, type RequestAccessProps } from './RequestAccess';
export { StopSharingWithEveryone, type StopSharingWithEveryoneProps } from './StopSharingWithEveryone';
export { TrashView, type TrashViewProps } from './TrashView';
export { useAccessLink, type AccessLink, type AccessLinkInput } from './use-access-link';
export { UsePicker, type UsePickerProps } from './UsePicker';
export type {
  AccessActions,
  AccessBeyondParent,
  AccessConsentView,
  AccessEntryView,
  AccessKind,
  AccessOwner,
  AccessPart,
  AccessPatch,
  AccessPendingView,
  AccessPreview,
  AccessRequestView,
  AccessState,
  AccessThingRef,
  AccessUsedIn,
  AccessUsedThing,
  AccessWaitingFor,
  AccessWarning,
  EffectiveLevel,
  FullAccessState,
  LockedDetails,
  MyRequest,
  NotAvailable,
  OwnerLabels,
  PeopleResult,
  PickerItem,
  PrincipalKind,
  ReducedAccessState,
  Ref,
  SlotChoice,
  StoppedItem,
  StoredLevel,
  TrashAnswer,
  TrashItem,
  TrashPage,
} from './types';

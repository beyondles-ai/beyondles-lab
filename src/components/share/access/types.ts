/**
 * The shapes the access dialog exchanges with a product, exactly as the routes
 * under `/api/access` answer them. Written out here on purpose: this folder is
 * copied into products that may not carry `platform-client`, so nothing is
 * imported from there.
 *
 * "Reduced" is what a person with `see` or `use` gets. It holds no names besides
 * the owner's and no counts, because the server never sends them.
 */

/** A level that can stand in a list. */
export type StoredLevel = 'see' | 'use' | 'change';

/** What somebody can really do. The owner is not an entry. */
export type EffectiveLevel = StoredLevel | 'owner';

export type PrincipalKind =
  | 'user'
  | 'org'
  | 'team'
  | 'platform_group'
  | 'lab_group'
  | 'cap'
  | 'runs'
  | 'svc'
  | 'key'
  | 'thing'
  | 'public';

/** A thing inside the product that shows the dialog. */
export interface AccessThingRef {
  type: string;
  id: string;
}

/** A thing in any product. */
export interface Ref extends AccessThingRef {
  product: string;
}

/** What kind of thing it is, in the words of the product. */
export interface AccessKind {
  type: string;
  en: string;
  de: string;
}

export interface AccessOwner {
  userId: string;
  /** null only after a save whose names could not be loaded */
  name: string | null;
  active: boolean;
}

export interface AccessEntryView {
  principal: string;
  kind: PrincipalKind;
  /** null: the caller may not know the name, or the names could not be loaded */
  label: string | null;
  level: StoredLevel;
  /** This person can do more than the entry says, through a team. */
  effectiveNote: { level: EffectiveLevel; through: string | null } | null;
  /** The entry stands on the parent. `title` is null when the caller may not see the parent. */
  inheritedFrom: { type: string; title: string | null } | null;
  noProductAccess: boolean;
  archived: boolean;
  origin: 'person' | 'migration' | 'system';
  canEdit: boolean;
}

export interface AccessWaitingFor {
  ref: Ref;
  ownerName: string | null;
}

/** An entry that gives nothing yet, because an owner still has to agree. */
export interface AccessPendingView {
  principal: string;
  label: string | null;
  level: StoredLevel;
  waitingFor: AccessWaitingFor[];
}

export interface AccessRequestView {
  id: string;
  userId: string;
  name: string | null;
  level: StoredLevel;
  reason: string | null;
  createdAt: string;
}

/** Own entries that would be lost when a thing goes back to its parent's list. */
export interface AccessBeyondParent {
  principal: string;
  label: string | null;
  level: StoredLevel;
}

/** The two places of the dialog where a person answers a question, as the link of a notice names them. */
export type AccessPart = 'requests' | 'consent';
export interface AccessConsentView {
  id: string;
  usedBy: { label: string | null; ownerName: string | null };
  circle: Array<string | null>;
  givenAt: string | null;
  origin: 'person' | 'system' | 'migration';
  /** true: the owner has not answered yet */
  open: boolean;
  /** who asked; not always the owner of the using thing */
  askedBy?: string | null;
  /** the teams among `circle`; left out: all of them are taken for teams */
  teams?: string[];
  /** guests of a public page are meant, too; the `null` that stands for them in `circle` is not "someone else" then */
  guests?: true;
  /**
   * Like the next three only on an open question. `people`: a yes lets `circle` in. `limits`: `circle`
   * works with the thing already, and a yes gives all of them these other limits.
   */
  about?: 'people' | 'limits';
  /** what a yes gives */
  requestedLevel?: StoredLevel;
  /** what a yes allows, by name; `names: null`: everything. Left out: the product does not name limits. */
  limits?: { names: string[] | null };
  /** goes back with a yes; when the question has moved on since, the answer is `409 QUESTION_CHANGED` */
  fingerprint?: string;
}

/** `morePeople`: `people` is a floor, there may be more. The text says "at least". */
export type AccessUsedIn = { count: number; people: number; morePeople?: true } | { unavailable: true };

export interface AccessUsedThing {
  ref: Ref;
  label: string | null;
  ownerName: string | null;
  mine: boolean;
  slot: string | null;
}

export interface AccessActions {
  share: boolean;
  public: boolean;
  inherits: boolean;
  transfer: boolean;
  trash: boolean;
  purge: boolean;
  /** May this person let what the thing lies in work with it? Left out: the type does not offer it. */
  container?: boolean;
}

export interface MyRequest {
  id: string;
  level: StoredLevel;
  /** `expired`: nobody answered in time. An open one past `expiresAt` reads the same. */
  status: 'open' | 'declined' | 'expired';
  createdAt: string;
  expiresAt: string;
  /** after a no: the day from which a new request is possible */
  againFrom: string | null;
  /** the last reminder, which is possible once in 24 hours */
  remindedAt?: string | null;
}

interface AccessStateBase {
  version: number;
  kind: AccessKind;
  title: string;
  /** null at a place, which `managedBy` stands in for, and while a contained thing inherits */
  owner: AccessOwner | null;
  managedBy: { label: string | null } | null;
  myLevelVia: { kind: 'owner' | 'manager' | 'entry' | 'parent'; label?: string | null } | null;
  /** false: this session may look and change nothing */
  humanPresent: boolean;
}

/** The answer for `change` and `owner`. */
export interface FullAccessState extends AccessStateBase {
  myLevel: 'change' | 'owner';
  entries: AccessEntryView[];
  hiddenEntries: number;
  public: { level: 'see' | 'use' | null; offered: boolean };
  /** null: a thing without a parent */
  inherits: { on: boolean; parent: { type: string; id: string; title: string | null } } | null;
  beyondParent: AccessBeyondParent[];
  childrenWithOwnAccess: number;
  levelsOffered: StoredLevel[];
  /** The kinds the type takes. Missing: persons, teams and the company, or an older server. */
  kindsOffered?: PrincipalKind[];
  orgSharingAllowed: boolean;
  usedIn: AccessUsedIn | null;
  usedThings: AccessUsedThing[] | { unavailable: true } | null;
  consents: AccessConsentView[];
  pending: AccessPendingView[];
  requests: AccessRequestView[];
  derived: { sourceCount: number; visibleToCaller: number } | null;
  actions: AccessActions;
  /** Only with `actions.container`: the entry to send for it, and its highest level. */
  container?: { principal: string; level: StoredLevel };
  /** The change is stored, the names could not be loaded. */
  namesUnavailable?: boolean;
  /** A draft, or paused: for now only the owner and who manages it get in. The list counts afterwards. */
  held?: true;
}

/** The answer for `see` and `use`. No other names, no counts. */
export interface ReducedAccessState extends AccessStateBase {
  myLevel: 'see' | 'use';
  myRequest: MyRequest | null;
}

export type AccessState = FullAccessState | ReducedAccessState;

export interface AccessPatch {
  expectedVersion: number;
  set?: Array<{ principal: string; level: StoredLevel }>;
  remove?: string[];
  inherits?: boolean;
  /** only with `inherits: true`: own entries that stay */
  keep?: string[];
  public?: 'see' | 'use' | null;
  transferTo?: string;
  /** refs of the warnings the person confirmed, see `confirmRef` */
  confirm?: string[];
  slotChoices?: Record<string, SlotChoice>;
}

export type SlotChoice = 'fixed' | 'starter';

/** What a change would open. An unknown `kind` is possible and is shown too. */
export interface AccessWarning {
  kind: string;
  ref?: Ref | null;
  label?: string | null;
  ownerName?: string | null;
  needsConfirm: boolean;
  choices?: SlotChoice[];
  slot?: string | null;
}

export interface AccessPreview {
  warnings: AccessWarning[];
  pending: Array<{ principal: string; level: StoredLevel; waitingFor: AccessWaitingFor[] }>;
}

export interface PeopleResult {
  principal: string;
  kind: PrincipalKind;
  label: string;
  noProductAccess: boolean;
  /** An error code such as `ORG_SHARING_OFF`. The row is shown and cannot be chosen. */
  disabledReason?: string | null;
}

/** What somebody learns about a thing he may not see. Never a title. */
export interface LockedDetails {
  kind: AccessKind;
  ownerName: string | null;
  /** who can say yes, at most three names */
  deciders: string[];
  myRequest: MyRequest | null;
  /** the levels that can be asked for; without it they follow from the kind */
  levelsOffered?: StoredLevel[];
}

/** A type that does not even say whose thing it is. */
export interface NotAvailable {
  notAvailable: true;
}

/** `<type>/<id>` to the owner. Things the caller may not see are left out. */
export type OwnerLabels = Record<string, { name: string; mine: boolean; place?: unknown }>;

export interface TrashItem {
  ref: AccessThingRef;
  title: string | null;
  /** what kind of thing it is, shown when the trash holds several kinds */
  kind?: AccessKind | null;
  ownerName: string | null;
  deletedByName: string | null;
  deletedAt: string;
  /** null: nothing is deleted before the owner decides */
  purgeAfter: string | null;
  canRestore: boolean;
  canPurge: boolean;
  waitsForOwner: boolean;
  /** This kind of thing is never erased. Then there is no day, and nobody is waited for. */
  kept?: true;
}

export interface TrashPage {
  items: TrashItem[];
  nextCursor: string | null;
}

/** The answer when the owner agrees to what a colleague put in the trash. */
export interface TrashAnswer {
  /** the day it is deleted for good */
  purgeAfter: string | null;
}

/** A schedule or a planned send that a restored thing does not start again by itself. */
export interface StoppedItem {
  label: string | null;
}

/** One thing in a list to pick from. */
export interface PickerItem {
  ref: Ref;
  kind: AccessKind;
  /** null: locked. Then no title is shown, even if one is there. */
  level: EffectiveLevel | null;
  title: string | null;
  ownerName: string | null;
  mine: boolean;
  /** the person has asked already */
  requested?: boolean;
}

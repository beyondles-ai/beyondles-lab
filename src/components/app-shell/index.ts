/**
 * app-shell: the shared frame of every Beyondles page behind the login.
 *
 * The stylesheet app-shell.css is imported once in the logged-in layout (HOST-CONTRACT.md).
 * What a product must do is in HOST-CONTRACT.md.
 *
 * This barrel is safe in a Next server component (the client blocks arrive as references).
 * Plain Node code (a route test, a script) imports the pure modules directly instead:
 * `./session-hint`, `./session-cookies`, `./nav`, `./messages`, `./model-choice`, `./notifications`.
 */
export { AppShell } from './AppShell';
export { NoAccess } from './NoAccess';
export { PageHeader } from './PageHeader';
export { PageState } from './PageState';
export { StatusPill } from './StatusPill';
export { PublicFooter, poweredByName } from './PublicFooter';
export type { PublicFooterProps } from './PublicFooter';
export { StatCard, StatGrid } from './StatCard';
export { Panel } from './Panel';
export { ModelChoice } from './ModelChoice';
export { modelChoiceState, parseModelChoice, sameModelChoice } from './model-choice';
export type { ModelChoiceLevel, ModelChoiceOption, ModelChoiceState, ModelChoiceValue } from './model-choice';
export { AccountChangeGuard } from './AccountChangeGuard';
export { NotificationBell } from './NotificationBell';
export type { NotificationBellProps } from './NotificationBell';
export type { AccountChangeGuardProps } from './AccountChangeGuard';
export { BeyondlesMark } from './BeyondlesMark';
export type { BeyondlesMarkProps } from './BeyondlesMark';
export {
  IconAlert,
  IconBell,
  IconBolt,
  IconBook,
  IconCalendar,
  IconCheck,
  IconChevronLeft,
  IconClose,
  IconCog,
  IconExternal,
  IconGraph,
  IconGrid,
  IconHome,
  IconLink,
  IconList,
  IconLock,
  IconMenu,
  IconPen,
  IconPlus,
  IconSearch,
  IconSignOut,
  IconSwitch,
  IconTerminal,
  IconUser,
  IconUsers,
} from './icons';
export type { IconProps } from './icons';
export { findActiveNavItem, isNavActive, normalisePath } from './nav';
export {
  AccountChangedError,
  SESSION_HINT_COOKIE,
  SESSION_HINT_POLL_MS,
  compareSessionHints,
  parseSessionHint,
  readSessionHintCookie,
} from './session-hint';
export type { SessionHint, SessionHintComparison } from './session-hint';
export { environmentCookieName, sessionCookieNames } from './session-cookies';
export type { SessionCookieNames } from './session-cookies';
export { SHELL_MESSAGES, fillMessage, shellMessages } from './messages';
export {
  NOTIFICATIONS_BASE_PATH,
  NOTIFICATIONS_MIN_POLL_MS,
  NOTIFICATIONS_PAGE_SIZE,
  NOTIFICATIONS_POLL_MS,
  fetchNotificationInbox,
  fetchUnreadCount,
  formatNotificationTime,
  formatUnreadBadge,
  isAllowedNotificationLink,
  linkOpensInSameTab,
  markAllNotificationsRead,
  markNotificationRead,
  notificationPollMs,
} from './notifications';
export type { NotificationCallResult, NotificationItem, NotificationPage, NotificationPriority } from './notifications';
export type { ShellMessages } from './messages';
export type {
  AppShellProps,
  ModelChoiceProps,
  NavGroup,
  NavItem,
  NoAccessLinks,
  NoAccessProps,
  PageHeaderProps,
  PageStateProps,
  PageStateVariant,
  PanelProps,
  ProductKind,
  ProductTone,
  ShellLinks,
  ShellLocale,
  ShellNotifications,
  ShellOrganisation,
  ShellProduct,
  ShellUser,
  StatCardProps,
  StatusPillProps,
  StatusTone,
} from './types';

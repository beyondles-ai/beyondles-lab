/**
 * The bell's plain helpers: the shapes of the product's same-origin notification routes, the
 * fetch helpers for them, the badge text, the poll interval, relative time and the browser link
 * rule (platform-api `docs/notify.md` B.4.2, B.7.1 to B.7.3, B.11.4; Dev #474).
 *
 * The browser never calls the platform: the product mounts the routes of the shared
 * `notifications` module under `/api/platform-notifications` and checks the session there.
 *
 * Pure module: no React, no Next, nothing runs at import time, no environment.
 */
import { shellMessages } from './messages';
import { AccountChangedError } from './session-hint';
import type { ShellLocale } from './types';

/** Where every product mounts the routes. */
export const NOTIFICATIONS_BASE_PATH = '/api/platform-notifications';
/** How often the unread count is asked for while the tab is visible, and the lowest allowed value, in ms. */
export const NOTIFICATIONS_POLL_MS = 60000;
export const NOTIFICATIONS_MIN_POLL_MS = 30000;
/** Items per page of the popover. */
export const NOTIFICATIONS_PAGE_SIZE = 20;

export type NotificationPriority = 'low' | 'normal' | 'high';

/** One item of the inbox, in the language that was asked for. */
export interface NotificationItem {
  id: string;
  type: string;
  product: string;
  /** The product's display name ("ContentLab", "Beyondles Suite"). */
  productName: string;
  title: string;
  body: string;
  link: string | null;
  priority: NotificationPriority;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationPage {
  items: NotificationItem[];
  nextCursor: string | null;
  unreadCount: number;
}

/**
 * What a call to the routes gives:
 * - `unauthenticated`: 401, the session is gone (the bell stops until the tab is shown again)
 * - `account-changed`: the account-change guard refused the request (the bell stops for good)
 * - `error`: anything else (network, 5xx, an answer that cannot be read)
 */
export type NotificationCallResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: 'unauthenticated' | 'account-changed' | 'error'; status: number | null };

/** The badge text: nothing at 0, 1 to 99, then `99+`. */
export function formatUnreadBadge(count: number): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 1) return '';
  const whole = Math.floor(count);
  return whole > 99 ? '99+' : String(whole);
}

/** The poll interval: default 60 s, never below 30 s. */
export function notificationPollMs(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return NOTIFICATIONS_POLL_MS;
  return Math.max(NOTIFICATIONS_MIN_POLL_MS, Math.round(value));
}

interface PageLocation {
  protocol: string;
  hostname: string;
}

/** A name under `.localhost` never leaves this computer. A dot at the end is another name. */
const UNDER_LOCALHOST = /^(?:[^.]+\.)+localhost$/;

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || UNDER_LOCALHOST.test(hostname);
}

function currentLocation(): PageLocation | null {
  return typeof window !== 'undefined' && window.location ? window.location : null;
}

/**
 * The browser's second line behind the door's link rule (B.4.2): `https` and host `beyondles.ai`
 * or a subdomain of it, no user name or password. `http(s)://localhost`, a name under
 * `.localhost` and `127.0.0.1` only when the page itself is on one of them. A link that breaks it
 * is never opened.
 */
export function isAllowedNotificationLink(link: string | null | undefined, location: PageLocation | null = currentLocation()): boolean {
  if (typeof link !== 'string' || link === '') return false;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  if (isLocalHost(host)) {
    return (url.protocol === 'http:' || url.protocol === 'https:') && location !== null && isLocalHost(location.hostname.toLowerCase());
  }
  return url.protocol === 'https:' && (host === 'beyondles.ai' || host.endsWith('.beyondles.ai'));
}

/** True when the link stays on this origin (same tab); every other link opens a new tab. */
export function linkOpensInSameTab(link: string, origin: string): boolean {
  try {
    return new URL(link).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "5 minutes ago", "yesterday", "vor 3 Tagen", then "2 Nov" (and the year when it is another one). */
export function formatNotificationTime(iso: string, now: Date, locale: ShellLocale): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  const elapsed = now.getTime() - time;
  const tag = locale === 'de' ? 'de-DE' : 'en-GB';
  if (elapsed < MINUTE) return shellMessages(locale).notificationsJustNow;
  const relative = new Intl.RelativeTimeFormat(tag, { numeric: 'auto' });
  if (elapsed < HOUR) return relative.format(-Math.floor(elapsed / MINUTE), 'minute');
  if (elapsed < DAY) return relative.format(-Math.floor(elapsed / HOUR), 'hour');
  if (elapsed < 7 * DAY) return relative.format(-Math.floor(elapsed / DAY), 'day');
  const date = new Date(time);
  const sameYear = date.getUTCFullYear() === now.getUTCFullYear();
  return new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).format(date);
}

// --- the fetch helpers ----------------------------------------------------------------------

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function base(path: string): string {
  return path.replace(/\/+$/, '');
}

function isAccountChange(error: unknown): boolean {
  return error instanceof AccountChangedError || (error instanceof Error && error.name === 'AccountChangedError');
}

/**
 * One call. `window.fetch` is looked up at call time, so the account-change guard (which wraps
 * it) sees every request. Never throws.
 */
async function call<T>(
  url: string,
  init: RequestInit,
  read: (data: Record<string, unknown>) => T | null,
  fetchImpl?: FetchLike
): Promise<NotificationCallResult<T>> {
  let response: Response;
  try {
    const run: FetchLike = fetchImpl ?? ((input, options) => fetch(input, options));
    response = await run(url, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch (error) {
    return { ok: false, kind: isAccountChange(error) ? 'account-changed' : 'error', status: null };
  }
  if (response.status === 401) return { ok: false, kind: 'unauthenticated', status: 401 };
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.ok && isRecord(body) && body.success === true && isRecord(body.data)) {
    const data = read(body.data);
    if (data !== null) return { ok: true, data };
  }
  return { ok: false, kind: 'error', status: response.status };
}

function post(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) };
}

const PRIORITIES: readonly string[] = ['low', 'normal', 'high'];

function readItem(value: unknown): NotificationItem | null {
  if (!isRecord(value)) return null;
  const { id, type, product, productName, title, body, link, priority, createdAt, readAt } = value;
  if (typeof id !== 'string' || id === '' || typeof title !== 'string' || typeof body !== 'string') return null;
  if (typeof createdAt !== 'string' || typeof product !== 'string') return null;
  return {
    id,
    type: typeof type === 'string' ? type : '',
    product,
    productName: typeof productName === 'string' && productName !== '' ? productName : product,
    title,
    body,
    link: typeof link === 'string' && link !== '' ? link : null,
    priority: typeof priority === 'string' && PRIORITIES.includes(priority) ? (priority as NotificationPriority) : 'normal',
    createdAt,
    readAt: typeof readAt === 'string' ? readAt : null,
  };
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** `GET <base>/unread-count`: the number the badge shows. */
export function fetchUnreadCount(basePath: string, fetchImpl?: FetchLike): Promise<NotificationCallResult<number>> {
  return call(`${base(basePath)}/unread-count`, { method: 'GET', headers: { Accept: 'application/json' } }, (data) => readCount(data.unreadCount), fetchImpl);
}

/** `GET <base>/inbox`: one page, newest first, across every product of the organisation. */
export function fetchNotificationInbox(
  basePath: string,
  options: { locale: ShellLocale; cursor?: string | null; limit?: number },
  fetchImpl?: FetchLike
): Promise<NotificationCallResult<NotificationPage>> {
  const query = new URLSearchParams({ limit: String(options.limit ?? NOTIFICATIONS_PAGE_SIZE), locale: options.locale });
  if (options.cursor) query.set('cursor', options.cursor);
  return call(
    `${base(basePath)}/inbox?${query.toString()}`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    (data) => {
      if (!Array.isArray(data.items)) return null;
      const items = data.items.map(readItem).filter((item): item is NotificationItem => item !== null);
      return {
        items,
        nextCursor: typeof data.nextCursor === 'string' && data.nextCursor !== '' ? data.nextCursor : null,
        unreadCount: readCount(data.unreadCount) ?? 0,
      };
    },
    fetchImpl
  );
}

/** `POST <base>/items/:id/read`, sent with `keepalive` so it survives the page change of a click. */
export function markNotificationRead(basePath: string, id: string, fetchImpl?: FetchLike): Promise<NotificationCallResult<{ readAt: string | null }>> {
  return call(
    `${base(basePath)}/items/${encodeURIComponent(id)}/read`,
    { ...post({}), keepalive: true },
    (data) => ({ readAt: typeof data.readAt === 'string' ? data.readAt : null }),
    fetchImpl
  );
}

/** `POST <base>/read-all` up to `before` (the newest item shown), so an item that arrives meanwhile stays unread. */
export function markAllNotificationsRead(basePath: string, before: string, fetchImpl?: FetchLike): Promise<NotificationCallResult<{ updated: number }>> {
  return call(`${base(basePath)}/read-all`, post({ before }), (data) => ({ updated: readCount(data.updated) ?? 0 }), fetchImpl);
}

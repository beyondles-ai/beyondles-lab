'use client';

/**
 * The notification bell of the topbar (platform-api `docs/notify.md` B.11.4; Dev #474). The
 * shell renders it itself, left of the product's `headerActions`, when the host passes the
 * `notifications` prop. One bell in every product: it lists the person's notifications of every
 * product of the organisation.
 *
 * It only talks to the product's own same-origin routes (`/api/platform-notifications/*`, the
 * route factory of the shared `notifications` module); the browser never calls the platform.
 *
 * - Badge: the unread count, nothing at 0, `99+` from 100. Polled every `pollMs` (default 60 s,
 *   at least 30 s) only while the tab is visible, once more on focus and when the tab is shown.
 * - A 401 stops polling until the tab is shown again. The account-change guard rejects requests
 *   with `AccountChangedError` once the account changed in another tab: that is a silent stop
 *   (no error state, no retry, no more polling until the page loads again).
 * - The popover (`position: absolute` inside the topbar, HOST-CONTRACT section 3): the 20 newest
 *   items, "Load more", product name, title, body (two lines), relative time, unread dot, a
 *   marker for high importance; "Mark all as read"; the link to the settings in the Suite.
 * - Opening an item marks it read (`keepalive`) and follows its link: same tab on this origin,
 *   else a new tab. A link that breaks the browser rule (`isAllowedNotificationLink`) is not a
 *   link here: the item is only marked read.
 * - Escape closes the popover and gives the focus back to the bell; a click outside closes it.
 * - A failed "Load more" or "Mark all as read" shows an inline error with "Try again" under the
 *   list; a failed "Mark all as read" also puts the items back as unread. A successful one lowers
 *   the badge at once; a poll that was already on its way cannot put the old number back.
 */
import type { JSX, MouseEvent as ReactMouseEvent } from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { IconBell } from './icons';
import { fillMessage, shellMessages } from './messages';
import {
  NOTIFICATIONS_BASE_PATH,
  fetchNotificationInbox,
  fetchUnreadCount,
  formatNotificationTime,
  formatUnreadBadge,
  isAllowedNotificationLink,
  linkOpensInSameTab,
  markAllNotificationsRead,
  markNotificationRead,
  notificationPollMs,
  type NotificationItem,
} from './notifications';
import type { ShellLocale } from './types';
import { domId } from './util';

export interface NotificationBellProps {
  locale: ShellLocale;
  /** Same-origin base path the product mounted. Default '/api/platform-notifications'. */
  basePath?: string;
  /** Absolute Suite URL: `<origin of links.suite>/settings/notifications` (the Suite root, even when links.suite is the toolbox). */
  settingsHref: string;
  /** Same tab (the Suite itself), else a new tab. */
  settingsInternal?: boolean;
  /** Unread-count poll in ms. Default 60000, minimum 30000. */
  pollMs?: number;
  /** The popover in its phone form, whatever the width (previews). In the shell the frame decides. */
  forceMobile?: boolean;
}

type ListStatus = 'idle' | 'loading' | 'ready' | 'error';

interface ListState {
  status: ListStatus;
  items: NotificationItem[];
  nextCursor: string | null;
}

const EMPTY_LIST: ListState = { status: 'idle', items: [], nextCursor: null };

/** Which action failed, for the inline error under the list. */
type ActionError = 'more' | 'all' | null;
const SKELETON_ROWS = 3;

export function NotificationBell({
  locale,
  basePath,
  settingsHref,
  settingsInternal = false,
  pollMs,
  forceMobile = false,
}: NotificationBellProps): JSX.Element {
  const t = shellMessages(locale);
  const base = (basePath && basePath.trim() !== '' ? basePath.trim() : NOTIFICATIONS_BASE_PATH).replace(/\/+$/, '');
  const interval = notificationPollMs(pollMs);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ListState>(EMPTY_LIST);
  const [loadingMore, setLoadingMore] = useState(false);
  const [actionError, setActionError] = useState<ActionError>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  /** The account changed in another tab: nothing is asked any more until the page loads again. */
  const stopped = useRef(false);
  /** A 401: no polling until the tab is shown again. */
  const signedOut = useRef(false);
  const polling = useRef(false);
  /**
   * Raised whenever the count changes here (an item read, all read, a fresh first page). A poll
   * that left before such a change brings an older number and is not shown.
   */
  const countVersion = useRef(0);
  const baseId = domId(useId(), 'bell');
  const popId = `${baseId}-pop`;
  const titleId = `${baseId}-title`;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const stop = useCallback((): void => {
    stopped.current = true;
    if (alive.current) setOpen(false);
  }, []);

  const refreshCount = useCallback(async (): Promise<void> => {
    if (stopped.current || signedOut.current || polling.current) return;
    polling.current = true;
    const version = countVersion.current;
    try {
      const result = await fetchUnreadCount(base);
      if (!alive.current) return;
      if (result.ok) {
        if (version === countVersion.current) setUnread(result.data);
      }
      else if (result.kind === 'account-changed') stop();
      else if (result.kind === 'unauthenticated') signedOut.current = true;
      // Any other failure keeps the last count; the next tick asks again.
    } finally {
      polling.current = false;
    }
  }, [base, stop]);

  // Poll the count while the tab is visible.
  useEffect(() => {
    const visible = (): boolean => document.visibilityState === 'visible';
    if (visible()) void refreshCount();
    const timer = window.setInterval(() => {
      if (visible()) void refreshCount();
    }, interval);
    const onVisibility = (): void => {
      if (!visible()) return;
      signedOut.current = false;
      void refreshCount();
    };
    const onFocus = (): void => {
      if (visible()) void refreshCount();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [interval, refreshCount]);

  const loadFirst = useCallback(async (): Promise<void> => {
    if (stopped.current) return;
    setList({ status: 'loading', items: [], nextCursor: null });
    setActionError(null);
    const result = await fetchNotificationInbox(base, { locale });
    if (!alive.current) return;
    if (result.ok) {
      setList({ status: 'ready', items: result.data.items, nextCursor: result.data.nextCursor });
      countVersion.current += 1;
      setUnread(result.data.unreadCount);
    } else if (result.kind === 'account-changed') {
      setList(EMPTY_LIST);
      stop();
    } else {
      setList({ status: 'error', items: [], nextCursor: null });
    }
  }, [base, locale, stop]);

  const loadMore = async (): Promise<void> => {
    if (stopped.current || !list.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setActionError(null);
    const result = await fetchNotificationInbox(base, { locale, cursor: list.nextCursor });
    if (!alive.current) return;
    setLoadingMore(false);
    if (result.ok) {
      setList((current) => {
        const known = new Set(current.items.map((entry) => entry.id));
        return {
          status: 'ready',
          items: [...current.items, ...result.data.items.filter((entry) => !known.has(entry.id))],
          nextCursor: result.data.nextCursor,
        };
      });
    } else if (result.kind === 'account-changed') {
      stop();
    } else {
      setActionError('more');
    }
  };

  // Opening loads the first page and moves the focus into the popover.
  useEffect(() => {
    if (!open) return;
    popRef.current?.focus();
    void loadFirst();
  }, [open, loadFirst]);

  // Escape and a click outside close it.
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      if (target && (popRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const toggle = (): void => {
    if (stopped.current) return;
    setOpen((value) => !value);
  };

  const markRead = (entry: NotificationItem): void => {
    if (entry.readAt !== null || stopped.current) return;
    const now = new Date().toISOString();
    setList((current) => ({ ...current, items: current.items.map((other) => (other.id === entry.id ? { ...other, readAt: now } : other)) }));
    countVersion.current += 1;
    setUnread((value) => Math.max(0, value - 1));
    void markNotificationRead(base, entry.id).then((result) => {
      if (!result.ok && result.kind === 'account-changed') stop();
    });
  };

  const newest = list.items[0];
  const hasUnread = list.items.some((entry) => entry.readAt === null) || unread > 0;

  const markAll = async (): Promise<void> => {
    if (!newest || stopped.current) return;
    const before = newest.createdAt;
    const cut = Date.parse(before);
    const now = new Date().toISOString();
    // The ids changed here, so a failure puts exactly these back.
    const marked = new Set(list.items.filter((entry) => entry.readAt === null && Date.parse(entry.createdAt) <= cut).map((entry) => entry.id));
    setActionError(null);
    setList((current) => ({
      ...current,
      items: current.items.map((entry) => (marked.has(entry.id) ? { ...entry, readAt: now } : entry)),
    }));
    const result = await markAllNotificationsRead(base, before);
    if (!alive.current) return;
    if (!result.ok) {
      if (result.kind === 'account-changed') {
        stop();
        return;
      }
      setList((current) => ({
        ...current,
        items: current.items.map((entry) => (marked.has(entry.id) && entry.readAt === now ? { ...entry, readAt: null } : entry)),
      }));
      setActionError('all');
      return;
    }
    // Lower the badge now: by what the door marked (an item newer than `before` stays unread).
    countVersion.current += 1;
    setUnread((value) => Math.max(0, value - result.data.updated));
    await refreshCount();
  };

  const onItemClick = (entry: NotificationItem) => (_event: ReactMouseEvent<HTMLElement>): void => {
    markRead(entry);
  };

  const badge = formatUnreadBadge(unread);
  const label = unread > 0 ? fillMessage(t.notificationsUnread, { count: String(Math.floor(unread)) }) : t.notifications;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const now = new Date();

  const content = (entry: NotificationItem): JSX.Element => (
    <>
      <span className="by-app-bell-dot" aria-hidden="true" />
      <span className="by-app-bell-text">
        <span className="by-app-bell-meta">
          <span className="by-app-bell-product">{entry.productName}</span>
          <time className="by-app-bell-time" dateTime={entry.createdAt}>
            {formatNotificationTime(entry.createdAt, now, locale)}
          </time>
          {entry.priority === 'high' ? <span className="by-app-bell-high">{t.notificationsImportant}</span> : null}
        </span>
        <span className="by-app-bell-item-title">{entry.title}</span>
        <span className="by-app-bell-item-body">{entry.body}</span>
        {entry.readAt === null ? <span className="by-app-sr">{t.notificationsUnreadItem}</span> : null}
      </span>
    </>
  );

  const row = (entry: NotificationItem): JSX.Element => {
    const unreadFlag = entry.readAt === null ? 'true' : 'false';
    const priority = entry.priority;
    if (entry.link && isAllowedNotificationLink(entry.link)) {
      const sameTab = linkOpensInSameTab(entry.link, origin);
      return (
        <li className="by-app-bell-row" key={entry.id}>
          <a
            className="by-app-bell-item"
            href={entry.link}
            target={sameTab ? undefined : '_blank'}
            rel={sameTab ? undefined : 'noopener'}
            data-unread={unreadFlag}
            data-priority={priority}
            onClick={onItemClick(entry)}
          >
            {content(entry)}
            {sameTab ? null : <span className="by-app-sr"> {t.opensInNewTab}</span>}
          </a>
        </li>
      );
    }
    return (
      <li className="by-app-bell-row" key={entry.id}>
        <button type="button" className="by-app-bell-item" data-unread={unreadFlag} data-priority={priority} onClick={onItemClick(entry)}>
          {content(entry)}
        </button>
      </li>
    );
  };

  let body: JSX.Element;
  if (list.status === 'ready' && list.items.length > 0) {
    body = (
      <>
        <ul className="by-app-bell-list">{list.items.map(row)}</ul>
        {actionError ? (
          <div className="by-app-bell-state by-app-bell-inline-error" role="alert">
            <p className="by-app-bell-state-text">{t.notificationsError}</p>
            <button
              type="button"
              className="by-app-btn by-app-btn-secondary by-app-btn-sm"
              onClick={() => void (actionError === 'more' ? loadMore() : markAll())}
            >
              {t.tryAgain}
            </button>
          </div>
        ) : null}
        {list.nextCursor && actionError !== 'more' ? (
          <div className="by-app-bell-more">
            <button type="button" className="by-app-btn by-app-btn-secondary by-app-btn-sm" disabled={loadingMore} onClick={() => void loadMore()}>
              {t.notificationsLoadMore}
            </button>
          </div>
        ) : null}
      </>
    );
  } else if (list.status === 'ready') {
    body = <p className="by-app-bell-state">{t.notificationsEmpty}</p>;
  } else if (list.status === 'error') {
    body = (
      <div className="by-app-bell-state" role="alert">
        <p className="by-app-bell-state-text">{t.notificationsError}</p>
        <button type="button" className="by-app-btn by-app-btn-secondary by-app-btn-sm" onClick={() => void loadFirst()}>
          {t.tryAgain}
        </button>
      </div>
    );
  } else {
    body = (
      <div className="by-app-bell-loading" role="status" aria-busy="true" aria-live="polite">
        <span className="by-app-sr">{t.loading}</span>
        {Array.from({ length: SKELETON_ROWS }, (_, index) => (
          <div className="by-app-bell-skel" key={index} aria-hidden="true">
            <span className="by-app-skel" />
            <span className="by-app-skel" />
          </div>
        ))}
      </div>
    );
  }

  const settings = settingsInternal ? (
    <Link href={settingsHref} className="by-app-bell-settings" onClick={() => setOpen(false)}>
      {t.notificationsSettings}
    </Link>
  ) : (
    <a href={settingsHref} className="by-app-bell-settings" target="_blank" rel="noopener" onClick={() => setOpen(false)}>
      {t.notificationsSettings}
      <span aria-hidden="true"> ↗</span>
      <span className="by-app-sr"> {t.opensInNewTab}</span>
    </a>
  );

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="by-app-top-btn by-app-bell"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        onClick={toggle}
      >
        <IconBell size={18} strokeWidth={1.8} />
        {badge ? (
          <span className="by-app-bell-badge" aria-hidden="true">
            {badge}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={popRef}
          id={popId}
          className="by-app-bell-pop"
          role="dialog"
          aria-labelledby={titleId}
          tabIndex={-1}
          data-layout={forceMobile ? 'mobile' : undefined}
        >
          <div className="by-app-bell-head">
            <h2 className="by-app-bell-title" id={titleId}>
              {t.notifications}
            </h2>
            <button type="button" className="by-app-bell-all" disabled={!hasUnread || !newest} onClick={() => void markAll()}>
              {t.notificationsMarkAllRead}
            </button>
          </div>
          <div className="by-app-bell-body">{body}</div>
          <div className="by-app-bell-foot">{settings}</div>
        </div>
      ) : null}
    </>
  );
}

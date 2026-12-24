'use client';

/**
 * The frame of the access dialog: backdrop, focus, Escape. Same look as the
 * frame of `ShareDialog`; below 760 px it fills the page. The body scrolls, the
 * foot stays, so a message such as "Undo" is always in sight.
 */
import type { JSX, ReactNode } from 'react';
import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/share-primitives/Card';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface AccessShellProps {
  title: string;
  subtitle?: ReactNode;
  busy: boolean;
  onClose(): void;
  children: ReactNode;
  foot: ReactNode;
}

export function AccessShell({
  title,
  subtitle,
  busy,
  onClose,
  children,
  foot,
}: AccessShellProps): JSX.Element {
  const t = useTranslations('share');
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropArmed = useRef(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // The shell is mounted while the dialog is open, so mounting is opening.
  useEffect(() => {
    const node = dialogRef.current;
    const opener = document.activeElement as HTMLElement | null;
    node?.focus();

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !node) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!first) {
        event.preventDefault();
        node.focus();
      } else if (event.shiftKey && (active === first || active === node || !node.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !node.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      opener?.focus?.();
    };
  }, []);

  // A control that disappears or is disabled while it has the focus (a removed
  // row, a saving row) hands the focus to the page. Bring it back in.
  useEffect(() => {
    if (document.activeElement === document.body) dialogRef.current?.focus();
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 min-[760px]:p-4"
      onMouseDown={(event) => {
        backdropArmed.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || !backdropArmed.current) return;
        backdropArmed.current = false;
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="h-full w-full outline-none min-[760px]:h-auto min-[760px]:max-w-lg"
      >
        <Card
          variant="elevated"
          padding="none"
          className="flex h-full flex-col bg-white max-[759px]:rounded-none max-[759px]:border-0 min-[760px]:h-auto min-[760px]:max-h-[85vh]"
        >
          <div className="flex items-start justify-between gap-3 p-5 pb-0 sm:p-6 sm:pb-0">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="break-words text-base font-semibold text-content-primary"
              >
                {title}
              </h2>
              {subtitle}
            </div>
            <button
              type="button"
              aria-label={t('dialog.close')}
              onClick={onClose}
              className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg text-content-tertiary transition-colors hover:bg-surface-secondary hover:text-content-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div
            className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6"
            aria-busy={busy}
          >
            {children}
          </div>
          <div className="border-t border-black/5 px-5 py-4 sm:px-6">{foot}</div>
        </Card>
      </div>
    </div>
  );
}

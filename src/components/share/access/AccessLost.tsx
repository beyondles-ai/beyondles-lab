'use client';

/**
 * Stands above an editor whose save was refused because the access is gone. The
 * editor keeps the text; here one can take it along and ask for access again.
 */
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import type { AccessEndpoint } from './endpoint';
import { RequestAccess } from './RequestAccess';
import type { LockedDetails, NotAvailable, Ref } from './types';

export interface AccessLostProps {
  /** what the person has written and nobody has saved */
  text: string;
  thing: Ref;
  endpoint: AccessEndpoint;
  /** from the refused save, see `lockedOf`; without it nobody is named */
  details?: LockedDetails | NotAvailable | null;
  via?: string;
  al?: string;
}

export function AccessLost({
  text,
  thing,
  endpoint,
  details,
  via,
  al,
}: AccessLostProps): JSX.Element {
  const t = useTranslations('share');
  const [copied, setCopied] = useState<'yes' | 'by-hand' | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (copied === 'by-hand') {
      fieldRef.current?.focus();
      fieldRef.current?.select();
    }
  }, [copied]);

  async function copy(): Promise<void> {
    let done = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      done = false;
    }
    if (alive.current) setCopied(done ? 'yes' : 'by-hand');
  }

  const locked = details && !('notAvailable' in details) ? details : null;
  const names = !locked
    ? []
    : locked.deciders.length > 0
      ? locked.deciders
      : locked.ownerName
        ? [locked.ownerName]
        : [];

  return (
    <div className="space-y-3 rounded-lg border border-surface-warning bg-surface-warning px-4 py-4">
      <p role="alert" className="break-words text-sm text-content-warning">
        {t('access.lost.text')}
      </p>
      <Button
        type="button"
        variant="primary"
        className="min-h-[44px] w-full min-[760px]:w-auto"
        onClick={() => void copy()}
      >
        {t('access.copyText')}
      </Button>
      <p role="status" className="text-sm text-content-primary empty:hidden">
        {copied === 'yes' ? t('access.lost.copied') : null}
      </p>
      {copied === 'by-hand' && (
        <label className="block space-y-1 text-sm text-content-primary">
          <span className="block">{t('access.lost.byHand')}</span>
          <textarea
            ref={fieldRef}
            readOnly
            rows={5}
            value={text}
            className="block w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm text-content-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </label>
      )}
      {!(details && 'notAvailable' in details) && (
        <RequestAccess
          thing={thing}
          endpoint={endpoint}
          names={names}
          request={locked?.myRequest ?? null}
          levelsOffered={locked?.levelsOffered}
          startLevel="change"
          via={via}
          al={al}
        />
      )}
    </div>
  );
}

'use client';

/** The two states every list of this folder has besides its content. */
import type { JSX } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';

export function Loading(): JSX.Element {
  const t = useTranslations('share');
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">{t('dialog.loading')}</span>
      {['w-full', 'w-2/3', 'w-full'].map((width, index) => (
        <div
          key={index}
          aria-hidden="true"
          data-shimmer=""
          className={`h-4 animate-pulse rounded bg-black/5 motion-reduce:animate-none ${width}`}
        />
      ))}
    </div>
  );
}

export function Unavailable({
  text,
  onRetry,
}: {
  text: string;
  onRetry?(): void;
}): JSX.Element {
  const t = useTranslations('share');
  return (
    <div role="alert" className="space-y-3">
      <p className="break-words text-sm text-content-primary">{text}</p>
      {onRetry && (
        <Button
          type="button"
          variant="secondary"
          className="min-h-[44px] w-full min-[760px]:w-auto"
          onClick={onRetry}
        >
          {t('access.tryAgain')}
        </Button>
      )}
    </div>
  );
}

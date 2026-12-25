'use client';

/** Where the owner of this thing agreed that something else works with it. */
import type { JSX } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { circleNames } from './model';
import type { AccessConsentView } from './types';

export interface AccessConsentsProps {
  consents: AccessConsentView[];
  /** false: shown without controls */
  mayDecide: boolean;
  isBusy(consentId: string): boolean;
  onDecide(consent: AccessConsentView, approve: boolean): void;
  onEnd(consent: AccessConsentView): void;
}

export function AccessConsents({
  consents,
  mayDecide,
  isBusy,
  onDecide,
  onEnd,
}: AccessConsentsProps): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();
  const button = 'min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto';

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-content-secondary">{t('access.consent.heading')}</h3>
      <ul className="space-y-2">
        {consents.map((consent) => {
          const owner = consent.usedBy.ownerName ?? t('access.unnamed.other');
          const what = consent.usedBy.label
            ? t('access.consent.usedBy', { title: consent.usedBy.label, owner })
            : t('access.consent.usedByHidden', { owner });
          const { all: circle } = circleNames(consent, {
            other: t('access.unnamed.other'),
            guests: consent.guests ? t('access.consent.guests') : '',
          });
          return (
            <li
              key={consent.id}
              className="flex flex-col gap-2 rounded-lg border border-black/5 bg-surface-secondary px-3 py-2 min-[760px]:flex-row min-[760px]:items-center"
            >
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm text-content-primary">{what}</p>
                {circle.length > 0 && (
                  <p className="break-words text-xs text-content-tertiary">
                    {t('access.consent.circle', {
                      names: format.list(circle, { type: 'conjunction' }),
                    })}
                  </p>
                )}
                {consent.open && (
                  <p className="text-xs text-content-secondary">{t('access.consent.open')}</p>
                )}
              </div>
              {mayDecide && consent.open && (
                <div className="flex flex-col gap-2 min-[760px]:flex-row">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={button}
                    disabled={isBusy(consent.id)}
                    onClick={() => onDecide(consent, true)}
                  >
                    {t('access.consent.allow')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={button}
                    disabled={isBusy(consent.id)}
                    onClick={() => onDecide(consent, false)}
                  >
                    {t('access.consent.deny')}
                  </Button>
                </div>
              )}
              {mayDecide && !consent.open && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className={button}
                  disabled={isBusy(consent.id)}
                  onClick={() => onEnd(consent)}
                >
                  {t('access.consent.end')}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

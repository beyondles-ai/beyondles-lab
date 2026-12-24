'use client';

/** Open requests for this thing, on top of the dialog, each with its answers. */
import type { JSX } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { requestAnswers, type RequestAnswer } from './model';
import type { AccessRequestView, StoredLevel } from './types';

export interface AccessRequestsProps {
  requests: AccessRequestView[];
  levelsOffered: StoredLevel[];
  isBusy(requestId: string): boolean;
  onAnswer(request: AccessRequestView, answer: RequestAnswer): void;
}

export function AccessRequests({
  requests,
  levelsOffered,
  isBusy,
  onAnswer,
}: AccessRequestsProps): JSX.Element {
  const t = useTranslations('share');
  return (
    <ul className="space-y-2" aria-label={t('access.request.heading')}>
      {requests.map((request) => {
        const name = request.name ?? t('access.unnamed.person');
        return (
          <li key={request.id} className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-3">
            <p className="break-words text-sm text-content-primary">
              {request.level === 'change'
                ? t('access.request.incomingChange', { name })
                : request.level === 'use'
                  ? t('access.request.incomingUse', { name })
                  : t('access.request.incomingSee', { name })}
            </p>
            {request.reason && (
              <p className="mt-1 whitespace-pre-line break-words text-xs text-content-secondary">
                {request.reason}
              </p>
            )}
            <div className="mt-2 flex flex-col gap-2 min-[760px]:flex-row min-[760px]:flex-wrap">
              {requestAnswers(request.level, levelsOffered).map((answer) => (
                <Button
                  key={answer.textKey}
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto"
                  disabled={isBusy(request.id)}
                  onClick={() => onAnswer(request, answer)}
                >
                  {t(answer.textKey)}
                </Button>
              ))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

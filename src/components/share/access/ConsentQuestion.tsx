'use client';

/**
 * The question to an owner whether something else may work with his thing, with
 * the two answers. The words of the contract, section 15.5.
 */
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { AccessError, type AccessEndpoint } from './endpoint';
import { circleNames, codeOf, errorKey, isGone, refusalText } from './model';
import type { AccessConsentView } from './types';

export interface ConsentQuestionProps {
  /** from `consents` of the owner's own thing */
  consent: AccessConsentView;
  /** the owner's thing that would be used; the type `mailbox` is called "your mailbox" */
  used: { type: string; title: string };
  endpoint: Pick<AccessEndpoint, 'decideConsent'>;
  onDecided?(approved: boolean): void;
  /**
   * Sentences for the codes of the product's own `beforeChange`, by code, in the language of the page:
   * `{ UNDER_REVIEW: 'Ask the review team first.' }`. A code without one gets the general sentence.
   */
  refusals?: Readonly<Record<string, string>>;
}

export function ConsentQuestion({
  consent,
  used,
  endpoint,
  onDecided,
  refusals,
}: ConsentQuestionProps): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function decide(approve: boolean): Promise<void> {
    if (working.current) return;
    working.current = true;
    setBusy(approve ? 'allow' : 'deny');
    setProblem(null);
    try {
      await endpoint.decideConsent(consent.id, approve);
      if (alive.current) {
        setAnswer(approve ? t('access.consent.allowed') : t('access.consent.denied'));
        boxRef.current?.focus();
      }
      onDecided?.(approve);
    } catch (error) {
      if (!alive.current) return;
      if (isGone(error)) setGone(true);
      else if (codeOf(error) === 'ALREADY_DECIDED') {
        const by = error instanceof AccessError ? error.details.decidedBy : null;
        setAnswer(
          typeof by === 'string'
            ? t('access.request.already', { name: by })
            : t('access.request.alreadyPlain')
        );
        boxRef.current?.focus();
      } else setProblem(refusalText(error, refusals) ?? t(errorKey(error)));
    } finally {
      working.current = false;
      if (alive.current) setBusy(null);
    }
  }

  if (gone) {
    return (
      <p role="alert" className="text-sm text-content-primary">
        {t('access.noAccess')}
      </p>
    );
  }

  const other = t('access.unnamed.other');
  const join = (names: string[]): string => format.list(names, { type: 'conjunction' });
  const { named, all } = circleNames(consent, {
    other,
    guests: consent.guests ? t('access.consent.guests') : '',
  });
  const names = all.length > 0 ? all : [other];
  // Nobody joins the guests later.
  const teams = consent.teams ?? (consent.guests ? named : names);
  const said = answer ?? (consent.open ? null : t('access.consent.allowed'));
  const button = 'min-h-[44px] w-full min-[760px]:w-auto';

  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      className="flex flex-col gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-4 outline-none"
    >
      <p className="break-words text-sm text-content-primary">
        {t('access.consent.ask', {
          name: consent.askedBy ?? other,
          team: join(names),
          // Guests are always several.
          count: consent.guests ? names.length + 1 : names.length,
          what: used.type,
          thing: used.title,
          hidden: consent.usedBy.label ? 'no' : 'yes',
          title: consent.usedBy.label ?? '',
          owner: consent.usedBy.ownerName ?? other,
          joining: teams.length > 0 ? 'yes' : 'no',
          teams: join(teams),
        })}
      </p>
      {said === null && (
        <div className="flex flex-col gap-2 min-[760px]:flex-row">
          <Button
            type="button"
            variant="primary"
            className={button}
            isLoading={busy === 'allow'}
            disabled={busy !== null}
            onClick={() => void decide(true)}
          >
            {t('access.consent.allow')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className={button}
            isLoading={busy === 'deny'}
            disabled={busy !== null}
            onClick={() => void decide(false)}
          >
            {t('access.consent.deny')}
          </Button>
        </div>
      )}
      <p role="status" className="break-words text-sm font-medium text-content-primary empty:hidden">
        {said}
      </p>
      {problem && (
        <p role="alert" className="break-words text-sm text-content-error">
          {problem}
        </p>
      )}
    </div>
  );
}

/** For somebody who waits: the thing works for him only after an owner agreed. */
export function ConsentWaiting({ ownerName }: { ownerName: string | null }): JSX.Element {
  const t = useTranslations('share');
  return (
    <p className="break-words rounded-lg border border-black/5 bg-surface-secondary px-3 py-3 text-sm text-content-primary">
      {t('access.consent.waiting', { owner: ownerName ?? t('access.unnamed.other') })}
    </p>
  );
}

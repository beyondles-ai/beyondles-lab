'use client';

/**
 * The question to an owner whether something else may work with his thing, with
 * the two answers. The words of the contract, section 15.5.
 */
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { ConsentTerms } from './AccessConsents';
import { AccessError, type AccessEndpoint } from './endpoint';
import {
  circleNames,
  codeOf,
  consentAnswer,
  errorKey,
  isGone,
  limitNames,
  refusalText,
} from './model';
import type { AccessConsentView } from './types';

export interface ConsentQuestionProps {
  /** from `consents` of the owner's own thing */
  consent: AccessConsentView;
  /** the owner's thing that would be used; the type `mailbox` is called "your mailbox" */
  used: { type: string; title: string };
  endpoint: Pick<AccessEndpoint, 'decideConsent'>;
  onDecided?(approved: boolean): void;
  /**
   * Reads the question again, `null` when it is gone. Called when it has moved on since it was shown: the
   * new one then stands in its place. Without it a yes is closed until the page hands in the new `consent`.
   */
  reload?(): Promise<AccessConsentView | null>;
  /**
   * Sentences for the codes of the product's own `beforeChange`, by code, in the language of the page:
   * `{ UNDER_REVIEW: 'Ask the review team first.' }`. A code without one gets the general sentence.
   */
  refusals?: Readonly<Record<string, string>>;
}

/** Which question somebody reads. Another mark is another question, also under the same id. */
function questionKey({ id, open, fingerprint }: AccessConsentView): string {
  return JSON.stringify([id, open, fingerprint ?? null]);
}

export function ConsentQuestion({
  consent: given,
  used,
  endpoint,
  onDecided,
  reload,
  refusals,
}: ConsentQuestionProps): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();
  const givenKey = questionKey(given);
  /** the question that was read again, in the place of the one the page handed in */
  const [newer, setNewer] = useState<{ insteadOf: string; consent: AccessConsentView } | null>(null);
  const consent = newer?.insteadOf === givenKey ? newer.consent : given;
  const key = questionKey(consent);
  const [busy, setBusy] = useState<'allow' | 'deny' | 'reload' | null>(null);
  // What is known belongs to one question, by its key, and is never said about the next one.
  const [answered, setAnswered] = useState<{ key: string; text: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(null);
  const [goneKey, setGoneKey] = useState<string | null>(null);
  /** the question the server no longer asks: it gets no yes */
  const [outdatedKey, setOutdatedKey] = useState<string | null>(null);
  /** true until the next answer: the question is not the one that was read before */
  const [changed, setChanged] = useState(false);
  const answer = answered?.key === key ? answered.text : null;
  const problem = failure?.key === key ? failure.text : null;
  const boxRef = useRef<HTMLDivElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Shows the question as it is asked now. Sends no answer: the person has to read it first. */
  async function readAgain(): Promise<void> {
    if (!reload) return;
    try {
      const next = await reload();
      if (!alive.current) return;
      if (next) setNewer({ insteadOf: givenKey, consent: next });
      else setGoneKey(key);
    } catch (error) {
      if (!alive.current) return;
      if (isGone(error)) setGoneKey(key);
      else setFailure({ key, text: t(errorKey(error)) });
    }
  }

  /** One thing after the other: while one runs, no click counts. */
  async function run(what: 'allow' | 'deny' | 'reload', work: () => Promise<void>): Promise<void> {
    if (working.current) return;
    working.current = true;
    setBusy(what);
    setFailure(null);
    try {
      await work();
    } finally {
      working.current = false;
      if (alive.current) setBusy(null);
    }
  }

  async function decide(approve: boolean): Promise<void> {
    const setAnswer = (text: string): void => setAnswered({ key, text });
    try {
      await endpoint.decideConsent(...consentAnswer(consent, approve));
      if (alive.current) {
        setChanged(false);
        setAnswer(approve ? t('access.consent.allowed') : t('access.consent.denied'));
        boxRef.current?.focus();
      }
      onDecided?.(approve);
    } catch (error) {
      if (!alive.current) return;
      if (isGone(error)) setGoneKey(key);
      else if (codeOf(error) === 'QUESTION_CHANGED') {
        setOutdatedKey(key);
        setChanged(true);
        boxRef.current?.focus();
        await readAgain();
      } else if (codeOf(error) === 'ALREADY_DECIDED') {
        const by = error instanceof AccessError ? error.details.decidedBy : null;
        setAnswer(
          typeof by === 'string'
            ? t('access.request.already', { name: by })
            : t('access.request.alreadyPlain')
        );
        boxRef.current?.focus();
      } else setFailure({ key, text: refusalText(error, refusals) ?? t(errorKey(error)) });
    }
  }

  if (goneKey === key) {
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
  const outdated = outdatedKey === key;
  const words = {
    name: consent.askedBy ?? other,
    team: join(names),
    thing: used.title,
    hidden: consent.usedBy.label ? 'no' : 'yes',
    title: consent.usedBy.label ?? '',
    owner: consent.usedBy.ownerName ?? other,
    joining: teams.length > 0 ? 'yes' : 'no',
    teams: join(teams),
  };
  const button = 'min-h-[44px] w-full min-[760px]:w-auto';

  return (
    <div
      ref={boxRef}
      tabIndex={-1}
      className="flex flex-col gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-4 outline-none"
    >
      <p className="break-words text-sm text-content-primary">
        {consent.about === 'limits'
          ? t('access.consent.askLimits', words)
          : t('access.consent.ask', {
              ...words,
              // Guests are always several.
              count: consent.guests ? names.length + 1 : names.length,
              what: used.type,
              level: consent.requestedLevel ?? 'use',
              limited: limitNames(consent) ? 'yes' : 'no',
            })}
      </p>
      <ConsentTerms consent={consent} />
      {said === null && (
        <div className="flex flex-col gap-2 min-[760px]:flex-row">
          {!outdated || busy === 'allow' ? (
            <Button
              type="button"
              variant="primary"
              className={button}
              isLoading={busy === 'allow'}
              disabled={busy !== null}
              onClick={() => void run('allow', () => decide(true))}
            >
              {t('access.consent.allow')}
            </Button>
          ) : (
            reload && (
              <Button
                type="button"
                variant="secondary"
                className={button}
                isLoading={busy === 'reload'}
                disabled={busy !== null}
                onClick={() => void run('reload', readAgain)}
              >
                {t('access.tryAgain')}
              </Button>
            )
          )}
          <Button
            type="button"
            variant="secondary"
            className={button}
            isLoading={busy === 'deny'}
            disabled={busy !== null}
            onClick={() => void run('deny', () => decide(false))}
          >
            {t('access.consent.deny')}
          </Button>
        </div>
      )}
      <p role="status" className="break-words text-sm font-medium text-content-primary empty:hidden">
        {said ?? (changed ? t('access.consent.changed') : null)}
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

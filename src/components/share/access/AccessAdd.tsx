'use client';

/**
 * Adding: search, choose one or several, one level for all, Share.
 *
 * As soon as somebody is chosen the server is asked what the change would open.
 * Share stays inactive until that answer is there and every question in it is
 * answered. The choice itself lives in the dialog, so it survives a list that
 * somebody else changed meanwhile.
 */
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import type { AccessEndpoint } from './endpoint';
import { AccessSearch } from './AccessSearch';
import { AccessWarnings } from './AccessWarnings';
import { LevelSelect } from './LevelSelect';
import {
  NO_ANSWERS,
  allAnswered,
  answersPatch,
  errorKey,
  hintKey,
  mergeWarnings,
  type WarningAnswers,
} from './model';
import type {
  AccessPatch,
  AccessPreview,
  AccessThingRef,
  AccessWarning,
  FullAccessState,
  PeopleResult,
  StoredLevel,
} from './types';
import { usePrincipalName } from './use-principal-name';
import { useSearchLabel } from './wording';

export interface AccessAddProps {
  thing: AccessThingRef;
  state: FullAccessState;
  endpoint: AccessEndpoint;
  productName?: string;
  chosen: PeopleResult[];
  onChosen(chosen: PeopleResult[]): void;
  level: StoredLevel;
  onLevel(level: StoredLevel): void;
  /** warnings the server sent with a refused save, on top of the preview */
  refused: AccessWarning[];
  saving: boolean;
  /** The preview met a list or a right that is no longer the one on screen. */
  onOutdated(error: unknown): void;
  onShare(patch: Omit<AccessPatch, 'expectedVersion'>): void;
}

export function AccessAdd({
  thing,
  state,
  endpoint,
  productName,
  chosen,
  onChosen,
  level,
  onLevel,
  refused,
  saving,
  onOutdated,
  onShare,
}: AccessAddProps): JSX.Element {
  const t = useTranslations('share');
  const nameOf = usePrincipalName();
  const searchLabel = useSearchLabel(state.kindsOffered);
  /** `question` says which choice the answer belongs to. */
  const [preview, setPreview] = useState<{ question: string; answer: AccessPreview } | null>(null);
  const [failed, setFailed] = useState<{ question: string; key: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [given, setGiven] = useState<{ question: string; answers: WarningAnswers } | null>(null);

  const set = chosen.map((one) => ({ principal: one.principal, level }));
  const question = set.length === 0 ? '' : JSON.stringify([state.version, set]);
  const latest = useRef({ thing, endpoint, onOutdated });
  useEffect(() => {
    latest.current = { thing, endpoint, onOutdated };
  });

  useEffect(() => {
    if (question === '') return undefined;
    let outdated = false;
    const [expectedVersion, entries] = JSON.parse(question) as [number, AccessPatch['set']];
    setFailed(null);
    latest.current.endpoint
      .preview(latest.current.thing, { expectedVersion, set: entries })
      .then(
        (answer) => {
          if (!outdated) setPreview({ question, answer });
        },
        (error: unknown) => {
          if (outdated) return;
          setFailed({ question, key: errorKey(error) });
          latest.current.onOutdated(error);
        }
      );
    return () => {
      outdated = true;
    };
  }, [question, attempt]);

  const current = preview?.question === question ? preview.answer : null;
  const problem = failed?.question === question ? failed.key : null;
  const answers = given?.question === question ? given.answers : NO_ANSWERS;
  const warnings = mergeWarnings(current?.warnings ?? [], refused);
  const ready = current !== null && allAnswered(warnings, answers) && !saving;

  const listed = new Set(
    state.entries.filter((entry) => !entry.inheritedFrom).map((entry) => entry.principal)
  );

  function blockedBecause(result: PeopleResult): string | null {
    if (result.kind === 'org' && !state.orgSharingAllowed) return t('access.orgOff');
    if (state.owner && result.principal === `user:${state.owner.userId}`) return t('access.owner');
    if (listed.has(result.principal)) return t('access.alreadyListed');
    if (!result.disabledReason) return null;
    return result.disabledReason === 'ORG_SHARING_OFF'
      ? t('access.orgOff')
      : t('access.cannotChoose');
  }

  const names = chosen.map((one) => nameOf(one.principal, one.label));
  const hint = hintKey(state.kind.type, level);

  return (
    <section className="space-y-3">
      <AccessSearch
        endpoint={endpoint}
        type={thing.type}
        label={searchLabel}
        blockedBecause={blockedBecause}
        isChosen={(principal) => chosen.some((one) => one.principal === principal)}
        onPick={(result) =>
          onChosen(
            chosen.some((one) => one.principal === result.principal)
              ? chosen.filter((one) => one.principal !== result.principal)
              : [...chosen, result]
          )
        }
      />

      {chosen.length > 0 && (
        <div className="space-y-3 rounded-lg border border-black/10 p-3">
          <ul className="flex flex-wrap gap-2" aria-label={t('access.chosen')}>
            {chosen.map((one, index) => (
              <li
                key={one.principal}
                className="flex min-w-0 max-w-full items-center gap-1 rounded-lg bg-surface-secondary py-1 pl-3 pr-1 text-sm text-content-primary"
              >
                <span className="min-w-0 break-words">{names[index]}</span>
                <button
                  type="button"
                  aria-label={t('access.unchoose', { name: names[index] })}
                  disabled={saving}
                  onClick={() => onChosen(chosen.filter((other) => other !== one))}
                  className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-lg text-content-tertiary hover:bg-white hover:text-content-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <LevelSelect
              label={t('access.levelForAll')}
              value={level}
              levels={state.levelsOffered}
              disabled={saving}
              onChange={onLevel}
            />
            {hint && <p className="min-w-0 text-xs text-content-tertiary">{t(hint)}</p>}
          </div>

          {chosen.map((one, index) =>
            one.noProductAccess ? (
              <p key={one.principal} className="break-words text-xs text-content-secondary">
                {productName
                  ? t('access.noProduct', { name: names[index], product: productName })
                  : t('access.noProductPlain', { name: names[index] })}
              </p>
            ) : null
          )}

          <AccessWarnings
            warnings={warnings}
            pending={current?.pending}
            names={names}
            ownerName={state.owner?.name ?? state.managedBy?.label ?? null}
            answers={answers}
            onAnswers={(next) => setGiven({ question, answers: next })}
          />

          {problem && (
            <p role="alert" className="text-xs text-content-error">
              {t(problem)}{' '}
              <button
                type="button"
                onClick={() => setAttempt(attempt + 1)}
                className="font-medium underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                {t('access.tryAgain')}
              </button>
            </p>
          )}

          <Button
            type="button"
            variant="primary"
            className="min-h-[44px] w-full min-[760px]:w-auto"
            disabled={!ready}
            isLoading={saving}
            onClick={() => onShare({ set, ...answersPatch(warnings, answers) })}
          >
            {t('access.share')}
          </Button>
        </div>
      )}
    </section>
  );
}

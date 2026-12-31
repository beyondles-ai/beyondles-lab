'use client';

/**
 * The rare things: access for this thing only, what the thing lies in, a new owner, the open internet,
 * where it is used and what it works with. What a person may do comes from `actions`; a part without
 * any content is not drawn.
 */
import type { JSX, ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { cx } from '../cx';
import { AccessSearch } from './AccessSearch';
import { AccessWarnings } from './AccessWarnings';
import type { AccessEndpoint } from './endpoint';
import {
  NO_ANSWERS,
  allAnswered,
  answersPatch,
  errorKey,
  isContainer,
  levelKey,
  mergeWarnings,
  type WarningAnswers,
} from './model';
import type {
  AccessPatch,
  AccessPreview,
  AccessThingRef,
  AccessUsedThing,
  AccessWarning,
  FullAccessState,
  PeopleResult,
} from './types';
import { usePrincipalName } from './use-principal-name';

export interface AccessMoreProps {
  thing: AccessThingRef;
  state: FullAccessState;
  endpoint: AccessEndpoint;
  saving: boolean;
  /** warnings the server sent with a refused hand-over, on top of the preview */
  refused?: { principal: string; warnings: AccessWarning[] } | null;
  /** `name` is the new owner, for the message afterwards */
  onChange(patch: Omit<AccessPatch, 'expectedVersion'>, name?: string): void;
}

const BUTTON = 'min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto';

export function AccessMore({
  thing,
  state,
  endpoint,
  saving,
  refused,
  onChange,
}: AccessMoreProps): JSX.Element | null {
  const t = useTranslations('share');
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const may = (action: 'inherits' | 'transfer' | 'public'): boolean =>
    state.humanPresent && state.actions[action];

  const parts: ReactNode[] = [];
  if (state.inherits && may('inherits')) {
    parts.push(
      state.inherits.on ? (
        <OwnAccess key="own" state={state} saving={saving} onChange={onChange} />
      ) : (
        <BackToParent key="back" state={state} saving={saving} onChange={onChange} />
      )
    );
  }
  // Not while the thing has the access of its place: the product then decides by the place itself, and
  // leaving that access writes the entry anyway.
  const listed = [...state.entries, ...state.pending].some(({ principal }) => isContainer(state, principal));
  if (state.humanPresent && state.actions.container && state.container && !state.inherits?.on && !listed) {
    parts.push(
      <Container key="container" state={state} entry={state.container} saving={saving} onChange={onChange} />
    );
  }
  if (may('transfer')) {
    parts.push(
      <Transfer
        key="transfer"
        thing={thing}
        state={state}
        endpoint={endpoint}
        saving={saving}
        refused={refused}
        onChange={onChange}
      />
    );
  }
  if (state.public.offered && may('public')) {
    parts.push(<Public key="public" state={state} saving={saving} onChange={onChange} />);
  }
  if (state.usedIn) {
    parts.push(
      <Part key="used" title={t('access.whereUsed')}>
        <p className="text-xs text-content-tertiary">
          {'unavailable' in state.usedIn
            ? t('access.usedInUnavailable')
            : state.usedIn.count === 0
              ? t('access.usedNowhere')
              : t(state.usedIn.morePeople ? 'access.usedInMore' : 'access.usedIn', { n: state.usedIn.count, m: state.usedIn.people })}
        </p>
      </Part>
    );
  }
  const used = state.usedThings;
  if (used && ('unavailable' in used || used.length > 0)) {
    parts.push(<WorksWith key="uses" used={used} />);
  }
  if (parts.length === 0) return null;

  return (
    <section className="border-t border-black/5 pt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 rounded-lg text-sm font-medium text-content-secondary hover:text-content-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <ChevronDown className={cx('h-4 w-4', open && 'rotate-180')} aria-hidden="true" />
        {t('access.more')}
      </button>
      <div id={panelId} hidden={!open} className="mt-3 space-y-5">
        {open && parts}
      </div>
    </section>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <div className="space-y-2">
      <h3 className="break-words text-sm font-medium text-content-primary">{title}</h3>
      {children}
    </div>
  );
}

/** A thing the reader may not see is told by its owner only. */
function WorksWith({ used }: { used: NonNullable<FullAccessState['usedThings']> }): JSX.Element {
  const t = useTranslations('share');
  const title = t('access.worksWith');
  if ('unavailable' in used) {
    return (
      <Part title={title}>
        <p className="text-xs text-content-tertiary">{t('access.usedInUnavailable')}</p>
      </Part>
    );
  }
  function nameOf({ label, ownerName, mine }: AccessUsedThing): string {
    if (label === null) {
      return ownerName ? t('access.consent.usedByHidden', { owner: ownerName }) : t('access.run.hidden');
    }
    return ownerName && !mine
      ? t('access.consent.usedBy', { title: label, owner: ownerName })
      : t('access.what.titled', { title: label });
  }
  return (
    <Part title={title}>
      <ul aria-label={title} className="space-y-1 text-xs text-content-tertiary">
        {used.map((one, index) => (
          <li
            key={`${one.ref.product}/${one.ref.type}/${one.ref.id}|${one.slot ?? index}`}
            className="break-words"
          >
            {nameOf(one)}
          </li>
        ))}
      </ul>
    </Part>
  );
}

type PartProps = Pick<AccessMoreProps, 'state' | 'saving' | 'onChange'>;

function useParentName(state: FullAccessState): string {
  const t = useTranslations('share');
  return state.inherits?.parent.title ?? t('access.own.parentUnnamed');
}

function OwnAccess({ state, saving, onChange }: PartProps): JSX.Element {
  const t = useTranslations('share');
  const parent = useParentName(state);
  return (
    <Part title={t('access.own.set')}>
      <p className="break-words text-xs text-content-tertiary">
        {t('access.own.explain', { parent })}
      </p>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className={BUTTON}
        disabled={saving}
        onClick={() => onChange({ inherits: false })}
      >
        {t('access.own.set')}
      </Button>
    </Part>
  );
}

/** Not on the list yet. Once it is there, it is taken off there. */
function Container({
  state,
  entry,
  saving,
  onChange,
}: PartProps & { entry: NonNullable<FullAccessState['container']> }): JSX.Element {
  const t = useTranslations('share');
  const container = usePrincipalName(state)(entry.principal, null);
  const hintId = useId();
  return (
    <div className="space-y-1">
      <label className="flex cursor-pointer items-center gap-2 py-1 text-sm text-content-primary">
        <input
          type="checkbox"
          role="switch"
          checked={false}
          disabled={saving}
          aria-describedby={hintId}
          onChange={() => onChange({ set: [entry] })}
          className="h-4 w-4 flex-shrink-0 accent-primary"
        />
        <span className="min-w-0 break-words">{t('access.container.works', { container })}</span>
      </label>
      <p id={hintId} className="break-words text-xs text-content-tertiary">
        {t('access.container.passesOn', { container })}
      </p>
    </div>
  );
}

/** The entries that go beyond the parent end unless they are ticked. Nothing is ticked at first. */
function BackToParent({ state, saving, onChange }: PartProps): JSX.Element {
  const t = useTranslations('share');
  const nameOf = usePrincipalName(state);
  const parent = useParentName(state);
  const [keep, setKeep] = useState<string[]>([]);
  // Somebody else may have changed the list since the tick was set.
  const kept = keep.filter((one) => state.beyondParent.some((entry) => entry.principal === one));
  return (
    <Part title={t('access.own.back', { parent })}>
      {state.beyondParent.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-xs text-content-tertiary">{t('access.own.keep')}</legend>
          {state.beyondParent.map((entry) => (
            <label
              key={entry.principal}
              className="flex cursor-pointer items-center gap-2 py-1 text-sm text-content-primary"
            >
              <input
                type="checkbox"
                checked={kept.includes(entry.principal)}
                disabled={saving}
                onChange={(event) =>
                  setKeep(
                    event.target.checked
                      ? [...kept, entry.principal]
                      : kept.filter((one) => one !== entry.principal)
                  )
                }
                className="h-4 w-4 flex-shrink-0 accent-primary"
              />
              <span className="min-w-0 break-words">{nameOf(entry.principal, entry.label)}</span>
              <span className="flex-shrink-0 text-xs text-content-tertiary">
                {t(levelKey(entry.level))}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className={BUTTON}
        disabled={saving}
        onClick={() => onChange({ inherits: true, keep: kept })}
      >
        {t('access.own.backButton')}
      </Button>
    </Part>
  );
}

/**
 * A new owner gets everything the thing works with. As soon as somebody is chosen the server is asked
 * what that is, like for a share, and the button stays inactive until every question is answered.
 */
function Transfer({
  thing,
  state,
  endpoint,
  saving,
  refused,
  onChange,
}: PartProps & Pick<AccessMoreProps, 'thing' | 'endpoint' | 'refused'>): JSX.Element {
  const t = useTranslations('share');
  const [target, setTarget] = useState<PeopleResult | null>(null);
  /** `question` says which choice the answer belongs to. */
  const [preview, setPreview] = useState<{ question: string; answer: AccessPreview } | null>(null);
  const [failed, setFailed] = useState<{ question: string; key: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [given, setGiven] = useState<{ question: string; answers: WarningAnswers } | null>(null);

  const question = target ? JSON.stringify([state.version, target.principal]) : '';
  const latest = useRef({ thing, endpoint });
  useEffect(() => {
    latest.current = { thing, endpoint };
  });

  useEffect(() => {
    if (question === '') return undefined;
    let outdated = false;
    const [expectedVersion, transferTo] = JSON.parse(question) as [number, string];
    setFailed(null);
    latest.current.endpoint.preview(latest.current.thing, { expectedVersion, transferTo }).then(
      (answer) => {
        if (!outdated) setPreview({ question, answer });
      },
      (error: unknown) => {
        if (!outdated) setFailed({ question, key: errorKey(error) });
      }
    );
    return () => {
      outdated = true;
    };
  }, [question, attempt]);

  const current = preview?.question === question ? preview.answer : null;
  const problem = failed?.question === question ? failed.key : null;
  const answers = given?.question === question ? given.answers : NO_ANSWERS;
  const warnings = mergeWarnings(
    current?.warnings ?? [],
    target && refused?.principal === target.principal ? refused.warnings : []
  );
  const ready = current !== null && allAnswered(warnings, answers);

  function blockedBecause(result: PeopleResult): string | null {
    if (state.owner && result.principal === `user:${state.owner.userId}`) return t('access.owner');
    return result.noProductAccess ? t('access.error.target') : null;
  }

  return (
    <Part title={t('access.transferHeading')}>
      {target ? (
        <>
          <p className="break-words text-xs text-content-secondary">
            {t('access.transfer', { name: target.label })}
          </p>
          <AccessWarnings
            warnings={warnings}
            pending={current?.pending}
            names={[target.label]}
            newOwner={target.label}
            ownerName={target.label}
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
          <div className="flex flex-col gap-2 min-[760px]:flex-row">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={BUTTON}
              disabled={saving}
              onClick={() => setTarget(null)}
            >
              {t('dialog.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              className={BUTTON}
              disabled={saving || !ready}
              onClick={() =>
                onChange(
                  { transferTo: target.principal, ...answersPatch(warnings, answers) },
                  target.label
                )
              }
            >
              {t('access.transferButton', { name: target.label })}
            </Button>
          </div>
        </>
      ) : (
        <AccessSearch
          endpoint={endpoint}
          label={t('access.transferSearch')}
          accepts={(result) => result.kind === 'user'}
          blockedBecause={blockedBecause}
          onPick={setTarget}
        />
      )}
    </Part>
  );
}

/** Opening to the internet takes a second click, under the sentence that says what it means. */
function Public({ state, saving, onChange }: PartProps): JSX.Element {
  const t = useTranslations('share');
  const [asking, setAsking] = useState(false);
  const on = state.public.level !== null;

  if (!on && asking) {
    return (
      <Part title={t('access.publicHeading')}>
        <p className="text-xs text-content-warning">{t('access.note.public')}</p>
        <div className="flex flex-col gap-2 min-[760px]:flex-row">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className={BUTTON}
            onClick={() => setAsking(false)}
          >
            {t('dialog.cancel')}
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            className={BUTTON}
            disabled={saving}
            onClick={() => {
              setAsking(false);
              onChange({ public: 'see' });
            }}
          >
            {t('access.publicConfirm')}
          </Button>
        </div>
      </Part>
    );
  }
  return (
    <Part title={t('access.publicHeading')}>
      <p className="text-xs text-content-tertiary">
        {on ? t('access.note.public') : t('access.publicOff')}
      </p>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className={BUTTON}
        disabled={saving}
        onClick={() => (on ? onChange({ public: null }) : setAsking(true))}
      >
        {on ? t('access.publicStop') : t('access.publicStart')}
      </Button>
    </Part>
  );
}

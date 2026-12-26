'use client';

/**
 * The one search field. It lists nothing before the first letter, waits until
 * the typing pauses, and drops an answer that belongs to an older question.
 *
 * Keyboard: arrow down goes from the field into the list, the arrows move there,
 * Enter or Space chooses, arrow up from the first line goes back. The host's
 * `Input` takes no key handler, so the keys are read on the element around it.
 */
import type { JSX, KeyboardEvent } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/share-primitives/Input';
import { cx } from '../cx';
import type { AccessEndpoint, TypeSearchEndpoint } from './endpoint';
import { PrincipalIcon } from './PrincipalIcon';
import { errorKey } from './model';
import type { PeopleResult } from './types';
import { usePrincipalName } from './use-principal-name';

const PAUSE_MS = 250;

export interface AccessSearchProps {
  endpoint: AccessEndpoint & Partial<TypeSearchEndpoint>;
  /** the type of the thing: only who can stand on its list is found. A new owner needs no place there. */
  type?: string;
  label: string;
  /** only these results are shown, for example persons as a new owner */
  accepts?(result: PeopleResult): boolean;
  /** Why this one cannot be chosen, or null. */
  blockedBecause(result: PeopleResult): string | null;
  isChosen?(principal: string): boolean;
  onPick(result: PeopleResult): void;
}

export function AccessSearch({
  endpoint,
  type,
  label,
  accepts,
  blockedBecause,
  isChosen,
  onPick,
}: AccessSearchProps): JSX.Element {
  const t = useTranslations('share');
  const nameOf = usePrincipalName();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PeopleResult[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [active, setActive] = useState(0);
  const fieldRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const endpointRef = useRef(endpoint);
  useEffect(() => {
    endpointRef.current = endpoint;
  });

  const needle = query.trim();
  useEffect(() => {
    setResults(null);
    setFailed(null);
    setActive(0);
    if (needle === '') return undefined;
    let outdated = false;
    const timer = setTimeout(() => {
      const door = endpointRef.current;
      const asked =
        type !== undefined && door.peopleFor ? door.peopleFor(type, needle) : door.people(needle);
      asked.then(
        (found) => {
          if (!outdated) setResults(found);
        },
        (error: unknown) => {
          if (!outdated) setFailed(errorKey(error));
        }
      );
    }, PAUSE_MS);
    return () => {
      outdated = true;
      clearTimeout(timer);
    };
  }, [needle, type, attempt]);

  const shown = results?.filter((result) => accepts?.(result) ?? true) ?? null;

  function focusField(): void {
    fieldRef.current?.querySelector('input')?.focus();
  }

  function pick(result: PeopleResult | undefined): void {
    if (!result || blockedBecause(result) !== null) return;
    onPick(result);
    setQuery('');
    focusField();
  }

  function onFieldKey(event: KeyboardEvent): void {
    // Enter in a text field would send the form the dialog may stand in.
    if (event.key === 'Enter') event.preventDefault();
    if (event.key === 'ArrowDown' && shown && shown.length > 0) {
      event.preventDefault();
      setActive(0);
      listRef.current?.focus();
    }
  }

  function onListKey(event: KeyboardEvent): void {
    const last = (shown?.length ?? 0) - 1;
    if (event.key === 'ArrowDown') setActive(Math.min(active + 1, last));
    else if (event.key === 'ArrowUp' && active === 0) focusField();
    else if (event.key === 'ArrowUp') setActive(active - 1);
    else if (event.key === 'Home') setActive(0);
    else if (event.key === 'End') setActive(last);
    else if (event.key === 'Enter' || event.key === ' ') pick(shown?.[active]);
    else return;
    event.preventDefault();
  }

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  return (
    <div className="space-y-2">
      <div ref={fieldRef} onKeyDown={onFieldKey}>
        <Input
          label={label}
          value={query}
          autoComplete="off"
          icon={<Search className="h-4 w-4" aria-hidden="true" />}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <div role="status" className="text-xs text-content-tertiary">
        {needle !== '' && !shown && !failed && t('access.searching')}
        {shown?.length === 0 && t('access.nobodyFound')}
        {shown && shown.length > 0 && (
          <span className="sr-only">{t('access.found', { n: shown.length })}</span>
        )}
      </div>

      {failed && (
        <p role="alert" className="text-xs text-content-error">
          {t(failed)}{' '}
          <button
            type="button"
            onClick={() => setAttempt(attempt + 1)}
            className="font-medium underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {t('access.tryAgain')}
          </button>
        </p>
      )}

      {shown && shown.length > 0 && (
        <ul
          ref={listRef}
          role="listbox"
          aria-label={label}
          aria-activedescendant={`${listId}-${active}`}
          tabIndex={0}
          onKeyDown={onListKey}
          className="group max-h-56 divide-y divide-black/5 overflow-y-auto rounded-lg border border-black/10 bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {shown.map((result, index) => {
            const reason = blockedBecause(result);
            return (
              <li
                key={result.principal}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={isChosen?.(result.principal) ?? false}
                aria-disabled={reason !== null || undefined}
                onClick={() => pick(result)}
                className={cx(
                  'flex items-center gap-2 px-3 py-2',
                  reason === null
                    ? 'cursor-pointer hover:bg-surface-secondary'
                    : 'cursor-not-allowed',
                  index === active && 'group-focus:bg-surface-secondary'
                )}
              >
                <PrincipalIcon kind={result.kind} />
                <span className="min-w-0 flex-1">
                  <span
                    className={cx(
                      'block break-words text-sm',
                      reason === null ? 'text-content-primary' : 'text-content-tertiary'
                    )}
                  >
                    {nameOf(result.principal, result.label)}
                  </span>
                  {reason !== null && (
                    <span className="block break-words text-xs text-content-tertiary">{reason}</span>
                  )}
                </span>
                {isChosen?.(result.principal) && (
                  <Check className="h-4 w-4 flex-shrink-0 text-content-tertiary" aria-hidden="true" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

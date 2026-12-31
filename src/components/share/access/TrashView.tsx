'use client';

/**
 * What the reader may see in the trash of a product, with "Restore" and "Delete
 * for good". Who may do what comes from the server with each item; a refusal is
 * told in the row it belongs to.
 */
import type { JSX } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { Loading, Unavailable } from './AccessParts';
import { AccessError, type AccessEndpoint } from './endpoint';
import { codeOf, errorKey, isGone, refusalText } from './model';
import type { StoppedItem, TrashItem } from './types';
import { useKindName } from './wording';

type TrashEndpoint = Pick<AccessEndpoint, 'trash' | 'confirmTrash' | 'restore' | 'purge'>;

export interface TrashViewProps {
  endpoint: TrashEndpoint;
  /** the types of this product, in the order they are listed */
  types: string[];
  /** something was restored or deleted for good, so other lists are out of date */
  onChanged?(): void;
  /**
   * Sentences for the codes of the product's own `beforeChange`, by code, in the language of the page:
   * `{ UNDER_REVIEW: 'Ask the review team first.' }`. A code without one gets the general sentence.
   */
  refusals?: Readonly<Record<string, string>>;
}

/** Where the list goes on: the next page of a type, or the first of the next type. */
interface Position {
  type: number;
  cursor: string | null;
}

/** With several types the first answers may be short or empty. Then the next one is read, too. */
const ENOUGH = 50;

const keyOf = (item: TrashItem): string => `${item.ref.type}/${item.ref.id}`;

async function readFrom(
  endpoint: TrashEndpoint,
  types: readonly string[],
  start: Position
): Promise<{ items: TrashItem[]; next: Position | null }> {
  // Something can come twice when the list moves between two pages. It is one row.
  const items = new Map<string, TrashItem>();
  let at: Position | null = start.type < types.length ? start : null;
  while (at && items.size < ENOUGH) {
    const page = await endpoint.trash({ type: types[at.type], cursor: at.cursor });
    for (const item of page.items) if (!items.has(keyOf(item))) items.set(keyOf(item), item);
    // The same cursor again would never end.
    if (page.nextCursor !== null && page.nextCursor === at.cursor) {
      throw new AccessError(200, 'BAD_ANSWER');
    }
    if (page.nextCursor !== null) at = { type: at.type, cursor: page.nextCursor };
    else at = at.type + 1 < types.length ? { type: at.type + 1, cursor: null } : null;
  }
  return { items: Array.from(items.values()), next: at };
}

/** The open question of one row. `company`: the second one, for things of the whole company. */
type Question = { key: string; step: 'first' | 'company' };

const BUTTON = 'min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto';

export function TrashView({ endpoint, types, onChanged, refusals }: TrashViewProps): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();
  const nameOfKind = useKindName();

  const [phase, setPhase] = useState<'loading' | 'error' | 'ready'>('loading');
  const [items, setItems] = useState<TrashItem[]>([]);
  const [next, setNext] = useState<Position | null>(null);
  const [more, setMore] = useState<'idle' | 'loading' | 'error'>('idle');
  const [busy, setBusy] = useState<string[]>([]);
  const [question, setQuestion] = useState<Question | null>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [goneNotice, setGoneNotice] = useState(false);

  const boxRef = useRef<HTMLElement>(null);
  const questionRef = useRef<HTMLDivElement>(null);
  const working = useRef(new Set<string>());
  /** Counts the loads, so that a late answer to an old question is dropped. */
  const round = useRef(0);
  const latest = useRef({ endpoint, types });
  useEffect(() => {
    latest.current = { endpoint, types };
  });

  const loadAll = useCallback(async (): Promise<void> => {
    round.current += 1;
    const mine = round.current;
    setPhase('loading');
    setMore('idle');
    try {
      const read = await readFrom(latest.current.endpoint, latest.current.types, {
        type: 0,
        cursor: null,
      });
      if (mine !== round.current) return;
      setItems(read.items);
      setNext(read.next);
      setPhase('ready');
    } catch {
      if (mine === round.current) setPhase('error');
    }
  }, []);

  const kinds = types.join('\n');
  useEffect(() => {
    void loadAll();
    return () => {
      round.current += 1;
    };
  }, [loadAll, kinds]);

  useEffect(() => {
    if (question) questionRef.current?.focus();
  }, [question]);

  async function loadMore(from: Position): Promise<void> {
    if (more === 'loading') return;
    const mine = round.current;
    setMore('loading');
    try {
      const read = await readFrom(latest.current.endpoint, latest.current.types, from);
      if (mine !== round.current) return;
      setItems((known) => {
        const seen = new Set(known.map(keyOf));
        return [...known, ...read.items.filter((item) => !seen.has(keyOf(item)))];
      });
      setNext(read.next);
      setMore('idle');
    } catch {
      if (mine === round.current) setMore('error');
    }
  }

  const titleOf = (item: TrashItem): string => item.title || t('access.trash.unnamed');
  const quoted = (item: TrashItem): string =>
    item.title ? t('access.what.titled', { title: item.title }) : t('access.trash.unnamed');
  const day = (iso: string): string => format.dateTime(new Date(iso), { dateStyle: 'medium' });

  function refusal(error: unknown, restoring: boolean): string {
    const count = error instanceof AccessError ? error.details.count : null;
    switch (codeOf(error)) {
      case 'PARENT_IN_TRASH':
        return t('access.trash.parentInTrash');
      case 'ERASING':
        return t('access.trash.erasing');
      case 'MUST_KEEP':
        return t('access.trash.mustKeep');
      case 'CONTAINS_OTHER_OWNERS':
        return typeof count === 'number' && count > 0
          ? t('access.trash.otherOwners', { n: count })
          : t('access.trash.otherOwnersPlain');
      default: {
        const own = refusalText(error, refusals);
        if (own !== null) return own;
        // A product may refuse to restore with a code of its own, such as an address that is taken.
        return restoring && error instanceof AccessError && error.status === 409
          ? t('access.trash.notNow')
          : t(errorKey(error));
      }
    }
  }

  function stoppedText(stopped: StoppedItem[]): string {
    const labels = stopped.flatMap(({ label }) => (label ? [label] : []));
    if (stopped.length === 0) return '';
    return labels.length > 0
      ? ` ${t('access.trash.stopped', { list: format.list(labels, { type: 'conjunction' }) })}`
      : ` ${t('access.trash.stoppedPlain')}`;
  }

  /**
   * One call per row at a time. `work` returns the sentence to show afterwards.
   * The row is gone then, unless `keep` comes with it and says what it looks like now.
   */
  async function act(
    item: TrashItem,
    restoring: boolean,
    work: () => Promise<{ text: string; keep?: Partial<TrashItem> }>
  ): Promise<void> {
    const key = keyOf(item);
    if (working.current.has(key)) return;
    working.current.add(key);
    const mine = round.current;
    let readAgain = false;
    setBusy((current) => [...current, key]);
    setNotice(null);
    setGoneNotice(false);
    setProblems(({ [key]: _old, ...rest }) => rest);
    const drop = (): void => {
      setItems((current) => current.filter((one) => keyOf(one) !== key));
      setQuestion((current) => (current?.key === key ? null : current));
      // The button that was used is gone with its row.
      boxRef.current?.focus();
    };
    try {
      const { text, keep } = await work();
      if (mine === round.current) {
        if (keep) {
          setItems((current) =>
            current.map((one) => (keyOf(one) === key ? { ...one, ...keep } : one))
          );
          boxRef.current?.focus();
        } else drop();
        setNotice(text);
      }
      onChanged?.();
    } catch (error) {
      if (mine !== round.current) return;
      const code = codeOf(error);
      if (isGone(error) || code === 'NOT_IN_TRASH') {
        drop();
        setGoneNotice(true);
      } else if (code === 'CONFIRM_REQUIRED') {
        setQuestion({ key, step: 'company' });
      } else if (code === 'ERASE_LATER') {
        // Nothing went wrong: it is due now, and the nightly job goes on until it is gone.
        setQuestion((current) => (current?.key === key ? null : current));
        setNotice(t('access.trash.eraseLater', { what: quoted(item) }));
        boxRef.current?.focus();
        readAgain = true;
      } else {
        setQuestion((current) => (current?.key === key ? null : current));
        setProblems((current) => ({ ...current, [key]: refusal(error, restoring) }));
      }
    } finally {
      working.current.delete(key);
      if (mine === round.current) setBusy((current) => current.filter((one) => one !== key));
    }
    if (readAgain) await loadAll();
  }

  const refOf = ({ ref }: TrashItem): { type: string; id: string } => ({ type: ref.type, id: ref.id });

  function restore(item: TrashItem): void {
    void act(item, true, async () => {
      const { stopped } = await latest.current.endpoint.restore(refOf(item));
      return { text: `${t('access.trash.restored', { what: quoted(item) })}${stoppedText(stopped)}` };
    });
  }

  /** Yes to what a colleague put here. The answer brings the day, so the list is not read again. */
  function confirmTrash(item: TrashItem): void {
    void act(item, false, async () => {
      const { purgeAfter } = await latest.current.endpoint.confirmTrash(refOf(item));
      return {
        text: t('access.trash.scheduled', { what: quoted(item) }),
        keep: { waitsForOwner: false, purgeAfter },
      };
    });
  }

  function purge(item: TrashItem, confirmed: boolean): void {
    void act(item, false, async () => {
      await latest.current.endpoint.purge(refOf(item), confirmed);
      return { text: t('access.trash.purged', { what: quoted(item) }) };
    });
  }

  function lines(item: TrashItem): string[] {
    return [
      item.kind && types.length > 1 ? nameOfKind(item.kind) : null,
      item.ownerName ? t('access.trash.owner', { owner: item.ownerName }) : null,
      item.deletedByName
        ? t('access.trash.deletedBy', { name: item.deletedByName, date: day(item.deletedAt) })
        : t('access.trash.deleted', { date: day(item.deletedAt) }),
      item.kept ? t('access.trash.kept') : null,
      item.purgeAfter && !item.kept ? t('access.trash.purgeOn', { date: day(item.purgeAfter) }) : null,
      !item.waitsForOwner || item.kept
        ? null
        : item.canPurge
          ? t('access.trash.waitsForYou')
          : t('access.trash.waits', { owner: item.ownerName ?? t('access.unnamed.other') }),
    ].filter((line): line is string => line !== null);
  }

  return (
    <section
      ref={boxRef}
      tabIndex={-1}
      aria-label={t('access.trash.title')}
      aria-busy={phase === 'loading'}
      className="space-y-4 outline-none"
    >
      <h2 className="text-base font-semibold text-content-primary">{t('access.trash.title')}</h2>

      {phase === 'loading' && <Loading />}
      {phase === 'error' && (
        <Unavailable text={t('access.trash.unavailable')} onRetry={() => void loadAll()} />
      )}

      {phase === 'ready' && (
        <>
          <p
            role="status"
            className="break-words rounded-lg bg-surface-secondary px-3 py-2 text-sm text-content-primary empty:hidden"
          >
            {notice}
          </p>
          {goneNotice && (
            <p role="alert" className="text-sm text-content-primary">
              {t('access.trash.gone')}
            </p>
          )}

          {items.length === 0 && next === null && !goneNotice && (
            <p className="text-sm text-content-secondary">{t('access.trash.empty')}</p>
          )}

          {items.length > 0 && (
            <ul className="space-y-2">
              {items.map((item) => {
                const key = keyOf(item);
                const isBusy = busy.includes(key);
                const canPurge = item.canPurge && !item.kept;
                const asked = question?.key === key ? question.step : null;
                const sentence =
                  asked === 'company'
                    ? t('access.trash.confirmCompany')
                    : t('access.trash.confirm', { what: quoted(item) });
                return (
                  <li key={key} className="rounded-lg border border-black/10 bg-white px-3 py-3">
                    <div className="flex flex-col gap-3 min-[760px]:flex-row min-[760px]:items-center">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="break-words text-sm font-medium text-content-primary">
                          {titleOf(item)}
                        </p>
                        {lines(item).map((line) => (
                          <p key={line} className="break-words text-xs text-content-tertiary">
                            {line}
                          </p>
                        ))}
                      </div>
                      {!asked && (item.canRestore || canPurge) && (
                        <div className="flex flex-shrink-0 flex-col gap-2 min-[760px]:flex-row">
                          {item.canRestore && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              className={BUTTON}
                              isLoading={isBusy}
                              disabled={isBusy}
                              onClick={() => restore(item)}
                            >
                              <span aria-hidden="true">{t('access.trash.restore')}</span>
                              <span className="sr-only">
                                {t('access.trash.restoreNamed', { what: quoted(item) })}
                              </span>
                            </Button>
                          )}
                          {canPurge && item.waitsForOwner && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              className={BUTTON}
                              disabled={isBusy}
                              onClick={() => confirmTrash(item)}
                            >
                              <span aria-hidden="true">{t('access.trash.schedule')}</span>
                              <span className="sr-only">
                                {t('access.trash.scheduleNamed', { what: quoted(item) })}
                              </span>
                            </Button>
                          )}
                          {canPurge && (
                            <Button
                              type="button"
                              variant="danger"
                              size="sm"
                              className={BUTTON}
                              disabled={isBusy}
                              onClick={() => setQuestion({ key, step: 'first' })}
                            >
                              <span aria-hidden="true">{t('access.trash.purge')}</span>
                              <span className="sr-only">
                                {t('access.trash.purgeNamed', { what: quoted(item) })}
                              </span>
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                    {asked && (
                      <div
                        ref={questionRef}
                        role="group"
                        aria-label={sentence}
                        tabIndex={-1}
                        className="mt-3 space-y-3 rounded-lg border border-surface-warning bg-surface-warning px-3 py-3 outline-none"
                      >
                        <p className="break-words text-sm text-content-warning">{sentence}</p>
                        <div className="flex flex-col gap-2 min-[760px]:flex-row">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            className={BUTTON}
                            disabled={isBusy}
                            onClick={() => {
                              setQuestion(null);
                              boxRef.current?.focus();
                            }}
                          >
                            {t('dialog.cancel')}
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            className={BUTTON}
                            isLoading={isBusy}
                            disabled={isBusy}
                            onClick={() => purge(item, asked === 'company')}
                          >
                            {t('access.trash.purge')}
                          </Button>
                        </div>
                      </div>
                    )}
                    {problems[key] && (
                      <p role="alert" className="mt-2 break-words text-sm text-content-error">
                        {problems[key]}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {more === 'error' && (
            <p role="alert" className="text-sm text-content-error">
              {t('access.trash.unavailable')}
            </p>
          )}
          {next && (
            <Button
              type="button"
              variant="secondary"
              className="min-h-[44px] w-full min-[760px]:w-auto"
              isLoading={more === 'loading'}
              disabled={more === 'loading'}
              onClick={() => void loadMore(next)}
            >
              {t('access.trash.more')}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

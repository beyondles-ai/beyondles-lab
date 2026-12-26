'use client';

/**
 * Asking for access to a thing one may not see (or not enough of): the form, the
 * open request with "Remind" and "Withdraw", and what became of an old one.
 *
 * It knows the thing by its address only and never says what it is called.
 */
import type { JSX } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { AccessError, type AccessEndpoint } from './endpoint';
import { LevelSelect } from './LevelSelect';
import { codeOf, errorKey, isGone, isWorkedWith, preselectedLevel } from './model';
import type { AccessThingRef, MyRequest, StoredLevel } from './types';

export interface RequestAccessProps {
  /** handed to the endpoint as it is, so one that serves several products can read `product` */
  thing: AccessThingRef;
  endpoint: Pick<AccessEndpoint, 'requestAccess' | 'withdrawRequest' | 'remindRequest'>;
  /** who is asked; empty when nobody can be named */
  names: readonly string[];
  /** the person's own request, as the server sent it */
  request: MyRequest | null;
  levelsOffered?: readonly StoredLevel[];
  /** the level the form starts with; default: use for things one works with, else see */
  startLevel?: StoredLevel;
  /** `<type>/<id>[@<product>]`: the thing the person came from */
  via?: string;
  /** the proof from a copied link */
  al?: string;
  /** false: this session may look only, so the request is shown without its buttons */
  mayAct?: boolean;
  /** the words of the first button; default: "Request access" */
  askLabel?: string;
  onChanged?(request: MyRequest | null): void;
  /** The thing is gone, or somebody answered already: what the host shows is out of date. */
  onOutdated?(error: unknown): void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REASON = 500;
const BUTTON = 'min-h-[44px] w-full min-[760px]:w-auto';

/** Why the form is closed although no request of ours is known. */
type Blocked = { kind: 'gone' } | { kind: 'text'; text: string };

function isPast(iso: string): boolean {
  return new Date(iso).getTime() <= Date.now();
}

export function RequestAccess({
  thing,
  endpoint,
  names,
  request: initial,
  levelsOffered,
  startLevel,
  via,
  al,
  mayAct = true,
  askLabel,
  onChanged,
  onOutdated,
}: RequestAccessProps): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();
  const reasonId = useId();
  const levels: readonly StoredLevel[] =
    levelsOffered && levelsOffered.length > 0
      ? levelsOffered
      : isWorkedWith(thing.type)
        ? ['see', 'use', 'change']
        : ['see', 'change'];

  const [request, setRequest] = useState(initial);
  const [asking, setAsking] = useState(false);
  const [level, setLevel] = useState<StoredLevel>(() =>
    startLevel && levels.includes(startLevel) ? startLevel : preselectedLevel(thing.type, levels)
  );
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<Blocked | null>(null);

  const boxRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (asking) formRef.current?.focus();
  }, [asking]);

  const day = (iso: string): string => format.dateTime(new Date(iso), { dateStyle: 'medium' });
  const all = (type: 'conjunction' | 'disjunction'): string => format.list([...names], { type });

  function declined(from: string): string {
    // With several deciders nobody knows here who said no.
    return names.length === 1
      ? t('access.request.declined', { name: names[0], date: day(from) })
      : t('access.request.declinedPlain', { date: day(from) });
  }

  function store(next: MyRequest | null): void {
    setRequest(next);
    onChanged?.(next);
  }

  /** One call at a time. The button that was used may be gone afterwards, so the box takes the focus. */
  async function run(work: () => Promise<void>, refused: (error: unknown) => void): Promise<void> {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNotice(null);
    setProblem(null);
    try {
      await work();
      if (alive.current) boxRef.current?.focus();
    } catch (error) {
      if (!alive.current) return;
      if (isGone(error)) {
        setBlocked({ kind: 'gone' });
        onOutdated?.(error);
      } else refused(error);
    } finally {
      working.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function send(): void {
    const why = reason.trim();
    void run(
      async () => {
        const sent = await endpoint.requestAccess(
          thing,
          {
            level,
            ...(why ? { reason: why } : {}),
            ...(via ? { via } : {}),
            ...(al ? { al } : {}),
          }
        );
        if (!alive.current) return;
        setAsking(false);
        setReason('');
        setNotice(
          names.length > 0
            ? t('access.request.sent', { name: all('conjunction') })
            : t('access.request.sentPlain')
        );
        store({
          id: sent.requestId,
          level,
          status: 'open',
          createdAt: new Date().toISOString(),
          expiresAt: sent.expiresAt,
          againFrom: null,
        });
      },
      (error) => {
        const code = codeOf(error);
        const until = error instanceof AccessError ? error.details.until : null;
        if (code === 'REQUEST_OPEN') {
          setBlocked({ kind: 'text', text: t('access.request.openAlready') });
        } else if (code === 'REQUEST_PAUSED' && typeof until === 'string') {
          setBlocked({ kind: 'text', text: declined(until) });
        } else if (code === 'REQUEST_LIMIT') {
          setProblem(t('access.request.limit'));
        } else if (code === 'REASON_TOO_LONG') {
          setProblem(t('access.request.tooLong'));
        } else {
          setProblem(t(errorKey(error)));
        }
      }
    );
  }

  function answeredMeanwhile(error: unknown): boolean {
    if (codeOf(error) !== 'ALREADY_DECIDED') return false;
    const by = error instanceof AccessError ? error.details.decidedBy : null;
    setBlocked({
      kind: 'text',
      text:
        typeof by === 'string'
          ? t('access.request.already', { name: by })
          : t('access.request.alreadyPlain'),
    });
    onOutdated?.(error);
    return true;
  }

  function remind(current: MyRequest): void {
    void run(
      async () => {
        await endpoint.remindRequest(thing, current.id);
        if (!alive.current) return;
        setNotice(t('access.request.reminded'));
        store({ ...current, remindedAt: new Date().toISOString() });
      },
      (error) => {
        if (answeredMeanwhile(error)) return;
        // Too many here means: reminded today already, for example in another window.
        if (error instanceof AccessError && error.status === 429) {
          setRequest({ ...current, remindedAt: new Date().toISOString() });
        } else {
          setProblem(t(errorKey(error)));
        }
      }
    );
  }

  function withdraw(current: MyRequest): void {
    void run(
      async () => {
        await endpoint.withdrawRequest(thing, current.id);
        if (!alive.current) return;
        setNotice(t('access.request.withdrawn'));
        store(null);
      },
      (error) => {
        if (!answeredMeanwhile(error)) setProblem(t(errorKey(error)));
      }
    );
  }

  if (blocked?.kind === 'gone') {
    return (
      <p role="alert" className="text-sm text-content-primary">
        {t('access.noAccess')}
      </p>
    );
  }

  const expired =
    request?.status === 'expired' ||
    (request?.status === 'open' && request.expiresAt !== '' && isPast(request.expiresAt));
  const waiting = request?.status === 'open' && !expired ? request : null;
  const paused =
    request?.status === 'declined' && request.againFrom !== null && !isPast(request.againFrom)
      ? request.againFrom
      : null;
  const reminded =
    waiting?.remindedAt != null &&
    Date.now() - new Date(waiting.remindedAt).getTime() < DAY_MS;

  return (
    <div ref={boxRef} tabIndex={-1} className="space-y-3 outline-none">
      {/* Always there, so that a screen reader hears what appears in it. */}
      <p role="status" className="break-words text-sm text-content-primary empty:hidden">
        {notice}
      </p>

      {blocked && (
        <p role="alert" className="break-words text-sm text-content-primary">
          {blocked.text}
        </p>
      )}

      {!blocked && waiting && (
        <div className="space-y-2">
          <p className="break-words text-sm text-content-secondary">
            {names.length > 0
              ? t('access.request.waiting', {
                  name: all('disjunction'),
                  date: day(waiting.createdAt),
                })
              : t('access.request.waitingPlain', { date: day(waiting.createdAt) })}
          </p>
          {mayAct && (
            <div className="flex flex-col gap-2 min-[760px]:flex-row">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className={BUTTON}
                disabled={busy || reminded}
                onClick={() => remind(waiting)}
              >
                {t('access.request.remind')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className={BUTTON}
                disabled={busy}
                onClick={() => withdraw(waiting)}
              >
                {t('access.request.withdraw')}
              </Button>
            </div>
          )}
          {mayAct && reminded && (
            <p className="text-xs text-content-tertiary">{t('access.request.remindOnce')}</p>
          )}
        </div>
      )}

      {!blocked && expired && (
        <p className="break-words text-sm text-content-secondary">{t('access.request.expired')}</p>
      )}
      {!blocked && paused && (
        <p className="break-words text-sm text-content-secondary">{declined(paused)}</p>
      )}

      {mayAct && !blocked && !waiting && !paused && !asking && (
        <Button
          type="button"
          variant="secondary"
          className={BUTTON}
          disabled={busy}
          onClick={() => {
            setNotice(null);
            setAsking(true);
          }}
        >
          {askLabel ?? t('access.request.access')}
        </Button>
      )}

      {mayAct && !blocked && !waiting && !paused && asking && (
        <div
          ref={formRef}
          role="group"
          aria-label={t('access.request.access')}
          tabIndex={-1}
          className="space-y-3 rounded-lg border border-black/10 bg-white p-3 text-left outline-none"
        >
          <div className="space-y-1">
            <p className="text-sm font-medium text-content-secondary">{t('access.request.what')}</p>
            <LevelSelect
              label={t('access.request.what')}
              value={level}
              levels={levels}
              disabled={busy}
              onChange={setLevel}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={reasonId} className="block text-sm font-medium text-content-secondary">
              {t('access.request.why')}
            </label>
            <textarea
              id={reasonId}
              rows={3}
              maxLength={MAX_REASON}
              value={reason}
              disabled={busy}
              onChange={(event) => setReason(event.target.value)}
              className="block w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm font-normal text-content-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>
          <div className="flex flex-col gap-2 min-[760px]:flex-row">
            <Button
              type="button"
              variant="primary"
              className={BUTTON}
              isLoading={busy}
              disabled={busy}
              onClick={send}
            >
              {t('access.request.access')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              className={BUTTON}
              disabled={busy}
              onClick={() => {
                setProblem(null);
                setAsking(false);
                boxRef.current?.focus();
              }}
            >
              {t('dialog.cancel')}
            </Button>
          </div>
        </div>
      )}

      {problem && (
        <p role="alert" className="break-words text-sm text-content-error">
          {problem}
        </p>
      )}
    </div>
  );
}

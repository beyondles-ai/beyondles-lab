'use client';

/**
 * Who has access to this thing, and changing it. One dialog for every product.
 *
 * Changing a level and removing somebody take effect at once and can be taken
 * back for ten seconds; adding needs the button. Every write names the version
 * of the list it was decided on. Writes run one after the other, so two quick
 * clicks never collide with each other; after a conflict the ones still waiting
 * are dropped, because they were decided on a list that no longer exists.
 *
 * The dialog never guesses. A list that could not be read is an error, never
 * "only you", and a thing the person may not see is not told apart from one that
 * does not exist.
 */
import type { JSX, ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { AccessAdd } from './AccessAdd';
import { AccessConsents } from './AccessConsents';
import { AccessEntryRow, AccessPendingRow, RowFrame } from './AccessEntryRow';
import { AccessMore } from './AccessMore';
import { AccessRequests } from './AccessRequests';
import { AccessShell } from './AccessShell';
import { AccessViewer } from './AccessViewer';
import { AccessWarnings } from './AccessWarnings';
import { AccessError, type AccessEndpoint } from './endpoint';
import {
  NO_ANSWERS,
  allAnswered,
  answersPatch,
  codeOf,
  consentAnswer,
  containerLevels,
  errorKey,
  inversePatch,
  isContainer,
  isFull,
  isGone,
  isOnlyOwner,
  levelKey,
  preselectedLevel,
  refusalText,
  warningsOf,
  type RequestAnswer,
  type WarningAnswers,
} from './model';
import type {
  AccessConsentView,
  AccessPart,
  AccessPatch,
  AccessPendingView,
  AccessRequestView,
  AccessState,
  AccessWarning,
  FullAccessState,
  PeopleResult,
  StoredLevel,
} from './types';
import { usePrincipalName } from './use-principal-name';

const UNDO_MS = 10_000;

export interface AccessDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  thing: { type: string; id: string };
  endpoint: AccessEndpoint;
  /** after every stored change, with the new list */
  onChanged?(state: AccessState): void;
  /** the address to copy, already with its proof */
  linkUrl: string;
  /** a block of the product above "More", never access logic */
  slots?: { beforeMore?: ReactNode };
  /** "LeadLab": for "does not have LeadLab yet". Without it a general sentence is shown. */
  productName?: string;
  supportHref?: string;
  /**
   * Sentences for the codes of the product's own `beforeChange`, by code, in the language of the page:
   * `{ UNDER_REVIEW: 'Ask the review team first.' }`. A code without one gets the general sentence.
   */
  refusals?: Readonly<Record<string, string>>;
  /** the part to start at, from `useAccessLink`; without it the dialog starts at the top */
  part?: AccessPart | null;
}

/** The dialog keeps nothing between two openings: closed means not mounted. */
export function AccessDialog({ open, ...rest }: AccessDialogProps): JSX.Element | null {
  return open ? <OpenDialog key={`${rest.thing.type}/${rest.thing.id}`} {...rest} /> : null;
}

type Changes = Omit<AccessPatch, 'expectedVersion'>;

interface Notice {
  tone: 'status' | 'error';
  text: string;
  undo?(): void;
  retry?(): void;
}

/** What a write would open, and how it goes on once the person has answered. */
interface Question {
  warnings: AccessWarning[];
  /** who is about to get access */
  names: string[];
  go(answers: Pick<AccessPatch, 'confirm' | 'slotChoices'>): void;
}

interface Job {
  /** the row that is disabled meanwhile */
  key: string;
  changes: Changes;
  done(before: FullAccessState, after: AccessState): string;
  onSaved?(): void;
  /** takes warnings the server sent with a refusal; without it the dialog asks itself */
  onRefused?(warnings: AccessWarning[]): void;
  /** the person may be taking away the own access: ask the server first */
  mayLoseAccess?: boolean;
  noUndo?: boolean;
}

function OpenDialog({
  onOpenChange,
  thing,
  endpoint,
  onChanged,
  linkUrl,
  slots,
  productName,
  supportHref = 'mailto:support@beyondles.ai',
  refusals,
  part = null,
}: Omit<AccessDialogProps, 'open'>): JSX.Element {
  const t = useTranslations('share');
  const format = useFormatter();

  const [phase, setPhase] = useState<'loading' | 'ready' | 'error' | 'gone'>('loading');
  const [state, setState] = useState<AccessState | null>(null);
  const nameOf = usePrincipalName(isFull(state) ? state : null);
  const [busy, setBusy] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [answers, setAnswers] = useState<WarningAnswers>(NO_ANSWERS);
  const [chosen, setChosen] = useState<PeopleResult[]>([]);
  const [chosenLevel, setChosenLevel] = useState<StoredLevel | null>(null);
  const [refused, setRefused] = useState<AccessWarning[]>([]);
  const [refusedHandOver, setRefusedHandOver] = useState<{ principal: string; warnings: AccessWarning[] } | null>(null);
  const [discardPrompt, setDiscardPrompt] = useState(false);

  /** The list the next write is decided on. A ref, because writes wait in a row. */
  const stateRef = useRef<AccessState | null>(null);
  /** false after closing: an answer that arrives then changes nothing on screen. */
  const alive = useRef(false);
  /** counts the lists that replaced the one on screen without a click of this person */
  const epoch = useRef(0);
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const props = useRef({ thing, endpoint, onChanged });
  useEffect(() => {
    props.current = { thing, endpoint, onChanged };
  });

  const show = useCallback((next: AccessState) => {
    stateRef.current = next;
    setState(next);
    setPhase('ready');
  }, []);

  /** Nothing of the thing stays on screen, not even its title. */
  const showGone = useCallback(() => {
    epoch.current += 1;
    stateRef.current = null;
    setState(null);
    setNotice(null);
    setQuestion(null);
    setPhase('gone');
  }, []);

  const loadAll = useCallback(async () => {
    setPhase('loading');
    setNotice(null);
    try {
      const loaded = await props.current.endpoint.load(props.current.thing);
      if (alive.current) show(loaded);
    } catch (error) {
      if (!alive.current) return;
      if (isGone(error)) showGone();
      else setPhase('error');
    }
  }, [show, showGone]);

  useEffect(() => {
    alive.current = true;
    void loadAll();
    return () => {
      alive.current = false;
    };
  }, [loadAll]);

  useEffect(() => {
    if (!notice?.undo) return undefined;
    const timer = setTimeout(
      () => setNotice((current) => (current === notice ? null : current)),
      UNDO_MS
    );
    return () => clearTimeout(timer);
  }, [notice]);

  /** Reads the list again without emptying the dialog. True when it worked. */
  async function refresh(): Promise<boolean> {
    try {
      const loaded = await props.current.endpoint.load(props.current.thing);
      if (alive.current) show(loaded);
      return true;
    } catch (error) {
      if (alive.current && isGone(error)) showGone();
      return false;
    }
  }

  /** After something that is not a write of this dialog: the page hears of it, too. */
  async function readAgain(): Promise<boolean> {
    const read = await refresh();
    if (read && stateRef.current) props.current.onChanged?.(stateRef.current);
    return read;
  }

  /** One write after the other. The row is disabled, not the dialog. */
  function inLine(key: string, work: () => Promise<void>): void {
    const decidedOn = epoch.current;
    setBusy((current) => [...current, key]);
    line.current = line.current.then(async () => {
      try {
        if (decidedOn === epoch.current) await work();
      } finally {
        if (alive.current) {
          setBusy((current) => {
            const at = current.indexOf(key);
            return current.filter((_, index) => index !== at);
          });
        }
      }
    });
  }

  const isBusy = (key: string): boolean => busy.includes(key);

  async function outdated(error: unknown): Promise<void> {
    epoch.current += 1;
    const current = error instanceof AccessError ? error.details.current : null;
    if (current) show(current as AccessState);
    else if (!(await refresh())) {
      if (alive.current && stateRef.current) setPhase('error');
      return;
    }
    if (alive.current) setNotice({ tone: 'status', text: t('access.changedMeanwhile') });
  }

  /** What every failed write has in common: nothing on screen changes, the reason is said. */
  async function failed(error: unknown, retry: () => void): Promise<void> {
    if (!alive.current) return;
    if (codeOf(error) === 'VERSION_CONFLICT') return outdated(error);
    if (isGone(error)) return showGone();
    const lostRight = codeOf(error) === 'FORBIDDEN';
    setNotice({ tone: 'error', text: refusalText(error, refusals) ?? t(errorKey(error)), ...(lostRight ? {} : { retry }) });
    if (lostRight) {
      epoch.current += 1;
      await refresh();
    }
  }

  function change(job: Job): void {
    setQuestion(null);
    setNotice(null);
    inLine(job.key, async () => {
      const before = stateRef.current;
      if (!isFull(before)) return;
      const { endpoint: door, thing: target, onChanged: tell } = props.current;
      const patch: AccessPatch = { expectedVersion: before.version, ...job.changes };
      try {
        // An owner cannot lose access by a list. Everybody else is asked first, and
        // a question that cannot be answered never keeps anybody from removing.
        if (job.mayLoseAccess && before.myLevel !== 'owner' && !job.changes.confirm) {
          const seen = await door.preview(target, patch).catch(() => null);
          const open = (seen?.warnings ?? []).filter((warning) => warning.needsConfirm);
          if (open.length > 0) {
            if (alive.current) askFirst(job, open);
            return;
          }
        }
        const after = await door.save(target, patch);
        tell?.(after);
        if (!alive.current) return;
        show(after);
        job.onSaved?.();
        if (isFull(after) && after.namesUnavailable) {
          setNotice({ tone: 'status', text: t('access.savedNoNames'), retry: retryNames });
          return;
        }
        const back = job.noUndo || !isFull(after) ? null : inversePatch(before, patch);
        setNotice({
          tone: 'status',
          text: job.done(before, after),
          ...(back
            ? {
                undo: () =>
                  change({
                    key: job.key,
                    changes: back,
                    done: () => t('access.undone'),
                    noUndo: true,
                  }),
              }
            : {}),
        });
      } catch (error) {
        const warnings = alive.current ? warningsOf(error) : [];
        if (warnings.length > 0) (job.onRefused ?? ((list) => askFirst(job, list)))(warnings);
        else await failed(error, () => change(job));
      }
    });
  }

  function ask(next: Question): void {
    setAnswers(NO_ANSWERS);
    setQuestion(next);
  }

  function askFirst(job: Job, warnings: AccessWarning[]): void {
    const now = stateRef.current;
    const entries = isFull(now) ? now.entries : [];
    ask({
      warnings,
      names: (job.changes.set ?? []).map(({ principal }) =>
        nameOf(principal, entries.find((entry) => entry.principal === principal)?.label ?? null)
      ),
      go: (given) => change({ ...job, changes: { ...job.changes, ...given } }),
    });
  }

  function retryNames(): void {
    inLine('names', async () => {
      const read = await refresh();
      if (alive.current && read) setNotice(null);
    });
  }

  /**
   * A decision that is not a patch: the list is read again afterwards, and `text`
   * says what the new list shows. `onRefused` takes warnings the server sent.
   */
  function decide(
    key: string,
    work: () => Promise<void>,
    text: (after: AccessState | null) => string,
    onRefused?: (warnings: AccessWarning[]) => void
  ): void {
    setNotice(null);
    setQuestion(null);
    inLine(key, async () => {
      try {
        await work();
        if (!alive.current) return;
        const read = await readAgain();
        if (!alive.current || !stateRef.current) return;
        setNotice({ tone: 'status', text: text(read ? stateRef.current : null) });
        if (!read) setPhase('error');
      } catch (error) {
        const warnings = alive.current && onRefused ? warningsOf(error) : [];
        if (onRefused && warnings.length > 0) {
          onRefused(warnings);
          return;
        }
        if (alive.current && codeOf(error) === 'ALREADY_DECIDED') {
          await refresh();
          if (!alive.current || !stateRef.current) return;
          const who = (error as AccessError).details.decidedBy;
          // An id instead of a name is never shown.
          const name = typeof who === 'string' && !/^[0-9a-f]{8}-[0-9a-f-]+$/i.test(who) ? who : null;
          setNotice({
            tone: 'status',
            text: name ? t('access.request.already', { name }) : t('access.request.alreadyPlain'),
          });
          return;
        }
        if (alive.current && codeOf(error) === 'QUESTION_CHANGED') {
          // The person has to read the new question first: no "Try again" that would answer it unread.
          const read = await refresh();
          if (!alive.current || !stateRef.current) return;
          if (read) setNotice({ tone: 'status', text: t(errorKey(error)) });
          else setPhase('error');
          return;
        }
        await failed(error, () => decide(key, work, text, onRefused));
      }
    });
  }

  function close(): void {
    onOpenChange(false);
  }

  /** The easy exits ask before they throw away people who were chosen and not yet added. */
  function requestClose(): void {
    if (discardPrompt) setDiscardPrompt(false);
    else if (chosen.length > 0 && isFull(stateRef.current)) setDiscardPrompt(true);
    else close();
  }

  const [linkShown, setLinkShown] = useState(false);
  async function copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(linkUrl);
      if (!alive.current) return;
      setLinkShown(false);
      setNotice({ tone: 'status', text: t('access.linkCopied') });
    } catch {
      if (alive.current) setLinkShown(true);
    }
  }

  const full = isFull(state) ? state : null;
  const mayShare = full !== null && full.humanPresent && full.actions.share;
  const level = full ? (chosenLevel ?? preselectedLevel(full.kind.type, full.levelsOffered)) : 'see';
  const ownerName = state?.owner?.name ?? state?.managedBy?.label ?? null;

  /** Who is on the list has access, unless the thing is a draft or paused. */
  const nowShared = (after: AccessState | null, name: string): string =>
    t(isFull(after) && after.held === true ? 'access.held.listed' : 'access.sharedWith', { name });

  function share(current: FullAccessState, changes: Changes): void {
    setRefused([]);
    change({
      key: 'add',
      changes,
      noUndo: true,
      done: (_before, after) => {
        const waiting = new Set(
          isFull(after) ? after.pending.map((one: AccessPendingView) => one.principal) : []
        );
        const now = chosen.filter((one) => !waiting.has(one.principal));
        const names = (now.length > 0 ? now : chosen).map((one) => nameOf(one.principal, one.label));
        const name = format.list(names, { type: 'conjunction' });
        return now.length > 0 ? nowShared(after, name) : t('access.asked', { name });
      },
      onSaved: () => {
        setChosen([]);
        setChosenLevel(null);
      },
      onRefused: setRefused,
    });
  }

  function answerRequest(
    request: AccessRequestView,
    answer: RequestAnswer,
    given: Pick<AccessPatch, 'confirm' | 'slotChoices'> = {}
  ): void {
    const name = request.name ?? t('access.unnamed.person');
    const waits = (after: AccessState | null): boolean =>
      isFull(after) && after.pending.some((one) => one.principal === `user:${request.userId}`);
    decide(
      request.id,
      () =>
        props.current.endpoint.decideRequest(props.current.thing, request.id, {
          approve: answer.approve,
          ...(answer.level ? { level: answer.level } : {}),
          ...given,
        }),
      (after) => {
        if (!answer.approve) return t('access.request.declinedByYou', { name });
        // A yes can need the yes of another owner first. Then nothing changed yet.
        return waits(after) ? t('access.asked', { name }) : nowShared(after, name);
      },
      (warnings) =>
        ask({ warnings, names: [name], go: (next) => answerRequest(request, answer, next) })
    );
  }

  function takeBackPending(current: FullAccessState, pending: AccessPendingView): void {
    // A lower entry of the same person stays: naming its present level takes back
    // only what is waiting.
    const present = current.entries.find(
      (entry) => entry.principal === pending.principal && !entry.inheritedFrom
    );
    const name = nameOf(pending.principal, pending.label);
    change({
      key: `pending|${pending.principal}`,
      changes: present
        ? { set: [{ principal: present.principal, level: present.level }] }
        : { remove: [pending.principal] },
      noUndo: true,
      done: () => t('access.pendingRemoved', { name }),
    });
  }

  // The question may belong to a row far down in a long list.
  const questionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (question) questionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [question]);

  // Once, when the list is there: later lists must not pull the person back to where he started.
  const partRef = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  useEffect(() => {
    if (phase !== 'ready' || started.current) return;
    started.current = true;
    const place = partRef.current;
    if (!place) return;
    place.focus({ preventScroll: true });
    (place.querySelector('[data-open]') ?? place).scrollIntoView?.({ block: 'nearest' });
  }, [phase]);
  const placeOf = (one: AccessPart) =>
    part === one ? { ref: partRef, tabIndex: -1, className: 'outline-none' } : {};

  function onlyOwnerText(current: FullAccessState): string {
    if (current.owner && current.myLevelVia?.kind === 'owner') return t('access.onlyYou');
    if (ownerName) return t('access.onlyOwner', { owner: ownerName });
    // A contained thing without an owner of its own: the parent decides.
    const parent = current.inherits?.parent.title;
    return parent ? t('access.throughParent', { parent }) : t('access.throughPlace');
  }

  return (
    <AccessShell
      title={
        !state
          ? t('access.button')
          : full
            ? t('access.title', { title: state.title })
            : t('access.viewerTitle', { title: state.title })
      }
      busy={phase === 'loading'}
      onClose={requestClose}
      foot={
        <>
          {/* Always there, so that a screen reader hears what appears in it. */}
          <div role="status">
            {notice?.tone === 'status' && <NoticeLine notice={notice} />}
          </div>
          {notice?.tone === 'error' && (
            <div role="alert">
              <NoticeLine notice={notice} />
            </div>
          )}
          {linkShown && (
            <div className="mb-3 space-y-1 text-xs text-content-secondary">
              <p>{t('access.linkByHand')}</p>
              <p className="select-all break-all rounded-lg bg-surface-secondary px-3 py-2 text-content-primary">
                {linkUrl}
              </p>
            </div>
          )}
          {discardPrompt && (
            <div
              role="alert"
              className="mb-3 rounded-lg border border-surface-warning bg-surface-warning px-3 py-2 text-xs text-content-warning"
            >
              <p>{t('dialog.discardQuestion')}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setDiscardPrompt(false)}
                >
                  {t('dialog.discardKeep')}
                </Button>
                <Button type="button" variant="danger" size="sm" onClick={close}>
                  {t('dialog.discardConfirm')}
                </Button>
              </div>
            </div>
          )}
          <div className="flex flex-col gap-2 min-[760px]:flex-row min-[760px]:justify-between">
            {phase === 'ready' && (
              <Button
                type="button"
                variant="secondary"
                className="min-h-[44px] w-full min-[760px]:w-auto"
                onClick={() => void copyLink()}
              >
                <Link className="h-4 w-4" aria-hidden="true" />
                {t('access.copyLink')}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              className="min-h-[44px] w-full min-[760px]:ml-auto min-[760px]:w-auto"
              onClick={requestClose}
            >
              {t('dialog.closeButton')}
            </Button>
          </div>
        </>
      }
    >
      {phase === 'loading' && (
        <div role="status" className="space-y-3">
          <span className="sr-only">{t('dialog.loading')}</span>
          {['w-full', 'w-2/3', 'w-full', 'w-1/2'].map((width, index) => (
            <div
              key={index}
              aria-hidden="true"
              data-shimmer=""
              className={`h-4 animate-pulse rounded bg-black/5 motion-reduce:animate-none ${width}`}
            />
          ))}
        </div>
      )}

      {phase === 'error' && (
        <div role="alert" className="space-y-3">
          <p className="text-sm text-content-primary">{t('access.unavailable')}</p>
          <div className="flex flex-col gap-3 min-[760px]:flex-row min-[760px]:items-center">
            <Button
              type="button"
              variant="secondary"
              className="min-h-[44px] w-full min-[760px]:w-auto"
              onClick={() => void loadAll()}
            >
              {t('access.tryAgain')}
            </Button>
            <a
              href={supportHref}
              className="rounded-lg text-center text-sm text-content-secondary underline hover:text-content-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {t('access.contactSupport')}
            </a>
          </div>
        </div>
      )}

      {phase === 'gone' && (
        <p role="alert" className="text-sm text-content-primary">
          {t('access.noAccess')}
        </p>
      )}

      {phase === 'ready' && state && !isFull(state) && (
        <AccessViewer
          state={state}
          thing={thing}
          endpoint={endpoint}
          onChanged={() => void readAgain()}
          onOutdated={(error) => {
            if (isGone(error)) showGone();
            else void readAgain();
          }}
        />
      )}

      {phase === 'ready' && full && (
        <>
          {full.held === true && (
            <p className="break-words rounded-lg bg-surface-secondary px-3 py-2 text-sm text-content-primary">
              {t('access.held.note')}
            </p>
          )}

          {full.requests.length > 0 && mayShare && (
            <div {...placeOf('requests')}>
              <AccessRequests
                requests={full.requests}
                levelsOffered={full.levelsOffered}
                isBusy={isBusy}
                onAnswer={(request, answer) => answerRequest(request, answer)}
              />
            </div>
          )}

          {mayShare && (
            <AccessAdd
              thing={thing}
              state={full}
              endpoint={endpoint}
              productName={productName}
              chosen={chosen}
              onChosen={(next) => {
                setChosen(next);
                setRefused([]);
              }}
              level={level}
              onLevel={(next) => {
                setChosenLevel(next);
                setRefused([]);
              }}
              refused={refused}
              saving={isBusy('add')}
              onOutdated={(error) => {
                if (codeOf(error) === 'VERSION_CONFLICT') void outdated(error);
                else if (isGone(error)) showGone();
              }}
              onShare={(changes) => share(full, changes)}
            />
          )}

          {question && (
            <div ref={questionRef} role="alert" className="space-y-2">
              <AccessWarnings
                warnings={question.warnings}
                names={question.names}
                ownerName={ownerName}
                answers={answers}
                onAnswers={setAnswers}
              />
              <div className="flex flex-col gap-2 min-[760px]:flex-row">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto"
                  onClick={() => setQuestion(null)}
                >
                  {t('dialog.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  className="min-h-[44px] w-full min-[760px]:min-h-0 min-[760px]:w-auto"
                  disabled={!allAnswered(question.warnings, answers)}
                  onClick={() => question.go(answersPatch(question.warnings, answers))}
                >
                  {t('access.continue')}
                </Button>
              </div>
            </div>
          )}

          <section className="space-y-2" aria-label={t('dialog.peopleHeading')}>
            <ul className="space-y-2">
              {full.owner ? (
                <RowFrame
                  kind="user"
                  name={full.owner.name ?? t('access.unnamed.person')}
                  lines={[!full.owner.active && t('access.ownerInactive')]}
                  right={<Fixed>{t('access.owner')}</Fixed>}
                />
              ) : full.managedBy ? (
                <RowFrame
                  kind="platform_group"
                  name={full.managedBy.label ?? t('access.unnamed.other')}
                  right={<Fixed>{t('access.managers')}</Fixed>}
                />
              ) : null}

              {full.public.level !== null && (
                <RowFrame
                  kind="public"
                  name={t('access.note.public')}
                  right={<Fixed>{t(levelKey(full.public.level))}</Fixed>}
                />
              )}

              {full.pending.map((pending) => (
                <AccessPendingRow
                  key={`pending|${pending.principal}`}
                  pending={pending}
                  mayEdit={mayShare}
                  busy={isBusy(`pending|${pending.principal}`)}
                  onRemove={() => takeBackPending(full, pending)}
                />
              ))}

              {full.entries
                .filter((entry) => entry.kind !== 'public')
                .map((entry) => {
                  const name = nameOf(entry.principal, entry.label);
                  const container = !entry.inheritedFrom && isContainer(full, entry.principal);
                  const mayLevel = full.actions.container === true;
                  const key = `${entry.inheritedFrom ? 'parent' : 'own'}|${entry.principal}`;
                  return (
                    <AccessEntryRow
                      key={key}
                      entry={entry}
                      levelsOffered={container ? containerLevels(full) : full.levelsOffered}
                      container={container ? { name, mayLevel } : undefined}
                      productName={productName}
                      mayEdit={mayShare}
                      busy={isBusy(key)}
                      onLevel={(next) =>
                        change({
                          key,
                          changes: { set: [{ principal: entry.principal, level: next }] },
                          mayLoseAccess: true,
                          done: (_before, after) =>
                            // More can need the yes of an owner first. Then nothing changed yet.
                            isFull(after) &&
                            after.pending.some((one) => one.principal === entry.principal)
                              ? t('access.asked', { name })
                              : t('access.levelChanged', { name, level: t(levelKey(next)) }),
                        })
                      }
                      onRemove={() =>
                        change({
                          key,
                          changes: { remove: [entry.principal] },
                          mayLoseAccess: true,
                          // Only the owner can put it there again.
                          noUndo: container && !mayLevel,
                          done: (_before, after) =>
                            t(isFull(after) && after.held === true ? 'access.held.removed' : 'access.removed', { name }),
                        })
                      }
                    />
                  );
                })}

              {full.hiddenEntries > 0 && (
                <RowFrame kind="hidden" name={t('access.moreTeams', { n: full.hiddenEntries })} />
              )}
            </ul>

            {isOnlyOwner(full) && (
              <p className="text-sm text-content-secondary">
                {onlyOwnerText(full)}
              </p>
            )}
            {full.derived && full.derived.sourceCount > 0 && (
              <p className="text-xs text-content-tertiary">
                {full.derived.visibleToCaller < full.derived.sourceCount
                  ? t('access.derivedSome', {
                      n: full.derived.sourceCount,
                      m: full.derived.visibleToCaller,
                    })
                  : t('access.derived', { n: full.derived.sourceCount })}
              </p>
            )}
            {full.childrenWithOwnAccess > 0 && (
              <p className="text-xs text-content-tertiary">
                {t('access.own.children', { n: full.childrenWithOwnAccess })}
              </p>
            )}
          </section>

          {full.consents.length > 0 && full.myLevel === 'owner' && (
            <div {...placeOf('consent')}>
              <AccessConsents
                consents={full.consents}
                mayDecide={full.humanPresent}
                isBusy={isBusy}
                onDecide={(consent: AccessConsentView, approve) =>
                  decide(
                    consent.id,
                    () => props.current.endpoint.decideConsent(...consentAnswer(consent, approve)),
                    () => (approve ? t('access.consent.allowed') : t('access.consent.denied'))
                  )
                }
                onEnd={(consent) =>
                  decide(
                    consent.id,
                    () => props.current.endpoint.endConsent(consent.id),
                    () => t('access.consent.ended')
                  )
                }
              />
            </div>
          )}

          {slots?.beforeMore}

          <AccessMore
            thing={thing}
            state={full}
            endpoint={endpoint}
            saving={isBusy('more')}
            refused={refusedHandOver}
            onChange={(changes, name) =>
              change({
                key: 'more',
                changes,
                // Shown at the hand-over itself, where the new owner is named (like a refused share).
                ...(changes.transferTo
                  ? {
                      onRefused: (warnings) =>
                        setRefusedHandOver({ principal: changes.transferTo as string, warnings }),
                    }
                  : {}),
                done: () =>
                  changes.transferTo
                    ? t('access.transferred', { name: name ?? t('access.unnamed.person') })
                    : t('access.saved'),
              })
            }
          />
        </>
      )}
    </AccessShell>
  );
}

function Fixed({ children }: { children: ReactNode }): JSX.Element {
  return <span className="flex-shrink-0 text-xs text-content-secondary">{children}</span>;
}

function NoticeLine({ notice }: { notice: Notice }): JSX.Element {
  const t = useTranslations('share');
  const action = notice.undo ?? notice.retry;
  return (
    <div className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-surface-secondary px-3 py-2">
      <p
        className={`min-w-0 break-words text-sm ${notice.tone === 'error' ? 'text-content-error' : 'text-content-primary'}`}
      >
        {notice.text}
      </p>
      {action && (
        <button
          type="button"
          onClick={action}
          className="min-h-[32px] flex-shrink-0 rounded-lg px-2 text-sm font-medium text-content-primary underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {notice.undo ? t('access.undo') : t('access.tryAgain')}
        </button>
      )}
    </div>
  );
}

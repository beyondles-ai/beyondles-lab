'use client';

/**
 * The emergency action of an administrator: take back the share with the whole
 * company, also on a thing he may not see. One question, then the route.
 *
 * It works without knowing the thing. The answer of the route is the same for a
 * thing that was shared, one that was not and one that does not exist, and so is
 * the sentence at the end. A title stands here only when the host hands one in.
 */
import type { JSX } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { Building2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import type { EmergencyEndpoint } from './endpoint';
import { codeOf, errorKey } from './model';
import type { AccessThingRef } from './types';

export interface StopSharingWithEveryoneProps {
  /** Is the viewer an administrator of the organisation? Anything but `true` shows nothing. */
  isAdmin: boolean;
  thing: AccessThingRef;
  endpoint: EmergencyEndpoint;
  /** only when this viewer has a level on the thing; otherwise leave it out */
  title?: string | null;
  ownerName?: string | null;
  /** after the server confirmed it, for example to read the list again */
  onDone?(): void;
}

/** Nothing of one thing (an open question, a "done") is carried over to the next. */
export function StopSharingWithEveryone(props: StopSharingWithEveryoneProps): JSX.Element | null {
  if (props.isAdmin !== true) return null;
  return <Action key={`${props.thing.type}/${props.thing.id}`} {...props} />;
}

const BUTTON = 'min-h-[44px] w-full min-[760px]:w-auto';

function Action({
  thing,
  endpoint,
  title,
  ownerName,
  onDone,
}: StopSharingWithEveryoneProps): JSX.Element {
  const t = useTranslations('share');
  const questionId = useId();
  const [phase, setPhase] = useState<'idle' | 'asking' | 'working' | 'done'>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The button that was clicked is gone each time, and would take the focus with it.
  const before = useRef(phase);
  useEffect(() => {
    const from = before.current;
    before.current = phase;
    if (phase === 'asking' && from === 'idle') groupRef.current?.focus();
    if (phase === 'idle' && from === 'asking') boxRef.current?.querySelector('button')?.focus();
    if (phase === 'done') boxRef.current?.focus();
  }, [phase]);

  function cancel(): void {
    if (working.current) return;
    setProblem(null);
    setPhase('idle');
  }

  async function stop(): Promise<void> {
    if (working.current) return;
    working.current = true;
    setProblem(null);
    setPhase('working');
    try {
      await endpoint.emergencyUnshare({ type: thing.type, id: thing.id });
    } catch (error) {
      if (!alive.current) return;
      setProblem(
        t(codeOf(error) === 'FORBIDDEN' ? 'access.stopAll.notAdmin' : errorKey(error))
      );
      setPhase('asking');
      return;
    } finally {
      working.current = false;
    }
    if (alive.current) setPhase('done');
    onDone?.();
  }

  const busy = phase === 'working';
  const titled = title ? t('access.what.titled', { title }) : null;
  const what = titled ?? (ownerName ? t('access.run.owned', { owner: ownerName }) : null);

  return (
    <div ref={boxRef} tabIndex={-1} className="space-y-3 outline-none">
      {phase === 'idle' && (
        <Button
          type="button"
          variant="secondary"
          className={BUTTON}
          onClick={() => setPhase('asking')}
        >
          <Building2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
          <span aria-hidden={what ? 'true' : undefined}>{t('access.stopAll.button')}</span>
          {what && <span className="sr-only">{`${t('access.stopAll.button')}: ${what}`}</span>}
        </Button>
      )}
      {(phase === 'asking' || busy) && (
        <div
          ref={groupRef}
          role="group"
          aria-labelledby={questionId}
          aria-busy={busy}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === 'Escape') cancel();
          }}
          className="space-y-3 rounded-lg border border-surface-warning bg-surface-warning px-4 py-4 outline-none"
        >
          {titled && (
            <p className="break-words text-sm font-medium text-content-primary">{titled}</p>
          )}
          <p id={questionId} className="break-words text-sm text-content-warning">
            {ownerName
              ? t('access.stopAll.question', { owner: ownerName })
              : t('access.stopAll.questionPlain')}
          </p>
          <div className="flex flex-col gap-2 min-[760px]:flex-row">
            <Button
              type="button"
              variant="secondary"
              className={BUTTON}
              disabled={busy}
              onClick={cancel}
            >
              {t('dialog.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              className={BUTTON}
              isLoading={busy}
              disabled={busy}
              onClick={() => void stop()}
            >
              {t('access.stopAll.confirm')}
            </Button>
          </div>
          {problem && (
            <p role="alert" className="break-words text-sm text-content-error">
              {problem}
            </p>
          )}
        </div>
      )}
      {/* Always there, so that a screen reader hears what appears in it. */}
      <p role="status" className="break-words text-sm text-content-primary empty:hidden">
        {busy ? t('access.stopAll.working') : phase === 'done' ? t('access.stopAll.done') : null}
      </p>
    </div>
  );
}

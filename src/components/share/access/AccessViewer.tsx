'use client';

/**
 * What somebody sees who may look or use, but not change: whose it is, why they
 * have access, and a way to ask for more. No other name, no number.
 */
import type { JSX } from 'react';
import { useTranslations } from 'next-intl';
import { isWorkedWith } from './model';
import { RequestAccess, type RequestAccessProps } from './RequestAccess';
import type { ReducedAccessState, StoredLevel } from './types';

export interface AccessViewerProps
  extends Pick<RequestAccessProps, 'thing' | 'endpoint' | 'onChanged' | 'onOutdated'> {
  state: ReducedAccessState;
}

export function AccessViewer({ state, ...request }: AccessViewerProps): JSX.Element {
  const t = useTranslations('share');
  const levels: StoredLevel[] =
    state.myLevel === 'see' && isWorkedWith(state.kind.type) ? ['use', 'change'] : ['change'];
  const known = state.owner?.name ?? state.managedBy?.label ?? null;
  const owner = known ?? t('access.unnamed.other');
  const team = state.myLevelVia?.label ?? null;

  const sentence =
    state.myLevel === 'use'
      ? team
        ? t('access.viewerUse', { owner, team })
        : t('access.viewerUseDirect', { owner })
      : team
        ? t('access.viewer', { owner, team })
        : t('access.viewerDirect', { owner });

  return (
    <div className="space-y-4">
      <p className="break-words text-sm text-content-primary">{sentence}</p>
      <RequestAccess
        {...request}
        names={known ? [known] : []}
        request={state.myRequest}
        levelsOffered={levels}
        startLevel={levels[0]}
        mayAct={state.humanPresent}
        askLabel={t('access.requestMore')}
      />
    </div>
  );
}

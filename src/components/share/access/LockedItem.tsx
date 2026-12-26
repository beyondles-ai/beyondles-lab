'use client';

/**
 * A block inside a thing one may see, for a part one may not: what kind it is and
 * whose, and a way to ask. Never a title, even if a route sent one by mistake.
 *
 * `useLocked` is shared with `LockedPage`, `CouldNotOpen` is the line of a run.
 */
import type { JSX } from 'react';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { AccessEndpoint } from './endpoint';
import { RequestAccess } from './RequestAccess';
import type { LockedDetails, NotAvailable, Ref } from './types';
import { useKindName } from './wording';

export interface LockedProps {
  /** from the refused answer, see `lockedOf` */
  details: LockedDetails | NotAvailable;
  endpoint: AccessEndpoint;
  thing: Ref;
}

export interface LockedItemProps extends LockedProps {
  /** `<type>/<id>[@<product>]`: the thing this block stands in */
  via?: string;
}

/** The sentence, and the request where one can ask. */
export function useLocked(
  { details, endpoint, thing }: LockedProps,
  proof: { via?: string; al?: string }
): { sentence: string; request: JSX.Element | null } {
  const t = useTranslations('share');
  const nameOfKind = useKindName();
  if ('notAvailable' in details) return { sentence: t('access.notAvailable'), request: null };

  const { ownerName, deciders, myRequest } = details;
  const kind = nameOfKind(details.kind);
  return {
    sentence: ownerName
      ? t('access.locked', { kind, owner: ownerName })
      : t('access.lockedPlain', { kind }),
    request: (
      <RequestAccess
        // Another thing or another answer of the server starts from the beginning.
        key={`${thing.product}/${thing.type}/${thing.id}|${myRequest?.id}|${myRequest?.status}`}
        thing={thing}
        endpoint={endpoint}
        names={deciders.length > 0 ? deciders : ownerName ? [ownerName] : []}
        request={myRequest}
        levelsOffered={details.levelsOffered}
        {...proof}
      />
    ),
  };
}

export function LockedItem({ via, ...props }: LockedItemProps): JSX.Element {
  const { sentence, request } = useLocked(props, { via });
  return (
    <div className="flex items-start gap-3 rounded-lg border border-black/5 bg-surface-secondary px-3 py-3">
      <Lock className="mt-0.5 h-4 w-4 flex-shrink-0 text-content-tertiary" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="break-words text-sm text-content-primary">{sentence}</p>
        {request}
      </div>
    </div>
  );
}

export interface CouldNotOpenProps {
  /** only when the READER may see the thing, else null */
  title: string | null;
  ownerName: string | null;
}

/** One line in the result of a run: something it could not open. */
export function CouldNotOpen({ title, ownerName }: CouldNotOpenProps): JSX.Element {
  const t = useTranslations('share');
  const what = title
    ? t('access.what.titled', { title })
    : ownerName
      ? t('access.run.owned', { owner: ownerName })
      : t('access.run.hidden');
  return <span className="break-words">{t('access.run.couldNotOpen', { what })}</span>;
}

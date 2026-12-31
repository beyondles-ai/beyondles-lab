'use client';

/** Whose thing this is, in a list. Nothing on own things and on things without a known owner. */
import type { JSX } from 'react';
import { useTranslations } from 'next-intl';
import { ownerKey } from './owner-labels';
import type { AccessThingRef, OwnerLabels } from './types';

export interface OwnerLabelProps {
  /** Not called `ref`: React 18 keeps that name for itself and never hands it over. */
  thing: AccessThingRef;
  owners: OwnerLabels;
}

export function OwnerLabel({ thing, owners }: OwnerLabelProps): JSX.Element | null {
  const t = useTranslations('share');
  const owner: OwnerLabels[string] | undefined = owners[ownerKey(thing)];
  if (!owner || owner.mine || !owner.name) return null;
  return (
    <span className="break-words text-xs text-content-tertiary">
      <span className="sr-only">{`${t('access.owner')}: `}</span>
      {/* An element of its own, so that the name can be found and read as one. */}
      <span>{owner.name}</span>
    </span>
  );
}

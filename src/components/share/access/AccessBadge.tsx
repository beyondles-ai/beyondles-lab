'use client';

/** The marker in a list row or a header. `badgeOf` decides which one. */
import type { JSX } from 'react';
import { Building2, Globe, Lock, Users, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/share-primitives/Badge';
import type { BadgeState } from './badge';

export interface AccessBadgeProps {
  state: BadgeState;
  /** a contained thing that no longer follows its parent, see `hasOwnAccess` */
  ownAccess?: boolean;
}

const LOOK: Record<BadgeState, { icon: LucideIcon; text: string }> = {
  only_you: { icon: Lock, text: 'access.badge.onlyYou' },
  shared: { icon: Users, text: 'access.badge.shared' },
  whole_company: { icon: Building2, text: 'access.badge.company' },
  public: { icon: Globe, text: 'access.badge.public' },
};

export function AccessBadge({ state, ownAccess = false }: AccessBadgeProps): JSX.Element {
  const t = useTranslations('share');
  const { icon: Icon, text } = LOOK[state];
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge
        variant={state === 'whole_company' || state === 'public' ? 'primary' : 'neutral'}
        size="sm"
      >
        <Icon className="h-3 w-3" aria-hidden="true" />
        <span>{t(text)}</span>
      </Badge>
      {ownAccess && (
        <Badge variant="neutral" size="sm">
          <span>{t('access.own.badge')}</span>
        </Badge>
      )}
    </span>
  );
}

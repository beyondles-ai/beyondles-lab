'use client';

import type { JSX } from 'react';
import { Building2, Globe, Settings, User, Users, Zap } from 'lucide-react';
import type { PrincipalKind } from './types';

/** The sign in front of a name. Decoration only: the name says the same. */
export function PrincipalIcon({ kind }: { kind: PrincipalKind | 'hidden' }): JSX.Element {
  const Icon =
    kind === 'user'
      ? User
      : kind === 'org'
        ? Building2
        : kind === 'public'
          ? Globe
          : kind === 'cap'
            ? Zap
            : ['runs', 'svc', 'key', 'thing'].includes(kind)
              ? Settings
              : Users;
  return <Icon className="h-4 w-4 flex-shrink-0 text-content-tertiary" aria-hidden="true" />;
}

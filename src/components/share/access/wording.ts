'use client';

/** Words that depend on what the server says: the name of a kind, and what the search can find. */
import { useLocale, useTranslations } from 'next-intl';
import type { AccessKind, PrincipalKind } from './types';

export function kindName(kind: Pick<AccessKind, 'en' | 'de'>, locale: string): string {
  return locale.toLowerCase().startsWith('de') ? kind.de : kind.en;
}

export function useKindName(): (kind: Pick<AccessKind, 'en' | 'de'>) => string {
  const locale = useLocale();
  return (kind) => kindName(kind, locale);
}

/** The words of the search field: only what the type of the thing takes. Without `kinds` they name all. */
export function useSearchLabel(kinds: readonly PrincipalKind[] | undefined): string {
  const t = useTranslations('share');
  if (kinds === undefined) return t('access.search');
  // In the order they are named. The other kinds are no words of the search.
  const words = [
    ...(kinds.includes('user') ? [t('access.searchFor.user')] : []),
    ...(kinds.includes('team') ? [t('access.searchFor.team')] : []),
    ...(kinds.includes('lab_group') ? [t('access.searchFor.lab_group')] : []),
    ...(kinds.includes('org') ? [t('access.searchFor.org')] : []),
  ];
  const last = words.pop();
  if (last === undefined) return t('access.searchFor.nothing');
  const what = words.length === 0 ? last : t('access.searchFor.or', { first: words.join(', '), last });
  // A German sentence may begin with a word that is small inside of it.
  const label = t('access.searchFor.add', { what });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

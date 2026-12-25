'use client';

/** Words that depend on the language of the reader but come from the server. */
import { useLocale } from 'next-intl';
import type { AccessKind } from './types';

export function kindName(kind: Pick<AccessKind, 'en' | 'de'>, locale: string): string {
  return locale.toLowerCase().startsWith('de') ? kind.de : kind.en;
}

export function useKindName(): (kind: Pick<AccessKind, 'en' | 'de'>) => string {
  const locale = useLocale();
  return (kind) => kindName(kind, locale);
}

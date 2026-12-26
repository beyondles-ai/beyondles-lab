'use client';

/** The name to show for an entry, also when the server sent none. */
import { useTranslations } from 'next-intl';
import { isContainer } from './model';
import type { FullAccessState } from './types';

/** With the `state`, what the thing lies in is called by its title, or by no name at all. */
export function usePrincipalName(
  state?: FullAccessState | null
): (principal: string, label: string | null) => string {
  const t = useTranslations('share');
  return (principal, label) => {
    if (state && isContainer(state, principal)) {
      const title = state.inherits?.parent.title;
      return title ? t('access.what.titled', { title }) : t('access.container.unnamed');
    }
    // "Whole company" is a fixed word, not the name of the company.
    if (principal.startsWith('org:')) return t('access.wholeCompany');
    if (label) return label;
    if (principal.startsWith('user:')) return t('access.unnamed.person');
    if (principal.startsWith('team:')) return t('access.unnamed.team');
    if (principal.startsWith('cap:')) return t('access.unnamed.capability');
    return t('access.unnamed.other');
  };
}

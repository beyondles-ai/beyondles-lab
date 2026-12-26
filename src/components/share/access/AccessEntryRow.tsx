'use client';

/** One line of the list: who, what they may do, and why. */
import type { JSX, ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cx } from '../cx';
import { LevelSelect } from './LevelSelect';
import { PrincipalIcon } from './PrincipalIcon';
import { levelKey } from './model';
import type { AccessEntryView, AccessPendingView, PrincipalKind, StoredLevel } from './types';
import { usePrincipalName } from './use-principal-name';

interface RowFrameProps {
  kind: PrincipalKind | 'hidden';
  name: string;
  /** what is read instead of the bare name */
  text?: string;
  lines?: ReactNode[];
  busy?: boolean;
  right?: ReactNode;
  /** present: the row has a remove button */
  onRemove?(): void;
}

export function RowFrame({ kind, name, text, lines = [], busy, right, onRemove }: RowFrameProps): JSX.Element {
  const t = useTranslations('share');
  const shown = lines.filter(Boolean);
  return (
    <li
      aria-busy={busy || undefined}
      className={cx(
        'flex items-center gap-2 rounded-lg border border-black/5 bg-surface-secondary px-3 py-2',
        busy && 'opacity-50'
      )}
    >
      <PrincipalIcon kind={kind} />
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm text-content-primary">{text ?? name}</p>
        {shown.map((line, index) => (
          <p key={index} className="break-words text-xs text-content-tertiary">
            {line}
          </p>
        ))}
      </div>
      {right}
      {onRemove && (
        <button
          type="button"
          aria-label={`${t('access.level.remove')}: ${name}`}
          title={t('access.level.remove')}
          disabled={busy}
          onClick={onRemove}
          className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg text-content-tertiary transition-colors hover:bg-white hover:text-content-error focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

export interface AccessEntryRowProps {
  entry: AccessEntryView;
  levelsOffered: StoredLevel[];
  productName?: string;
  /** false: the row is shown without controls */
  mayEdit: boolean;
  busy: boolean;
  /** The entry of what the thing lies in: how it is called, and whether this person may set its level. */
  container?: { name: string; mayLevel: boolean };
  onLevel(level: StoredLevel): void;
  onRemove(): void;
}

export function AccessEntryRow({
  entry,
  levelsOffered,
  productName,
  mayEdit,
  busy,
  container,
  onLevel,
  onRemove,
}: AccessEntryRowProps): JSX.Element {
  const t = useTranslations('share');
  const nameOf = usePrincipalName();
  const name = container?.name ?? nameOf(entry.principal, entry.label);
  const editable = mayEdit && entry.canEdit && !entry.inheritedFrom;

  const lines: ReactNode[] = [];
  if (entry.inheritedFrom) {
    lines.push(
      entry.inheritedFrom.title
        ? t('access.throughParent', { parent: entry.inheritedFrom.title })
        : t('access.throughPlace')
    );
  }
  if (entry.effectiveNote?.through) {
    const team = entry.effectiveNote.through;
    if (entry.effectiveNote.level === 'use') lines.push(t('access.stillUse', { team }));
    else if (entry.effectiveNote.level !== 'see') lines.push(t('access.stillThrough', { team }));
  }
  if (entry.noProductAccess && !entry.archived) {
    lines.push(
      productName
        ? t('access.noProduct', { name, product: productName })
        : t('access.noProductPlain', { name })
    );
  }
  if (entry.archived) lines.push(t('access.teamArchived'));
  if (entry.origin === 'system') {
    lines.push(
      productName ? t('access.maintainedBy', { product: productName }) : t('access.maintained')
    );
  }

  return (
    <RowFrame
      kind={entry.kind}
      name={name}
      text={container && t('access.container.works', { container: name })}
      lines={lines}
      busy={busy}
      onRemove={editable ? onRemove : undefined}
      right={
        editable && !entry.archived && container?.mayLevel !== false ? (
          <LevelSelect
            label={t('access.levelOf', { name })}
            value={entry.level}
            levels={levelsOffered}
            disabled={busy}
            onChange={onLevel}
          />
        ) : (
          <span className="flex-shrink-0 text-xs text-content-secondary">
            {t(levelKey(entry.level))}
          </span>
        )
      }
    />
  );
}

export interface AccessPendingRowProps {
  pending: AccessPendingView;
  mayEdit: boolean;
  busy: boolean;
  onRemove(): void;
}

/** Somebody who has nothing yet: an owner of something used inside still has to agree. */
export function AccessPendingRow({
  pending,
  mayEdit,
  busy,
  onRemove,
}: AccessPendingRowProps): JSX.Element {
  const t = useTranslations('share');
  const nameOf = usePrincipalName();
  const owners = [
    ...new Set(pending.waitingFor.map((one) => one.ownerName).filter((one) => one !== null)),
  ];
  return (
    <RowFrame
      kind={kindOfPrincipal(pending.principal)}
      name={nameOf(pending.principal, pending.label)}
      lines={
        owners.length > 0
          ? owners.map((owner) => t('access.pendingRow', { owner }))
          : [t('access.pendingRowPlain')]
      }
      busy={busy}
      onRemove={mayEdit ? onRemove : undefined}
      right={
        <span className="flex-shrink-0 text-xs text-content-tertiary">
          {t(levelKey(pending.level))}
        </span>
      }
    />
  );
}

/** Only for the sign in front of a waiting row, which carries no `kind`. */
function kindOfPrincipal(principal: string): PrincipalKind {
  if (principal.startsWith('user:')) return 'user';
  if (principal.startsWith('org:')) return 'org';
  if (principal.startsWith('cap:')) return 'cap';
  return 'team';
}

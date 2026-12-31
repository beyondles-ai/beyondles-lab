'use client';

/**
 * What a change would open besides the thing itself, and the answers the person
 * has to give before it goes through. A kind this version does not know is shown
 * with a general sentence instead of being left out.
 */
import type { JSX } from 'react';
import { useId } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { choiceSlot, confirmRef, type WarningAnswers } from './model';
import type { AccessPreview, AccessWarning, SlotChoice } from './types';

export interface AccessWarningsProps {
  warnings: readonly AccessWarning[];
  pending?: AccessPreview['pending'];
  /** who is about to get access */
  names: string[];
  /** the owner of the thing, for "only … can give it back" */
  ownerName: string | null;
  /** the change is a new owner: the sentences about used things then speak of this person */
  newOwner?: string;
  answers: WarningAnswers;
  onAnswers(answers: WarningAnswers): void;
}

export function AccessWarnings({
  warnings,
  pending = [],
  names,
  ownerName,
  newOwner,
  answers,
  onAnswers,
}: AccessWarningsProps): JSX.Element | null {
  const t = useTranslations('share');
  const format = useFormatter();
  const groupId = useId();
  const team = format.list(names, { type: 'conjunction' });
  const count = names.length;

  function sentence(warning: AccessWarning): string {
    const owner = warning.ownerName ?? t('access.unnamed.other');
    switch (warning.kind) {
      case 'fixed_connection':
        if (newOwner) {
          return warning.label
            ? t('access.note.transferConnection', { account: warning.label, name: newOwner })
            : t('access.note.transferConnectionPlain', { name: newOwner });
        }
        return warning.label
          ? t('access.note.connection', { account: warning.label, team, count })
          : t('access.note.connectionPlain', { team, count });
      case 'foreign_thing':
        // A new owner is there at once, so "nothing changes until then" would not be true.
        if (newOwner) {
          return warning.label
            ? t('access.note.transferForeign', { thing: warning.label, owner, name: newOwner })
            : t('access.note.transferForeignPlain', { owner, name: newOwner });
        }
        if (warning.ref?.type === 'mailbox') {
          return t('access.note.foreignMailbox', { owner, team, count });
        }
        return warning.label
          ? t('access.note.foreignThing', { thing: warning.label, owner, team, count })
          : t('access.note.foreignThingPlain', { owner, team, count });
      case 'sources':
        return warning.label
          ? t('access.note.answers', { team, count, list: warning.label })
          : t('access.note.answersPlain', { team, count });
      case 'private_in_public':
        return warning.label
          ? t('access.note.privateInPublic', { thing: warning.label })
          : t('access.note.public');
      case 'reach_shrinks':
        return t('access.note.schedule');
      case 'loses_access':
        return ownerName
          ? t('access.loseAccess', { owner: ownerName })
          : t('access.loseAccessPlain');
      case 'agent_used_elsewhere':
        return t('access.note.usedElsewhere');
      default:
        return t('access.note.unknown');
    }
  }

  // Who still has to agree is already said by the `foreign_thing` warnings.
  const waits =
    pending.length > 0 && !warnings.some((warning) => warning.kind === 'foreign_thing')
      ? [
          ...new Set(
            pending.flatMap((one) =>
              one.waitingFor.map((who) => who.ownerName ?? t('access.unnamed.other'))
            )
          ),
        ]
      : [];
  if (warnings.length === 0 && waits.length === 0) return null;

  return (
    <div className="space-y-2">
      {warnings.map((warning, index) => {
        const slot = choiceSlot(warning);
        const ref = confirmRef(warning);
        const text = sentence(warning);
        return (
          <div
            key={`${warning.kind}|${ref}|${slot ?? ''}`}
            className="rounded-lg border border-surface-warning bg-surface-warning px-3 py-2 text-xs text-content-warning"
          >
            <p className="break-words">{text}</p>
            {slot ? (
              <div role="radiogroup" aria-label={text} className="mt-2 space-y-1">
                {(warning.choices ?? []).map((choice: SlotChoice) => (
                  <label key={choice} className="flex cursor-pointer items-center gap-2 py-1">
                    <input
                      type="radio"
                      name={`${groupId}-${index}`}
                      checked={answers.slots[slot] === choice}
                      onChange={() =>
                        onAnswers({ ...answers, slots: { ...answers.slots, [slot]: choice } })
                      }
                      className="h-4 w-4 flex-shrink-0 accent-primary"
                    />
                    {choice === 'fixed'
                      ? t('access.note.shareAnyway')
                      : t('access.note.bringOwn')}
                  </label>
                ))}
              </div>
            ) : (
              warning.needsConfirm && (
                <label className="mt-2 flex cursor-pointer items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    checked={answers.confirmed.includes(ref)}
                    onChange={(event) =>
                      onAnswers({
                        ...answers,
                        confirmed: event.target.checked
                          ? [...answers.confirmed, ref]
                          : answers.confirmed.filter((one) => one !== ref),
                      })
                    }
                    className="h-4 w-4 flex-shrink-0 accent-primary"
                  />
                  {t('access.note.confirm')}
                </label>
              )
            )}
          </div>
        );
      })}
      {waits.map((owner) => (
        <p
          key={owner}
          className="rounded-lg border border-surface-warning bg-surface-warning px-3 py-2 text-xs text-content-warning"
        >
          {t('access.note.waits', { owner })}
        </p>
      ))}
    </div>
  );
}

'use client';

import type { JSX } from 'react';
import { useTranslations } from 'next-intl';
import { levelKey } from './model';
import type { StoredLevel } from './types';

export interface LevelSelectProps {
  /** the name for screen readers */
  label: string;
  value: StoredLevel;
  levels: readonly StoredLevel[];
  disabled?: boolean;
  onChange(level: StoredLevel): void;
}

const ORDER: StoredLevel[] = ['see', 'use', 'change'];

/** The offered levels, plus the present one when it came from a migration and is no longer offered. */
export function LevelSelect({
  label,
  value,
  levels,
  disabled,
  onChange,
}: LevelSelectProps): JSX.Element {
  const t = useTranslations('share');
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as StoredLevel)}
      className="flex-shrink-0 rounded-lg border border-black/10 bg-white px-2 py-1 text-xs text-content-primary focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed"
    >
      {ORDER.filter((level) => levels.includes(level) || level === value).map((level) => (
        <option key={level} value={level}>
          {t(levelKey(level))}
        </option>
      ))}
    </select>
  );
}

/**
 * The choice of an AI model, in the words of the platform's AI door, so that no product translates.
 * The block that shows it is `ModelChoice.tsx`. A product also reads its stored value with
 * `parseModelChoice` on the server.
 *
 * Pure module: no React, no Next.
 */

/** How strong a model the door takes: small, medium or large on the screen. */
export type ModelChoiceLevel = 'economy' | 'workhorse' | 'frontier';

/** A choice of the person. "Automatic" is not one of these shapes: it is `null`. */
export type ModelChoiceValue =
  | { level: ModelChoiceLevel }
  | { speed: 'fast' }
  | { reasoning: 'high' }
  | { model: string };

/** One model the door offers the organisation. */
export interface ModelChoiceOption {
  id: string;
  provider: string | null;
  /** The display name, where the list brings one. */
  name?: string;
}

/**
 * Where a stored choice stands against the list: `automatic` (nothing stored), `available`,
 * `unavailable` (a model that is not offered any more) or `unknown` (the list could not be read).
 */
export type ModelChoiceState = 'automatic' | 'available' | 'unavailable' | 'unknown';

const LEVELS: readonly unknown[] = ['economy', 'workhorse', 'frontier'];

/**
 * A stored or sent value as a choice. Strict: exactly one of the shapes of `ModelChoiceValue` and
 * nothing beside it. Anything else is `null`, so a damaged value reads as automatic. Whether the
 * organisation may use a model is not checked here.
 */
export function parseModelChoice(value: unknown): ModelChoiceValue | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length !== 1) return null;
  const [key, content] = entries[0];
  if (key === 'level' && LEVELS.includes(content)) return { level: content as ModelChoiceLevel };
  if (key === 'speed' && content === 'fast') return { speed: 'fast' };
  if (key === 'reasoning' && content === 'high') return { reasoning: 'high' };
  if (key === 'model' && typeof content === 'string' && content.trim() !== '') return { model: content };
  return null;
}

/** Are two choices the same? `null` is automatic. */
export function sameModelChoice(a: ModelChoiceValue | null, b: ModelChoiceValue | null): boolean {
  if (a === null || b === null) return a === b;
  const [keyA, contentA] = Object.entries(a)[0];
  const [keyB, contentB] = Object.entries(b)[0];
  return keyA === keyB && contentA === contentB;
}

/** The state of a stored choice. A level, "fast" and "thorough" need no list: they are always there. */
export function modelChoiceState(
  value: ModelChoiceValue | null,
  models: readonly ModelChoiceOption[] | null
): ModelChoiceState {
  if (value === null) return 'automatic';
  if (!('model' in value)) return 'available';
  if (models === null) return 'unknown';
  return models.some((option) => option.id === value.model) ? 'available' : 'unavailable';
}

'use client';

/**
 * "AI model": one select over what the platform's AI door offers the organisation, for an agent,
 * an advisor or a product as a whole. First "Automatic (recommended)", then five plain lines
 * (small, medium, large, fast, thorough), then the models.
 *
 * Controlled: it shows `value` and gives the next choice to `onChange`, in the words of the door.
 * It calls no server and holds no list of models. Reading the list, saving and handing the choice
 * to the door stay with the product (HOST-CONTRACT.md, section 14).
 *
 * A stored model that is not offered any more stays visible instead of disappearing.
 *
 * Client component: it takes the language from the surrounding AppShell. Pass `locale` when it is
 * rendered outside of one.
 */
import type { JSX } from 'react';
import { useId } from 'react';
import { useShellContext } from './context';
import { fillMessage, shellMessages, type ShellMessages } from './messages';
import { modelChoiceState, parseModelChoice, sameModelChoice, type ModelChoiceOption, type ModelChoiceValue } from './model-choice';
import { Panel } from './Panel';
import type { ModelChoiceProps } from './types';
import { domId } from './util';

type TextKey = 'modelSmall' | 'modelMedium' | 'modelLarge' | 'modelFast' | 'modelThorough';

const LEVEL_LINES: ReadonlyArray<{ value: ModelChoiceValue; text: TextKey }> = [
  { value: { level: 'economy' }, text: 'modelSmall' },
  { value: { level: 'workhorse' }, text: 'modelMedium' },
  { value: { level: 'frontier' }, text: 'modelLarge' },
  { value: { speed: 'fast' }, text: 'modelFast' },
  { value: { reasoning: 'high' }, text: 'modelThorough' },
];

/** Plain provider names; anything unknown is shown as the platform sends it. */
const PROVIDER_NAMES: ReadonlyMap<string, string> = new Map([
  ['anthropic', 'Anthropic'],
  ['openai', 'OpenAI'],
  ['google', 'Google'],
  ['mistral', 'Mistral'],
  ['azure', 'Microsoft'],
]);

/** The value of an option is the choice itself as JSON; automatic is the empty string. */
const AUTOMATIC = '';
const encode = (value: ModelChoiceValue | null): string => (value === null ? AUTOMATIC : JSON.stringify(value));
const decode = (text: string): ModelChoiceValue | null => (text === AUTOMATIC ? null : parseModelChoice(JSON.parse(text)));

function modelLabel(option: ModelChoiceOption, t: ShellMessages): string {
  const model = option.name || option.id;
  if (!option.provider) return model;
  return fillMessage(t.modelOption, { model, provider: PROVIDER_NAMES.get(option.provider) ?? option.provider });
}

export function ModelChoice({
  value,
  models,
  state,
  levels = true,
  readOnly = false,
  saving = false,
  error,
  notice,
  title,
  intro,
  readOnlyHint,
  locale,
  onChange,
}: ModelChoiceProps): JSX.Element {
  const shell = useShellContext();
  const t = shellMessages(locale ?? shell?.locale ?? 'en');
  const selectId = domId(useId(), 'model');

  const choice = parseModelChoice(value);
  const standing = state ?? modelChoiceState(choice, models);
  const model = choice !== null && 'model' in choice ? choice.model : null;
  const gone = model !== null && standing === 'unavailable';
  const listed = models ?? [];
  // The stored model has a line of its own when the list does not have it, or when it does not work.
  const ownLine = model !== null && (gone || !listed.some((option) => option.id === model));
  const lines = LEVEL_LINES.filter((line) => levels || sameModelChoice(line.value, choice));

  return (
    <Panel title={title}>
      <div className="by-app-panel-body">
        {intro ? <p className="by-app-hint">{intro}</p> : null}
        <div className="by-app-field">
          <label className="by-app-field-label" htmlFor={selectId}>
            {t.modelLabel}
          </label>
          <select
            id={selectId}
            className="by-app-select"
            value={encode(choice)}
            disabled={readOnly || saving}
            onChange={(event) => onChange(decode(event.target.value))}
          >
            <option value={AUTOMATIC}>{t.modelAutomatic}</option>
            {lines.map((line) => (
              <option key={line.text} value={encode(line.value)}>
                {t[line.text]}
              </option>
            ))}
            {model !== null && ownLine ? (
              <option value={encode({ model })}>{gone ? fillMessage(t.modelOptionUnavailable, { model }) : model}</option>
            ) : null}
            {listed
              .filter((option) => !(ownLine && option.id === model))
              .map((option) => (
                <option key={option.id} value={encode({ model: option.id })}>
                  {modelLabel(option, t)}
                </option>
              ))}
          </select>
        </div>
        <p className="by-app-hint">{t.modelSlower}</p>
        {gone ? (
          <p className="by-app-note" data-tone="wait" role="status">
            {t.modelUnavailable}
          </p>
        ) : null}
        {models === null ? <p className="by-app-hint">{t.modelListUnavailable}</p> : null}
        {readOnly ? <p className="by-app-hint">{readOnlyHint ?? t.modelReadOnly}</p> : null}
        {notice ? (
          <p className="by-app-note" data-tone="ok" role="status">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p className="by-app-note" data-tone="err" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

import { ARENA_FALLBACK_LABELS } from './fallback/arenaLabels';
import { CORE_FALLBACK_LABELS } from './fallback/coreLabels';
import { HUD_FALLBACK_LABELS } from './fallback/hudLabels';
import { SYSTEM_FALLBACK_LABELS } from './fallback/systemLabels';
import { TOOLS_FALLBACK_LABELS } from './fallback/toolsLabels';

export type SupportedLanguage = 'zh-CN' | 'en-US';
export type LanguagePreference = 'auto' | SupportedLanguage;

// Single-source boot & offline fallback labels synchronized with assets/i18n/{zh-CN,en-US}.json.
const fallbackLabels = {
  ...CORE_FALLBACK_LABELS,
  ...SYSTEM_FALLBACK_LABELS,
  ...ARENA_FALLBACK_LABELS,
  ...HUD_FALLBACK_LABELS,
  ...TOOLS_FALLBACK_LABELS,
} as const;

function locale(column: 0 | 1): Record<string, string> {
  return Object.fromEntries(Object.entries(fallbackLabels).map(([key, text]) => [key, text[column]]));
}

export const BUILTIN_FALLBACK_ZH = locale(0);
export const BUILTIN_FALLBACK_EN = locale(1);

export const BUILTIN_FALLBACK_DICTIONARIES: Record<SupportedLanguage, Record<string, string>> = {
  'zh-CN': BUILTIN_FALLBACK_ZH,
  'en-US': BUILTIN_FALLBACK_EN,
};

export { formatTemplate } from './format';
export {
  formatRefereeNotice,
  formatRefereeRobotLabel,
  type FormatRefereeNoticeContext,
  type RefereeNoticePayload,
} from './formatRefereeNotice';
export {
  BUILTIN_FALLBACK_DICTIONARIES,
  BUILTIN_FALLBACK_EN,
  BUILTIN_FALLBACK_ZH,
  type LanguagePreference,
  type SupportedLanguage,
} from './fallbackDictionary';
export {
  I18nProvider,
  LANGUAGE_STORAGE_KEY,
  detectInitialLanguage,
  detectInitialLanguagePreference,
  detectSystemLanguage,
  loadLanguageDictionary,
  resolveLanguagePreference,
  useI18n,
  type I18nContextValue,
  type I18nProviderProps,
} from './I18nProvider';

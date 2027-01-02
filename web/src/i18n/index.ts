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
  createLanguageTranslator,
  LANGUAGE_STORAGE_KEY,
  detectInitialLanguagePreference,
  detectSystemLanguage,
  getActiveRuntimeLanguage,
  loadLanguageDictionary,
  resolveLanguagePreference,
  setActiveRuntimeLanguage,
  useI18n,
  type I18nContextValue,
  type I18nProviderProps,
} from './I18nProvider';
export {
  formatKeybindActionLabel,
  formatKeybindActionLabelZh,
  localizeRuntimeError,
  type BilingualFallback,
} from './localizeRuntimeError';
export {
  BUILTIN_FALLBACK_SPLASHES,
  DEFAULT_SPLASH_BASE_URL,
  SPLASH_LAST_STORAGE_PREFIX,
  getCachedSplashSlogans,
  getLastShownSplash,
  isSplashEnabledForLanguage,
  loadSplashSlogans,
  parseSplashLines,
  pickRandomSplash,
  rememberShownSplash,
  resetSplashSlogansStateForTests,
  type LoadSplashSlogansOptions,
  type PickRandomSplashOptions,
} from './splashSlogans';

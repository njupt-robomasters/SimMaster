import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getCachedSplashSlogans,
  getLastShownSplash,
  isSplashEnabledForLanguage,
  loadSplashSlogans,
  pickRandomSplash,
  rememberShownSplash,
  useI18n,
  type SupportedLanguage,
} from '@/i18n';
import type { MainMenuPanelProps } from '../MainMenuPanel';

function useMenuSplash(
  language: SupportedLanguage,
  defaultSplash: string,
  readSplashText: MainMenuPanelProps['readSplashText'],
) {
  const splashEnabled = isSplashEnabledForLanguage(language);
  const [splashPool, setSplashPool] = useState<readonly string[]>(() => {
    if (!splashEnabled) return [];
    const cached = getCachedSplashSlogans(language);
    return cached && cached.length > 0 ? cached : [defaultSplash];
  });
  const [activeSplash, setActiveSplash] = useState<string>(() => {
    if (!splashEnabled) return '';
    const cached = getCachedSplashSlogans(language);
    if (cached && cached.length > 0) {
      return pickRandomSplash(cached, { previous: getLastShownSplash(language) });
    }
    return typeof window === 'undefined' ? defaultSplash : '';
  });

  const hydratedSplashLocaleRef = useRef<SupportedLanguage | null>(
    splashEnabled && (getCachedSplashSlogans(language)?.length ?? 0) > 0 ? language : null,
  );
  const activeSplashRef = useRef(activeSplash);
  activeSplashRef.current = activeSplash;

  useEffect(() => {
    if (!splashEnabled) {
      hydratedSplashLocaleRef.current = null;
      return;
    }

    if (hydratedSplashLocaleRef.current === language) {
      if (activeSplashRef.current) {
        rememberShownSplash(language, activeSplashRef.current);
      }
      return;
    }

    let cancelled = false;
    const cached = getCachedSplashSlogans(language);
    if (cached && cached.length > 0) {
      const next = pickRandomSplash(cached, { previous: getLastShownSplash(language) });
      rememberShownSplash(language, next);
      hydratedSplashLocaleRef.current = language;
      setSplashPool(cached);
      setActiveSplash(next);
      return;
    }

    void loadSplashSlogans(language, { readText: readSplashText }).then((loaded) => {
      if (cancelled) return;
      const effectivePool = loaded.length > 0 ? loaded : [defaultSplash];
      hydratedSplashLocaleRef.current = language;
      setSplashPool(effectivePool);
      if (activeSplashRef.current && effectivePool.includes(activeSplashRef.current)) {
        rememberShownSplash(language, activeSplashRef.current);
        return;
      }

      const next = pickRandomSplash(effectivePool, { previous: getLastShownSplash(language) });
      rememberShownSplash(language, next);
      setActiveSplash(next);
    });

    return () => {
      cancelled = true;
    };
  }, [language, splashEnabled, readSplashText]);

  const handleCycleSplash = useCallback(() => {
    if (!splashEnabled || splashPool.length <= 1) return;
    const next = pickRandomSplash(splashPool, { previous: activeSplash });
    rememberShownSplash(language, next);
    setActiveSplash(next);
  }, [activeSplash, language, splashEnabled, splashPool]);

  return { splashEnabled, activeSplash, handleCycleSplash };
}

export function MenuBrand({ readSplashText }: Pick<MainMenuPanelProps, 'readSplashText'>) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const defaultSplash = t('mainMenu.StillBuildingYourRobotRun7').replace(/。$/, '');
  const { splashEnabled, activeSplash, handleCycleSplash } = useMenuSplash(language, defaultSplash, readSplashText);

  return (
    <div className="space-y-3">
      <div className="flex items-stretch gap-3.5">
        {/* Crisp luminous crimson-to-gold vertical brand bar */}
        <div
          aria-hidden="true"
          className="w-[4px] rounded-[1px] shrink-0 my-0.5"
          style={{
            background: 'linear-gradient(180deg, #FF3B48 0%, #E63946 58%, #F4A261 100%)',
            boxShadow: '0 0 14px rgba(230, 57, 70, 0.42)',
          }}
        />
        <div className="min-w-0">
          <span
            data-brand-tagline
            className={`block w-fit font-bold leading-snug bg-gradient-to-r from-[#22D3EE] via-[#67E8F9] to-[#BAE6FD] bg-clip-text text-transparent pr-1 ${
              isEn
                ? 'text-[12px] sm:text-[13px] tracking-[0.04em]'
                : 'text-[16px] sm:text-[18px] tracking-[0.18em]'
            }`}
            style={{
              filter: 'drop-shadow(0 0 10px rgba(0, 212, 255, 0.34))',
            }}
          >
            {t('web.brand.tagline')}
          </span>
          <h1 className="mt-0.5 flex h-[49px] sm:h-[55px] items-center">
            <img
              src="./assets/images/brand/wordmark-white.svg"
              width="315"
              height="46"
              alt="SimMaster"
              className="w-[280px] max-w-full sm:w-[315px]"
            />
          </h1>
        </div>
      </div>

      {splashEnabled && (
        <p className="pl-0.5 min-h-[22px]">
          <button
            type="button"
            data-main-menu-splash
            onClick={handleCycleSplash}
            title="点击换一句"
            className="text-left text-[14px] font-medium leading-relaxed tracking-[0.02em] text-[#B4C9E0]/92 hover:text-[#DCEBFA] transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00D4FF]/80 rounded-[2px]"
          >
            {activeSplash || (typeof window === 'undefined' ? defaultSplash : '\u00A0')}
          </button>
        </p>
      )}
    </div>
  );
}

import wordmark from '@/assets/images/brand/simmaster-wordmark-white.svg';
import luomaLogo from '@/assets/images/brand/luoma-logo-white.svg';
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
import { SiteStatsBadge } from './SiteStatsBadge';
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

export function BrandLogos({ splash = false }) {
  const { language } = useI18n();
  return (
    <div
      data-splash-cobrand={splash || undefined}
      className="grid w-full grid-cols-[minmax(0,1.58fr)_auto_minmax(0,1fr)] items-center gap-x-[3%]"
    >
      <img src={wordmark} alt="SimMaster" width="741" height="108" className="w-full h-auto" />
      <span aria-hidden="true" className="font-light text-xl leading-none text-[#7D95B2]">×</span>
      <img
        src={luomaLogo}
        alt={language === 'en-US' ? 'LuoMa' : '萝马车圈'}
        width="273" height="72" className="w-full h-auto"
      />
    </div>
  );
}

export function MenuBrand({ readSplashText }: Pick<MainMenuPanelProps, 'readSplashText'>) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const defaultSplash = t('mainMenu.StillBuildingYourRobotRun7').replace(/。$/, '');
  const { splashEnabled, activeSplash, handleCycleSplash } = useMenuSplash(language, defaultSplash, readSplashText);

  return (
    <div className="shrink-0 space-y-2 [@media(max-height:680px)]:space-y-1">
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
        <div className="min-w-0 flex-1 [@media(max-height:680px)]:max-w-[270px]">
          <BrandLogos />
          <h1
            data-brand-tagline
            className={isEn
              ? 'mt-2.5 [@media(max-height:680px)]:mt-1 text-[16.5px] [@media(max-height:680px)]:text-[13.5px] font-bold leading-snug tracking-[0.04em] bg-gradient-to-r from-[#F4FAFF] via-[#8CEBFF] to-[#38BDF8] bg-clip-text text-transparent'
              : 'mt-2.5 [@media(max-height:680px)]:mt-1 text-[21px] [@media(max-height:680px)]:text-[16px] font-bold leading-snug tracking-[0.2em] bg-gradient-to-r from-[#F4FAFF] via-[#8CEBFF] to-[#38BDF8] bg-clip-text text-transparent'}
            style={{ filter: 'drop-shadow(0 0 12px rgba(0, 198, 255, 0.3))' }}
          >
            {t('web.brand.tagline')}
          </h1>
        </div>
      </div>

      {splashEnabled && (
        <p className="pl-[18px] min-h-[22px] [@media(max-height:680px)]:min-h-0">
          <button
            type="button"
            data-main-menu-splash
            onClick={handleCycleSplash}
            title={t('web.menu.clickNextSplash')}
            className="text-left text-[13px] [@media(max-height:680px)]:text-[12px] font-normal leading-relaxed [@media(max-height:680px)]:leading-snug tracking-[0.02em] text-[#B4C9E0]/92 hover:text-[#DCEBFA] transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00D4FF]/80 rounded-[2px]"
          >
            {activeSplash || (typeof window === 'undefined' ? defaultSplash : '\u00A0')}
          </button>
        </p>
      )}
      <SiteStatsBadge />
    </div>
  );
}

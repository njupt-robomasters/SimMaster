import React, { useCallback, useEffect, useRef, useState } from 'react';
import { assetManager } from '@/assets';
import type { ArenaId } from '@/contracts';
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
import { formatClearCacheFeedback } from '@/identity';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  ChamferPanel,
  ControlHintStrip,
  DesktopClientActions,
  DesktopMenuUpdateSlot,
  isRunningInsideDesktopApp,
  SegmentedControl,
} from '@/ui/common';
import {
  APP_BUILD_DATE,
  APP_BUILD_VERSION,
  formatCompactBrowserVersion,
} from '@/version';
import {
  preloadIdentityModal,
  preloadSettingsOverlay,
  preloadSoloSetupPanel,
  preloadUnifiedMultiplayerLobby,
} from './menuSubpagePreload';

export interface MainMenuPanelProps {
  /** Direct callback that opens SettingsOverlay with Stage 2 already expanded */
  onOpenSettings?: () => void;
}

interface MainMenuNavItemProps {
  title: string;
  subtitle: string;
  badge?: React.ReactNode;
  dangerHover?: boolean;
  onPreload?: () => void;
  onClick: () => void;
}

function MainMenuNavItem({
  title,
  subtitle,
  badge,
  dangerHover = false,
  onPreload,
  onClick,
}: MainMenuNavItemProps) {
  return (
    <button
      type="button"
      onPointerEnter={onPreload}
      onFocus={onPreload}
      onClick={onClick}
      className={`group relative w-full flex items-center justify-between text-left py-2.5 pr-4 cursor-pointer select-none focus:outline-none transition-all duration-200 ${
        dangerHover
          ? 'focus-visible:ring-1 focus-visible:ring-[#FF5A67]/80'
          : 'focus-visible:ring-1 focus-visible:ring-[#00D4FF]/80'
      }`}
    >
      {/* Subtle hover aura */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-200"
        style={{
          background: dangerHover
            ? 'linear-gradient(90deg, rgba(230, 57, 70, 0.16) 0%, rgba(230, 57, 70, 0.04) 56%, rgba(230, 57, 70, 0) 100%)'
            : 'linear-gradient(90deg, rgba(0, 196, 232, 0.14) 0%, rgba(0, 180, 216, 0.04) 56%, rgba(0, 180, 216, 0) 100%)',
        }}
      />

      {/* Left vertical accent bar */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 w-[2.5px] h-[34px] rounded-[1px] group-hover:w-[3.5px] group-hover:h-[44px] transition-all duration-200 ${
          dangerHover
            ? 'bg-[#5A4249]/80 group-hover:bg-[#FF4D5A] group-hover:shadow-[0_0_12px_rgba(255,77,90,0.72)]'
            : 'bg-[#466280]/80 group-hover:bg-[#00D4FF] group-hover:shadow-[0_0_12px_rgba(0,212,255,0.72)]'
        }`}
      />

      {/* Label + concise subtitle with smooth rightward shift */}
      <span className="relative z-10 min-w-0 flex-1 pl-4 transition-transform duration-200 group-hover:translate-x-1.5">
        <span
          className={`block text-[23px] font-bold leading-snug tracking-[0.04em] transition-colors truncate ${
            dangerHover
              ? 'text-[#B8C6D8] group-hover:text-[#FF6B77]'
              : 'text-[#E6EFF8] group-hover:text-white'
          }`}
        >
          {title}
        </span>
        <span
          className={`block text-[11.5px] tracking-[0.02em] transition-colors mt-0.5 truncate ${
            dangerHover
              ? 'text-[#7389A4] group-hover:text-[#FFB3BA]'
              : 'text-[#7D95B2] group-hover:text-[#B4CCE4]'
          }`}
        >
          {subtitle}
        </span>
      </span>

      {/* Optional count badge + subtle hover chevron */}
      <span className="relative z-10 flex items-center gap-2 shrink-0 pl-2">
        {badge}
        <span
          aria-hidden="true"
          className={`text-[15px] font-bold opacity-0 -translate-x-1.5 group-hover:opacity-95 group-hover:translate-x-0 transition-all duration-200 ${
            dangerHover ? 'text-[#FF5A67]' : 'text-[#00D4FF]'
          }`}
        >
          ▸
        </span>
      </span>
    </button>
  );
}

/**
 * SimMaster Main Menu:
 * Transparent overlay over live 3D arena, left cinematic scrim + stacked borderless hero rail,
 * top-right persistent graphics/audio chrome, bottom-right 4-arena switcher, and bottom keycap strip.
 */
export function MainMenuPanel({ onOpenSettings }: MainMenuPanelProps = {}) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const splashEnabled = isSplashEnabledForLanguage(language);
  const defaultSplash = t('mainMenu.StillBuildingYourRobotRun7').replace(/。$/, '');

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

    void loadSplashSlogans(language, {
      readFallbackText: (relPath) =>
        assetManager.getManifest() ? assetManager.getText(relPath) : Promise.resolve(null),
    }).then((loaded) => {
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
  }, [language, splashEnabled]);

  const handleCycleSplash = useCallback(() => {
    if (!splashEnabled || splashPool.length <= 1) return;
    const next = pickRandomSplash(splashPool, { previous: activeSplash });
    rememberShownSplash(language, next);
    setActiveSplash(next);
  }, [activeSplash, language, splashEnabled, splashPool]);

  const arenaId = useAppStore((s) => s.arenaId);
  const capabilities = useAppStore((s) => s.capabilities);
  const rooms = useAppStore((s) => s.rooms);
  const isDesktopApp = isRunningInsideDesktopApp(capabilities.isElectronShell);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const setScreen = useAppStore((s) => s.setScreen);
  const requestMultiplayerEntry = useAppStore((s) => s.requestMultiplayerEntry);
  const openSystemPreferences = useAppStore((s) => s.openSystemPreferences);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const reloadTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, []);

  const handleConfirmClearAllCaches = async () => {
    setClearingCache(true);
    try {
      const result = await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: false,
      });
      const refreshedSummary = await assetManager.getCacheSummary().catch(() => null);
      useAppStore.getState().setAssetCacheSummary(refreshedSummary);
      const feedback = formatClearCacheFeedback(result, t);
      pushToast(feedback.kind, feedback.message, 3200, 'asset:cache');
      setConfirmClearCache(false);
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
      }
      reloadTimerRef.current = window.setTimeout(() => {
        reloadTimerRef.current = null;
        try {
          window.location.reload();
        } catch {
          // Ignore reload error in non-browser environments
        }
      }, 650);
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '清理缓存失败，请稍后重试'));
      setConfirmClearCache(false);
    } finally {
      setClearingCache(false);
    }
  };

  return (
    <div className="pointer-events-none relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden select-none">
      {/* Top-Right Graphics / FPS / Audio Chrome */}
      <GlobalTopChromeView showRobotPill={false} />

      {/* Left-to-Right Cinematic Scrim keeping right 3D arena crystal clear (zero backdrop-blur) */}
      <div
        aria-hidden="true"
        data-main-menu-scrim
        className="pointer-events-none absolute inset-y-0 left-0 w-[560px] max-w-[82vw]"
        style={{
          background:
            'linear-gradient(90deg, rgba(6, 10, 17, 0.94) 0%, rgba(8, 13, 22, 0.72) 58%, rgba(8, 13, 22, 0) 100%)',
        }}
      />

      {/* Subtle Top Vignette Scrim */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[84px]"
        style={{
          background: 'linear-gradient(180deg, rgba(6, 10, 17, 0.56) 0%, rgba(6, 10, 17, 0) 100%)',
        }}
      />

      {/* Main Content Grid (Hero Rail Left + Live Arena Switcher Bottom-Right) */}
      <div className="relative z-10 flex-1 min-h-0 flex items-stretch justify-between">
        {/* LEFT FLOATING HERO NAVIGATION RAIL */}
        <aside className="pointer-events-auto w-full max-w-[448px] flex flex-col justify-between pl-8 sm:pl-[52px] pr-6 pt-8 sm:pt-[42px] pb-5">
          {/* Top Brand Identity + Slogan */}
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
                      ? 'text-[11.5px] sm:text-[12.5px] tracking-[0.02em]'
                      : 'text-[15.5px] sm:text-[17px] tracking-[0.16em]'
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

          {/* Center Stacked Borderless Navigation */}
          <nav aria-label="Main Menu" className="my-auto py-4 flex flex-col gap-2">
            <MainMenuNavItem
              title={isEn ? 'Start Match' : '开始比赛'}
              subtitle={isEn ? 'Pick arena · Solo or create room' : '选择赛场 · 单机或创建房间'}
              onPreload={() => {
                void preloadSoloSetupPanel();
              }}
              onClick={() => setScreen('solo-setup')}
            />

            <MainMenuNavItem
              title={isEn ? 'Join Match' : '加入比赛'}
              subtitle={isEn ? 'Room list · Room code' : '房间列表 · 房间号直连'}
              badge={
                rooms.length > 0 ? (
                  <span className="px-1.5 py-0.5 text-[10.5px] sm-mono bg-[#00B4D8]/16 border border-[#00B4D8]/45 text-[#8CE7FB]">
                    {rooms.length}
                  </span>
                ) : undefined
              }
              onPreload={() => {
                void preloadUnifiedMultiplayerLobby();
                void preloadIdentityModal();
              }}
              onClick={requestMultiplayerEntry}
            />

            <div
              aria-hidden="true"
              className="h-px my-2 mr-14"
              style={{
                background:
                  'linear-gradient(90deg, rgba(64, 96, 132, 0.65) 0%, rgba(40, 61, 88, 0.35) 60%, rgba(40, 61, 88, 0) 100%)',
              }}
            />

            <MainMenuNavItem
              title={t('mainMenu.Settings')}
              subtitle={isEn ? 'Language · Identity · Cache · Logs' : '语言 · 身份 · 缓存 · 日志'}
              onPreload={() => {
                void preloadSettingsOverlay();
              }}
              onClick={() => {
                if (onOpenSettings) {
                  onOpenSettings();
                } else {
                  setSettingsTab('system');
                  openSystemPreferences('general');
                }
              }}
            />

            {/* Last-position Red-Hover Clear All Caches (hard-protects private key & UID) */}
            {!confirmClearCache ? (
              <MainMenuNavItem
                dangerHover
                title={isEn ? 'Clear Cache' : '清空缓存'}
                subtitle={
                  isDesktopApp
                    ? isEn
                      ? 'Clear local & ray-tracing shader caches and reload, keeps identity key'
                      : '清空本地与光追着色器缓存并刷新，保留身份密钥'
                    : isEn
                      ? 'Clear resource cache & reload, keeps identity key'
                      : '清空资源缓存并刷新，保留身份密钥'
                }
                onClick={() => setConfirmClearCache(true)}
              />
            ) : (
              <div
                className="pl-3.5 pr-3 py-2.5 rounded-[3px] bg-[#1E0D14]/88 border border-[#E63946]/65 space-y-2"
                data-main-menu-clear-cache-confirm
              >
                <div className="text-[11.5px] leading-snug text-[#FFD4D8]">
                  {isDesktopApp
                    ? t('web.cache.confirmPromptDesktop')
                    : isEn
                      ? 'Clear all resource cache & web data and reload? Your identity private key & UID are protected.'
                      : '确认清空全部资源缓存与网页缓存并刷新？不会清除选手身份与 UID。'}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => void handleConfirmClearAllCaches()}
                    data-main-menu-confirm-clear-cache-btn
                    className="px-3 py-1 rounded-[2px] bg-[#E63946] hover:bg-[#F04956] text-[11px] font-bold text-white cursor-pointer disabled:opacity-60"
                  >
                    {clearingCache
                      ? isEn
                        ? 'Clearing…'
                        : '清理中…'
                      : isEn
                        ? 'Confirm Clear & Reload'
                        : '确认清空并刷新'}
                  </button>
                  <button
                    type="button"
                    disabled={clearingCache}
                    onClick={() => setConfirmClearCache(false)}
                    className="px-2.5 py-1 rounded-[2px] bg-[#152235] hover:bg-[#1E304A] border border-[#324B6B] text-[11px] text-[#C4D6E8] cursor-pointer"
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </button>
                </div>
              </div>
            )}

            {/* Web: compact desktop launch / download buttons; Desktop: persistent update & refresh slot */}
            <div className="pt-4 pl-0.5">
              {!isDesktopApp ? (
                <DesktopClientActions size="sm" />
              ) : (
                <DesktopMenuUpdateSlot />
              )}
            </div>
          </nav>

          {/* Bottom-Left Diagnostics Stamp & One-Click Jump to System Settings -> About */}
          <div className="space-y-1 pl-0.5">
            <button
              type="button"
              onPointerEnter={() => {
                void preloadSettingsOverlay();
              }}
              onFocus={() => {
                void preloadSettingsOverlay();
              }}
              onClick={() => openSystemPreferences('about')}
              data-open-about-btn
              title={isEn ? 'Open About & Open-Source Notices' : '查看关于与开源版权声明'}
              className="group flex flex-col items-start gap-1 text-left cursor-pointer focus:outline-none"
            >
              <div
                data-app-version
                className="flex flex-nowrap items-center gap-x-2.5 sm-mono text-[12px] leading-tight text-[#7D95B2] group-hover:text-[#A4BDD8] whitespace-nowrap transition-colors"
              >
                <span>
                  <span className="text-[#6F88A6] mr-1">{isEn ? 'Version' : '软件版本'}</span>
                  <span className="font-semibold text-[#D6E7F7] group-hover:text-white">{APP_BUILD_VERSION}</span>
                </span>
                {APP_BUILD_DATE && (
                  <>
                    <span aria-hidden="true" className="text-[#3C5675]">·</span>
                    <span data-app-build-date>
                      <span className="text-[#6F88A6] mr-1">{isEn ? 'Built' : '编译时间'}</span>
                      <span className="text-[#95ABC6]">{APP_BUILD_DATE}</span>
                    </span>
                  </>
                )}
                {!isDesktopApp && (
                  <>
                    <span aria-hidden="true" className="text-[#3C5675]">·</span>
                    <span data-app-browser>
                      <span className="text-[#6F88A6] mr-1">{isEn ? 'Browser' : '浏览器'}</span>
                      <span className="text-[#8DA6C2]">{formatCompactBrowserVersion()}</span>
                    </span>
                  </>
                )}
              </div>

              <div
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-tight text-[#6C84A0]"
                data-open-source-footer
              >
                <span>
                  {isEn
                    ? 'MIT Code · Arena & Robot Assets CC BY-NC-SA 4.0 (Non-Commercial)'
                    : '代码 MIT · 赛场与战车资产 CC BY-NC-SA 4.0（非商用）'}
                </span>
                <span aria-hidden="true" className="text-[#3C5675]">·</span>
                <span className="text-[#7CE6FC]/90 group-hover:text-[#BDF3FF] group-hover:underline transition-colors">
                  {isEn ? 'About & Open-Source Notices ▸' : '关于与开源声明 ▸'}
                </span>
              </div>
            </button>
          </div>
        </aside>

        {/* BOTTOM-RIGHT: Live 3D Background Arena Switcher */}
        <div className="pointer-events-auto self-end pr-[22px] pb-[18px] hidden sm:block">
          <ChamferPanel
            accent="cyan"
            cutSize={8}
            surfaceColor="rgba(10, 17, 29, 0.80)"
            borderColor="#324B6B"
            bodyClassName="p-1.5"
          >
            <SegmentedControl<ArenaId>
              value={arenaId}
              size="sm"
              className="w-[364px]"
              fullWidth
              options={[
                { value: 'rmuc2027_7v7', label: '7V7' },
                { value: 'rmul2027_3v3', label: '3V3' },
                { value: 'rmul2027_1v1', label: '1V1' },
                { value: 'lab_flat', label: isEn ? 'Flat' : '平地' },
              ]}
              onChange={(nextArena) => setArenaId(nextArena)}
            />
          </ChamferPanel>
        </div>
      </div>

      {/* Persistent Bottom Tactical Keycap Bar */}
      <ControlHintStrip context="menu" />
    </div>
  );
}

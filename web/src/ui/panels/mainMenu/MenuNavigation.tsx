import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { DesktopClientActions, DesktopMenuUpdateSlot } from '@/ui/common';
import type { MainMenuPanelProps } from '../MainMenuPanel';
import {
  preloadIdentityModal,
  preloadSettingsOverlay,
  preloadSoloSetupPanel,
  preloadUnifiedMultiplayerLobby,
} from '../menuSubpagePreload';
import { useMenuCache } from './useMenuCache';

interface MainMenuNavItemProps {
  title: string;
  subtitle: string;
  dangerHover?: boolean;
  onPreload?: () => void;
  onClick: () => void;
}

function MainMenuNavItem({
  title,
  subtitle,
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
      className={`group relative w-full flex items-center justify-between text-left py-2.5 [@media(max-height:680px)]:py-1.5 pr-4 cursor-pointer select-none focus:outline-none transition-all duration-200 ${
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
        className={`pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 w-[2.5px] h-[34px] [@media(max-height:680px)]:h-[26px] rounded-[1px] group-hover:w-[3.5px] group-hover:h-[44px] [@media(max-height:680px)]:group-hover:h-[34px] transition-all duration-200 ${
          dangerHover
            ? 'bg-[#5A4249]/80 group-hover:bg-[#FF4D5A] group-hover:shadow-[0_0_12px_rgba(255,77,90,0.72)]'
            : 'bg-[#466280]/80 group-hover:bg-[#00D4FF] group-hover:shadow-[0_0_12px_rgba(0,212,255,0.72)]'
        }`}
      />

      {/* Label + concise subtitle with smooth rightward shift */}
      <span className="relative z-10 min-w-0 flex-1 pl-4 transition-transform duration-200 group-hover:translate-x-1.5">
        <span data-menu-title
          className={`block text-[23px] [@media(max-height:680px)]:text-[18px] font-bold leading-snug [@media(max-height:680px)]:leading-tight tracking-[0.04em] transition-colors truncate ${
            dangerHover
              ? 'text-[#B8C6D8] group-hover:text-[#FF6B77]'
              : 'text-[#E6EFF8] group-hover:text-white'
          }`}
        >
          {title}
        </span>
        <span
          className={`block text-[11.5px] [@media(max-height:680px)]:text-[11px] leading-snug tracking-[0.02em] transition-colors mt-0.5 [@media(max-height:680px)]:mt-0 whitespace-normal ${
            dangerHover
              ? 'text-[#7389A4] group-hover:text-[#FFB3BA]'
              : 'text-[#7D95B2] group-hover:text-[#B4CCE4]'
          }`}
        >
          {subtitle}
        </span>
      </span>

      {/* Hover chevron */}
      <span className="relative z-10 flex items-center gap-2 shrink-0 pl-2">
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

function CacheMenuAction({ isDesktopApp }: { isDesktopApp: boolean }) {
  const { t } = useI18n();
  const { phase, request, cancel, confirm } = useMenuCache();
  if (phase === 'idle') {
    return (
      <MainMenuNavItem
        dangerHover
        title={t('web.menu.clearCacheTitle')}
        subtitle={t(isDesktopApp ? 'web.menu.clearCacheSubtitleDesktop' : 'web.menu.clearCacheSubtitleWeb')}
        onClick={request}
      />
    );
  }

  const clearingCache = phase === 'clearing';
  return (
    <div
      className="pl-3.5 pr-3 py-2.5 rounded-[3px] bg-[#1E0D14]/88 border border-[#E63946]/65 space-y-2"
      data-main-menu-clear-cache-confirm
    >
      <div className="text-[11.5px] leading-snug text-[#FFD4D8]">
        {t(isDesktopApp ? 'web.cache.confirmPromptDesktop' : 'web.menu.clearCacheConfirmWeb')}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={clearingCache}
          onClick={() => void confirm()}
          data-main-menu-confirm-clear-cache-btn
          className="px-3 py-1 rounded-[2px] bg-[#E63946] hover:bg-[#F04956] text-[11px] font-bold text-white cursor-pointer disabled:opacity-60"
        >
          {t(clearingCache ? 'web.menu.clearingCache' : 'web.menu.confirmClearReload')}
        </button>
        <button
          type="button"
          disabled={clearingCache}
          onClick={cancel}
          className="px-2.5 py-1 rounded-[2px] bg-[#152235] hover:bg-[#1E304A] border border-[#324B6B] text-[11px] text-[#C4D6E8] cursor-pointer"
        >
          {t('web.common.cancel')}
        </button>
      </div>
    </div>
  );
}

interface MenuNavigationProps extends Pick<MainMenuPanelProps, 'onOpenSettings'> {
  isDesktopApp: boolean;
}

export function MenuNavigation({ isDesktopApp, onOpenSettings }: MenuNavigationProps) {
  const { t } = useI18n();
  const setScreen = useAppStore((s) => s.setScreen);
  const enterMultiplayer = useAppStore((s) => s.enterMultiplayer);
  const openSystemPreferences = useAppStore((s) => s.openSystemPreferences);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);

  return (
    <nav aria-label={t('web.menu.navAria')} className="my-auto py-4 flex flex-col gap-2 [@media(max-height:680px)]:py-1.5 [@media(max-height:680px)]:gap-0.5">
      <MainMenuNavItem
        title={t('web.menu.startMatchTitle')}
        subtitle={t('web.menu.startMatchSubtitle')}
        onPreload={() => {
          void preloadSoloSetupPanel();
        }}
        onClick={() => setScreen('solo-setup')}
      />

      <MainMenuNavItem
        title={t('web.menu.joinMatchTitle')}
        subtitle={t('web.menu.joinMatchSubtitle')}
        onPreload={() => {
          void preloadUnifiedMultiplayerLobby();
          void preloadIdentityModal();
        }}
        onClick={enterMultiplayer}
      />

      <div
        aria-hidden="true"
        className="h-px my-2 [@media(max-height:680px)]:my-1 mr-14"
        style={{
          background:
            'linear-gradient(90deg, rgba(64, 96, 132, 0.65) 0%, rgba(40, 61, 88, 0.35) 60%, rgba(40, 61, 88, 0) 100%)',
        }}
      />

      <MainMenuNavItem
        title={t('mainMenu.Settings')}
        subtitle={t('web.menu.settingsSubtitle')}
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

      <CacheMenuAction isDesktopApp={isDesktopApp} />

      <div className="pt-4 [@media(max-height:680px)]:pt-1.5 pl-0.5">
        {isDesktopApp ? <DesktopMenuUpdateSlot /> : <DesktopClientActions size="sm" />}
      </div>
    </nav>
  );
}

import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import './handheldMenus.css';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import { ChamferPanel, ControlHintStrip, isRunningInsideDesktopApp, SegmentedControl } from '@/ui/common';
import { APP_BUILD_DATE, APP_BUILD_VERSION, formatCompactBrowserVersion } from '@/version';
import { MenuBrand } from './mainMenu/MenuBrand';
import { MenuNavigation } from './mainMenu/MenuNavigation';
import { preloadSettingsOverlay } from './menuSubpagePreload';

export interface MainMenuPanelProps {
  /** The host can override the default system settings entry. */
  onOpenSettings?: () => void;
  readSplashText?: (path: string) => Promise<string | null>;
}

function AboutButton({ isDesktopApp }: { isDesktopApp: boolean }) {
  const isEn = useI18n().language === 'en-US';
  const openSystemPreferences = useAppStore((s) => s.openSystemPreferences);
  const preload = () => { void preloadSettingsOverlay(); };
  return (
    <div className="@container shrink-0 min-w-0 max-w-full pl-0.5 [@media(max-height:680px)]:pt-1">
      <button
        type="button"
        onPointerEnter={preload}
        onFocus={preload}
        onClick={() => openSystemPreferences('about')}
        data-open-about-btn
        title={isEn ? 'Open About & Open-Source Notices' : '查看关于与开源版权声明'}
        className="group flex w-full min-w-0 max-w-full flex-col items-start gap-1 text-left cursor-pointer focus-visible:outline-cyan-300"
      >
        <div
          data-app-version
          className="flex w-full min-w-0 flex-nowrap items-center gap-x-1.5 sm-mono text-[11px] leading-tight text-[#7D95B2] group-hover:text-[#A4BDD8] whitespace-nowrap transition-colors"
        >
          <span>
            <span className="text-[#6F88A6] mr-1">{isEn ? 'Version' : '软件版本'}</span>
            <span className="font-semibold text-[#D6E7F7] group-hover:text-white">{APP_BUILD_VERSION}</span>
          </span>
          {APP_BUILD_DATE && (
            <span data-app-build-date className="hidden @[300px]:inline text-[#95ABC6]" title={APP_BUILD_DATE}>
              · {APP_BUILD_DATE.split(' UTC')[0]}
            </span>
          )}
          {!isDesktopApp && (
            <span data-app-browser className={APP_BUILD_VERSION.length <= 13 ? 'hidden @[370px]:inline text-[#8DA6C2]' : 'hidden'}>
              · {formatCompactBrowserVersion()}
            </span>
          )}
        </div>

        <div
          className="flex w-full min-w-0 whitespace-nowrap items-center gap-x-2 text-[11px] leading-tight text-[#6C84A0]"
          data-open-source-footer
        >
          <span className="hidden @[350px]:inline">
            {isEn ? 'Code MIT · Assets CC BY-NC-SA 4.0' : '代码 MIT · 资产 CC BY-NC-SA 4.0'}
          </span>
          <span className="hidden @[305px]:inline @[350px]:hidden">MIT · CC BY-NC-SA 4.0</span>
          <span aria-hidden="true" className="hidden @[305px]:inline text-[#3C5675]">·</span>
          <span className="shrink-0 text-[#7CE6FC]/90 group-hover:text-[#BDF3FF] group-hover:underline transition-colors">
            {isEn ? 'About & Licenses ▸' : '关于与开源声明 ▸'}
          </span>
        </div>
      </button>
    </div>
  );
}

function ArenaSwitcher() {
  const isEn = useI18n().language === 'en-US';
  const arenaId = useAppStore((s) => s.arenaId);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const commands = useAppStore((s) => s.commands);
  return (
    <div data-arena-switcher className="pointer-events-auto self-end pr-[22px] pb-[18px] hidden sm:block">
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
          className="w-[min(364px,42vw)]"
          fullWidth
          options={[
            { value: 'rmuc2027_7v7', label: '7V7' },
            { value: 'rmul2027_3v3', label: '3V3' },
            { value: 'rmul2027_1v1', label: '1V1' },
            { value: 'lab_flat', label: isEn ? 'Flat' : '平地' },
          ]}
          onChange={(nextArena) => {
            setArenaId(nextArena);
            void commands.previewArena?.(nextArena, useAppStore.getState().venueId);
          }}
        />
      </ChamferPanel>
    </div>
  );
}

/** The menu sits directly over the persistent arena preview. */
export function MainMenuPanel({ onOpenSettings, readSplashText }: MainMenuPanelProps = {}) {
  const handheld = useMobileArena();
  const isElectronShell = useAppStore((s) => s.capabilities.isElectronShell);
  const isDesktopApp = isRunningInsideDesktopApp(isElectronShell);

  return (
    <div data-handheld-menu={handheld ? 'home' : undefined} className="pointer-events-none relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden select-none">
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
        <aside className="pointer-events-auto min-w-0 min-h-0 overflow-y-auto sm-scroll w-full max-w-[min(448px,55vw)] flex flex-col justify-between pl-8 sm:pl-[52px] pr-6 pt-8 sm:pt-[42px] pb-5 [@media(max-height:680px)]:pt-4 [@media(max-height:680px)]:pb-3 [@media(max-height:680px)]:pl-8">
          <MenuBrand readSplashText={readSplashText} />
          <MenuNavigation isDesktopApp={isDesktopApp} onOpenSettings={onOpenSettings} />
          <AboutButton isDesktopApp={isDesktopApp} />
        </aside>

        <ArenaSwitcher />
      </div>

      {/* Persistent Bottom Tactical Keycap Bar */}
      <ControlHintStrip context="menu" />
    </div>
  );
}

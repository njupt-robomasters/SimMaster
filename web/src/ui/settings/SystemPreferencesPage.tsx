import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import React, { useCallback, useEffect, useState } from 'react';
import { HardDrive, Info, KeyRound, Radio, Settings } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { useAppStore } from '@/store';
import type { SystemPreferencesTabId } from '@/store/types';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { ControlHintStrip, PageBreadcrumbBar } from '@/ui/common';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import { HandheldSystemActions } from './HandheldSystemActions';
import { SystemAboutTab } from './SystemAboutTab';
import { SystemGeneralAndCacheTab } from './SystemGeneralAndCacheTab';
import { SystemIdentityTab } from './SystemIdentityTab';
import { SystemNetworkAndToolsTab } from './SystemNetworkAndToolsTab';

export type { SystemPreferencesTabId };

export interface SystemPreferencesPageProps {
  onClose: () => void;
  defaultTab?: SystemPreferencesTabId;
  arenaDrawer?: boolean;
}

interface SystemTabSpec {
  id: SystemPreferencesTabId;
  labelKey:
    | 'web.system.tabGeneral'
    | 'web.system.tabIdentity'
    | 'web.system.tabNetwork'
    | 'web.system.tabAbout';
  icon: React.ComponentType<{ className?: string }>;
}

const SYSTEM_TABS: readonly SystemTabSpec[] = [
  { id: 'general', labelKey: 'web.system.tabGeneral', icon: HardDrive },
  { id: 'identity', labelKey: 'web.system.tabIdentity', icon: KeyRound },
  { id: 'network', labelKey: 'web.system.tabNetwork', icon: Radio },
  { id: 'about', labelKey: 'web.system.tabAbout', icon: Info },
];

/** Shared settings tabs, with a phone layout independent of the desktop HUD scale. */
export function SystemPreferencesPage({
  onClose,
  defaultTab, arenaDrawer = false,
}: SystemPreferencesPageProps) {
  const phone = useMobileArena();
  const handheld = arenaDrawer || phone;
  const { t } = useI18n();
  const identity = useAppStore((s) => s.identity);
  const relays = useAppStore((s) => s.relays);
  const storeSystemTab = useAppStore((s) => s.systemPreferencesTab);
  const setStoreSystemTab = useAppStore((s) => s.setSystemPreferencesTab);
  const pushToast = useAppStore((s) => s.pushToast);

  const [activeTab, setActiveTab] = useState<SystemPreferencesTabId>(
    defaultTab ?? storeSystemTab ?? 'general',
  );

  useEffect(() => {
    if (defaultTab === undefined && storeSystemTab) {
      setActiveTab(storeSystemTab);
    }
  }, [defaultTab, storeSystemTab]);

  const handleSelectTab = (tabId: SystemPreferencesTabId) => {
    setActiveTab(tabId);
    if (defaultTab === undefined) {
      setStoreSystemTab(tabId);
    }
  };

  const enabledRelaysCount = relays.filter((r) => r.enabled).length;

  const handleCopyText = useCallback(
    async (text: string, toastMsg: string) => {
      try {
        await copyTextToClipboard(text);
        pushToast('success', toastMsg);
        return true;
      } catch {
        pushToast('error', t('web.common.clipboardUnavailable'));
        return false;
      }
    },
    [pushToast, t],
  );

  const tabs = (
    <>
      <div
        role="tablist"
        aria-label={t('web.system.tabsAria')}
        data-system-prefs-tabs
        className="shrink-0 flex flex-wrap items-center gap-2 mb-4 pb-2.5 border-b border-[#334964]/80"
      >
        {SYSTEM_TABS.map((tab) => {
          const active = activeTab === tab.id;
          const Icon = tab.icon;
          const badgeText =
            tab.id === 'identity'
              ? identity
                ? <PlayerNameUidPopover embedded uid={identity.publicPlayerId} className="max-w-28 truncate">{identity.displayName}</PlayerNameUidPopover>
                : t('web.system.identityUncreated')
              : tab.id === 'network'
                ? t('web.system.signalingNodesBadge', enabledRelaysCount)
                : null;

          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-system-tab={tab.id}
              onClick={() => handleSelectTab(tab.id)}
              className={`relative inline-flex items-center h-[36px] gap-2 px-4 rounded-[3px] border text-[13px] font-semibold transition-all cursor-pointer ${
                active
                  ? 'bg-[#0B121F] border-[#00B4D8] text-[#F4FAFF] shadow-[0_0_16px_rgba(0,180,216,0.22)]'
                  : 'bg-[#0B121F]/60 border-[#334964]/80 text-[#9BB0C9] hover:border-[#38C8E8]/60 hover:text-[#E2EFFB]'
              }`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-gradient-to-r from-[#00B4D8] via-[#38C8E8] to-[#00B4D8]"
                />
              )}
              <Icon
                className={`w-3.5 h-3.5 shrink-0 ${
                  active ? 'text-[#38C8E8]' : 'text-[#6F8AA8]'
                }`}
              />
              <span className="leading-none">{t(tab.labelKey)}</span>
              {!handheld && badgeText && (
                <span
                  className={`inline-flex items-center h-[18px] px-1.5 rounded-[2px] font-mono text-[10px] leading-none border ${
                    active
                      ? 'bg-[#00B4D8]/16 border-[#00B4D8]/50 text-[#7CE6FC]'
                      : tab.id === 'identity' && identity
                        ? 'bg-[#00B4D8]/10 border-[#00B4D8]/35 text-[#7CE6FC]/85'
                        : 'bg-[#101C2D] border-[#29405B] text-[#7F97B4]'
                  }`}
                >
                  {badgeText}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {activeTab === 'general' && <SystemGeneralAndCacheTab onCopyText={handleCopyText} />}
        {activeTab === 'identity' && <SystemIdentityTab onCopyText={handleCopyText} />}
        {activeTab === 'network' && <SystemNetworkAndToolsTab />}
        {activeTab === 'about' && <SystemAboutTab />}
      </div>
    </>
  );

  if (handheld) return (
    <HandheldFrame panel="system" icon={Settings} title={t('mainMenu.Settings')} onClose={onClose}
      actions={<HandheldSystemActions arena={arenaDrawer} onClose={onClose} />}>
      <div className="flex min-h-0 flex-1 flex-col" data-system-preferences-page data-settings-overlay>
        {tabs}
      </div>
    </HandheldFrame>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-between text-[#F0F4F8] overflow-hidden select-none backdrop-blur-md"
      style={{
        background:
          'linear-gradient(100deg, rgba(6, 10, 17, 0.92) 0%, rgba(11, 18, 31, 0.88) 54%, rgba(6, 10, 17, 0.92) 100%)',
      }}
      data-system-preferences-page
      data-settings-overlay
    >
      <GlobalTopChromeView showRobotPill={false} />

      <div className="flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-6 pb-4 max-w-[1200px] w-full mx-auto">
        <PageBreadcrumbBar
          pageTitle={t('mainMenu.Settings')}
          showBackButton
          onBack={onClose}
          className="mb-3.5 shrink-0"
        />

        {tabs}
      </div>

      <ControlHintStrip context="system" onOpenMenu={onClose} />
    </div>
  );
}

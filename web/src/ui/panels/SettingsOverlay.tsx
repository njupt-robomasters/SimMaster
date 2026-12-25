import React, { useEffect, useState } from 'react';
import type { KeyBindingsConfig } from '@/contracts';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, PlayerSettingsPanelView, SM_THEME, TacticalActionBtn } from '@/ui/arena';
import { PauseMenuRail } from '@/ui/settings/PauseMenuRail';
import { SettingsAudioTab } from '@/ui/settings/SettingsAudioTab';
import { SettingsGraphicsTab } from '@/ui/settings/SettingsGraphicsTab';
import { KEYBIND_LABELS, SettingsSystemTab } from '@/ui/settings/SettingsSystemTab';

export type NativeSettingsTab = 'graphics' | 'audio' | 'system';

export interface SettingsOverlayProps {
  /** Optional controlled open flag; defaults to `useAppStore(s => s.openOverlays.settings)` */
  isOpen?: boolean;
  /** Optional close handler; defaults to `useAppStore(s => s.closeOverlay('settings'))` */
  onClose?: () => void;
  /** Start expanded directly into Stage 2 (used by main menu & quick settings shortcut) */
  defaultExpanded?: boolean;
  /** Optional initial detail tab override ('graphics' | 'audio' | 'system') */
  defaultTab?: NativeSettingsTab;
  /** Optional external P-key PlayerSettings trigger */
  onOpenPlayerSettings?: () => void;
}

const SETTINGS_TABS: ReadonlyArray<readonly [NativeSettingsTab, string]> = [
  ['graphics', '画质'],
  ['audio', '音频'],
  ['system', '系统'],
];

/**
 * Two-Stage ESC Overlay Facade:
 * - Stage 1: 278px `PauseMenuRail`
 * - Stage 2: 812px 3-tab settings pane (`SettingsGraphicsTab` / `SettingsAudioTab` / `SettingsSystemTab`)
 */
export function SettingsOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
  defaultExpanded = false,
  defaultTab,
  onOpenPlayerSettings,
}: SettingsOverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.settings);
  const storeSettingsTab = useAppStore((s) => s.settingsTab);
  const screen = useAppStore((s) => s.screen);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const commands = useAppStore((s) => s.commands);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const pushToast = useAppStore((s) => s.pushToast);

  const isOpen = controlledOpen ?? storeOpen;
  const handleClose = () => {
    if (controlledClose) controlledClose();
    else closeOverlay('settings');
  };

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [activeTab, setActiveTab] = useState<NativeSettingsTab>(() => {
    if (defaultTab) return defaultTab;
    return storeSettingsTab === 'system' || storeSettingsTab === 'controls' ? 'system' : 'graphics';
  });
  const [playerModalOpen, setPlayerModalOpen] = useState(false);
  const [capturingKey, setCapturingKey] = useState<keyof KeyBindingsConfig | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setExpanded(defaultExpanded);
    if (defaultTab) {
      setActiveTab(defaultTab);
    } else if (storeSettingsTab === 'system' || storeSettingsTab === 'controls') {
      setActiveTab('system');
    } else if (storeSettingsTab === 'graphics') {
      setActiveTab('graphics');
    }
  }, [isOpen, defaultExpanded, defaultTab, storeSettingsTab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (capturingKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        if (e.key === 'Escape') {
          setCapturingKey(null);
          return;
        }
        const { swappedWith } = setKeyBinding(capturingKey, e.code);
        if (swappedWith) {
          pushToast('info', `已与「${KEYBIND_LABELS[swappedWith] ?? swappedWith}」交换键位`);
        }
        setCapturingKey(null);
        return;
      }
      if (e.key === 'Escape' && !playerModalOpen) {
        e.preventDefault();
        if (controlledClose) controlledClose();
        else closeOverlay('settings');
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, capturingKey, playerModalOpen, controlledClose, closeOverlay, setKeyBinding, pushToast]);

  if (!isOpen) {
    return playerModalOpen ? (
      <PlayerSettingsPanelView isOpen={playerModalOpen} onClose={() => setPlayerModalOpen(false)} />
    ) : null;
  }

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-[#05080E]/80 backdrop-blur-sm select-none"
        role="dialog"
        aria-modal="true"
        aria-label="系统菜单与设置"
        data-settings-overlay
      >
        <ArenaChamferFrame
          cutSize={14}
          accentEdge="top"
          accentColor={SM_THEME.blue}
          showBrackets
          surfaceColor="rgba(13, 21, 35, 0.94)"
          borderColor="#3D597A"
          className="max-w-[96vw] max-h-[90vh] flex overflow-hidden"
        >
          <PauseMenuRail
            screen={screen}
            expanded={expanded}
            onToggleExpanded={() => setExpanded((v) => !v)}
            onOpenPlayerSettings={() => {
              if (onOpenPlayerSettings) {
                handleClose();
                onOpenPlayerSettings();
              } else {
                setPlayerModalOpen(true);
              }
            }}
            onLeaveToMenu={() => {
              handleClose();
              void commands.leaveToMenu?.();
            }}
            onClose={handleClose}
          />

          {expanded && (
            <div
              className="w-[812px] max-w-[calc(96vw-278px)] h-[min(672px,calc(100vh-36px))] max-h-[94vh] border-l border-[#263A52] p-5 flex flex-col min-w-0"
              data-settings-detail-pane
            >
              <div className="flex items-center justify-between gap-3 pb-3.5 shrink-0">
                <div className="flex items-center gap-1.5">
                  {SETTINGS_TABS.map(([id, label]) => (
                    <TacticalActionBtn
                      key={id}
                      variant="ghost"
                      active={activeTab === id}
                      className="min-w-[98px] py-1.5"
                      onClick={() => setActiveTab(id)}
                    >
                      {label}
                    </TacticalActionBtn>
                  ))}
                </div>
                <TacticalActionBtn
                  variant="ghost"
                  className="min-w-[68px] py-1.5"
                  onClick={handleClose}
                >
                  关闭
                </TacticalActionBtn>
              </div>

              <div className="flex-1 overflow-y-auto pr-2 space-y-3 text-xs">
                {activeTab === 'graphics' && <SettingsGraphicsTab />}
                {activeTab === 'audio' && <SettingsAudioTab />}
                {activeTab === 'system' && (
                  <SettingsSystemTab
                    capturingKey={capturingKey}
                    onToggleCaptureKey={(action) =>
                      setCapturingKey((cur) => (cur === action ? null : action))
                    }
                    onCloseSettings={handleClose}
                  />
                )}
              </div>
            </div>
          )}
        </ArenaChamferFrame>
      </div>

      <PlayerSettingsPanelView
        isOpen={playerModalOpen}
        onClose={() => setPlayerModalOpen(false)}
      />
    </>
  );
}

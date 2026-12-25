import React, { useEffect, useState } from 'react';
import {
  Camera,
  Check,
  Copy,
  Download,
  Eye,
  Gamepad2,
  KeyRound,
  Plus,
  RotateCcw,
  Trash2,
  Volume2,
  VolumeX,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { AssetCacheInspector } from './AssetCacheInspector';
import {
  DEFAULT_KEY_BINDINGS,
  DEFAULT_RENDER_QUALITY,
  type GpuPreference,
  type IspProfile,
  type KeyBindingsConfig,
  type LogLevel,
  type QualityPreset,
  type RenderBackendId,
  type RobotCncFinish,
  type RobotPlateFinish,
  type TurnConfig,
  type VenueId,
} from '@/contracts';
import { audioManager } from '@/audio';
import type { LanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';
import {
  CapabilityGateBadge,
  triggerDesktopDownload,
  triggerLocalEngineWakeup,
} from '@/ui/common';
import {
  ArenaChamferFrame,
  DualSegmentUsageBar,
  NativeSegmentedSelector,
  PlayerSettingsPanelView,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena';

export interface SettingsOverlayProps {
  /** Optional controlled open flag; defaults to `useAppStore(s => s.openOverlays.settings)` */
  isOpen?: boolean;
  /** Optional close handler; defaults to `useAppStore(s => s.closeOverlay('settings'))` */
  onClose?: () => void;
  /** Start expanded directly into Stage 2 (useful for tests or direct settings shortcut) */
  defaultExpanded?: boolean;
  /** Optional initial detail tab override ('graphics' | 'audio' | 'system') */
  defaultTab?: NativeSettingsTab;
  /** Optional external P-key PlayerSettings trigger */
  onOpenPlayerSettings?: () => void;
}

type NativeSettingsTab = 'graphics' | 'audio' | 'system';

const KEYBIND_LABELS: Record<string, string> = {
  moveForward: '前进',
  moveBackward: '后退',
  moveLeft: '左移',
  moveRight: '右移',
  spinTop: '小陀螺',
  jump: '跳跃',
  crouchFold: '折叠 / 下蹲',
  superCap: '超级电容',
  powerRuneInteract: '能量机关交互',
  quickBuyAmmo: '补给弹丸',
  quickBuyHp: '远程回血',
  quickRespawn: '快速复活',
  uprightRobot: '一键扶正',
  toggleCursor: '切换光标',
  openSettings: '菜单 / 设置',
  openOscilloscope: '示波器',
  openVt13: 'VT13 遥控器',
};

const KEYBIND_ACTIONS: Array<keyof KeyBindingsConfig> = Object.keys(
  DEFAULT_KEY_BINDINGS
) as Array<keyof KeyBindingsConfig>;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Exact 1:1 Two-Stage ESC Overlay matching native `07-native-settings-graphics.png`
 * & `10-native-settings-expanded-0..3.png`:
 * - Stage 1: 278px Pause Rail (`继续仿真`, `战车与席位 (P)`, `系统设置 ▸`, `实时示波器`, `VT13 遥控器`, `返回主菜单`)
 * - Stage 2: 812px 3-tab panel (`画质` / `音频` / `系统`) with Plate/CNC finish pickers, foldable detail presets,
 *   4× `DualSegmentUsageBar`, and cleanly tucked Web extensions.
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
  const openOverlay = useAppStore((s) => s.openOverlay);

  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);

  const capabilities = useAppStore((s) => s.capabilities);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const renderStats = useAppStore((s) => s.renderStats);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const venueId = useAppStore((s) => s.venueId);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const audioConfig = useAppStore((s) => s.audioConfig);
  const logLevel = useAppStore((s) => s.logLevel);
  const logStats = useAppStore((s) => s.logStats);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);
  const identity = useAppStore((s) => s.identity);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const relays = useAppStore((s) => s.relays);
  const turnConfig = useAppStore((s) => s.turnConfig);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const setRenderQuality = useAppStore((s) => s.setRenderQuality);
  const patchMainImaging = useAppStore((s) => s.patchMainImaging);
  const patchAimbotImaging = useAppStore((s) => s.patchAimbotImaging);
  const togglePreviewAimbotCamera = useAppStore((s) => s.togglePreviewAimbotCamera);
  const setActiveRenderBackendId = useAppStore((s) => s.setActiveRenderBackendId);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);
  const setLogLevel = useAppStore((s) => s.setLogLevel);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const patchTurnConfig = useAppStore((s) => s.patchTurnConfig);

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

  // Foldable graphics detail sections
  const [qualityDetailsOpen, setQualityDetailsOpen] = useState(false);
  const [rtDetailsOpen, setRtDetailsOpen] = useState(false);
  const [imagingDetailsOpen, setImagingDetailsOpen] = useState(false);

  // Audio channel local refinements
  const [refereeVoiceVolume, setRefereeVoiceVolume] = useState(0.8);
  const [sfxMuted, setSfxMuted] = useState(false);
  const [bgmMuted, setBgmMuted] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(false);

  // System tab local state
  const [capturingKey, setCapturingKey] = useState<keyof KeyBindingsConfig | null>(null);
  const [exportingLogs, setExportingLogs] = useState(false);
  const [clearingAllCaches, setClearingAllCaches] = useState(false);
  const [relaySectionOpen, setRelaySectionOpen] = useState(false);
  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('nostr');
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [copiedId, setCopiedId] = useState(false);

  // Sync store tab hint and expansion mode when opened externally
  useEffect(() => {
    if (!isOpen) return;
    setExpanded(defaultExpanded);
    if (storeSettingsTab === 'system' || storeSettingsTab === 'controls') {
      setActiveTab('system');
    } else if (storeSettingsTab === 'graphics') {
      setActiveTab('graphics');
    }
  }, [isOpen, defaultExpanded, storeSettingsTab]);

  // ESC handling (or key capture when rebinding) — stop propagation so InputAdapter never double-toggles settings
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

  const fpsTarget = renderQuality.maxFps > 0 ? renderQuality.maxFps : 120;
  const fpsNow = renderStats.fps > 0 ? renderStats.fps : 60;
  const frameTimeMs = renderStats.frameTimeMs > 0 ? renderStats.frameTimeMs : 1000 / Math.max(1, fpsNow);
  const fpsRatio = Math.min(1, fpsNow / Math.max(30, fpsTarget));
  const frameBudgetMs = 1000 / Math.max(30, fpsTarget);
  const frameTimeRatio = Math.min(1, frameTimeMs / (frameBudgetMs * 1.5));
  const drawCallsRatio = Math.min(1, renderStats.drawCalls / 500);
  const trianglesRatio = Math.min(1, renderStats.triangles / 350000);
  const cacheBytes = assetCacheSummary?.totalCachedBytes ?? 0;
  const cacheTotalBytes = Math.max(
    1,
    assetCacheSummary?.bundles.reduce((acc, b) => acc + b.totalBytes, 0) ?? 120 * 1024 * 1024
  );
  const cacheRatio = Math.min(1, cacheBytes / cacheTotalBytes);

  const applyQualityPreset = (preset: QualityPreset) => {
    const map: Record<QualityPreset, Partial<typeof renderQuality>> = {
      low: { preset, renderScale: 0.75, shadows: false, bloom: false, msaa: false, planarReflections: false },
      medium: { preset, renderScale: 0.9, shadows: true, bloom: true, msaa: false, planarReflections: false },
      high: { preset, renderScale: 1.0, shadows: true, bloom: true, msaa: true, planarReflections: true },
      ultra: { preset, renderScale: 1.25, shadows: true, bloom: true, msaa: true, planarReflections: true },
    };
    patchRenderQuality(map[preset]);
  };

  const handleExportZip = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExportingLogs(false);
    }
  };

  const handleClearAllWebCachesAndReload = async () => {
    setClearingAllCaches(true);
    try {
      await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: true,
      });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
      setClearingAllCaches(false);
    }
  };

  const handleCopyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(true);
      pushToast('success', msg);
      window.setTimeout(() => setCopiedId(false), 1500);
    } catch {
      pushToast('info', text);
    }
  };

  const handlePlayTestSfx = (label: string) => {
    audioManager.playSfx('ui-confirm');
    pushToast('info', `已播放测试音频：${label}`);
  };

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
          {/* STAGE 1: Left-Anchored 278px Compact Pause Rail */}
          <aside
            className="w-[278px] shrink-0 bg-[#090F19]/95 p-5 flex flex-col justify-between gap-4"
            data-settings-pause-rail
          >
            <div className="space-y-4">
              <div className="text-[10.5px] font-bold tracking-[2.2px] text-[#00B4D8]">
                按 ESC 返回
              </div>

              <div className="flex flex-col gap-2.5">
                {screen === 'arena' && (
                  <TacticalActionBtn
                    variant="ghost"
                    className="w-full justify-center py-2.5"
                    onClick={() => {
                      if (onOpenPlayerSettings) {
                        handleClose();
                        onOpenPlayerSettings();
                      } else {
                        setPlayerModalOpen(true);
                      }
                    }}
                  >
                    战车与席位 (P)
                  </TacticalActionBtn>
                )}

                <TacticalActionBtn
                  variant="ghost"
                  active={expanded}
                  className="w-full justify-center py-2.5"
                  onClick={() => setExpanded((v) => !v)}
                  data-settings-expand-btn
                >
                  <span>{expanded ? '系统设置 ▾' : '系统设置 ▸'}</span>
                </TacticalActionBtn>
              </div>
            </div>

            {screen === 'arena' ? (
              <TacticalActionBtn
                variant="danger"
                className="w-full justify-center py-2.5"
                onClick={() => {
                  handleClose();
                  void commands.leaveToMenu?.();
                }}
              >
                返回主菜单
              </TacticalActionBtn>
            ) : (
              <TacticalActionBtn
                variant="ghost"
                className="w-full justify-center py-2.5"
                onClick={handleClose}
              >
                关闭
              </TacticalActionBtn>
            )}
          </aside>

          {/* STAGE 2: Expandable 812px 3-Tab Settings Panel */}
          {expanded && (
            <div
              className="w-[812px] max-w-[calc(96vw-278px)] h-[min(672px,calc(100vh-36px))] max-h-[94vh] border-l border-[#263A52] p-5 flex flex-col min-w-0"
              data-settings-detail-pane
            >
              {/* Top 3 Native Tabs + Close */}
              <div className="flex items-center justify-between gap-3 pb-3.5 shrink-0">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ['graphics', '画质'],
                      ['audio', '音频'],
                      ['system', '系统'],
                    ] as const
                  ).map(([id, label]) => (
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

              {/* Scrollable Tab Body */}
              <div className="flex-1 overflow-y-auto pr-2 space-y-3 text-xs">
                {/* ================= TAB 0: 画质 ================= */}
                {activeTab === 'graphics' && (
                  <>
                    {/* Header + Pure-Text Live Telemetry */}
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] font-semibold text-[#EEF4FC]">
                        基础显示与性能
                      </span>
                      <div className="flex items-center gap-2 rounded-[3px] border border-[#344C68] bg-[#101C2B]/85 px-2.5 py-1 font-mono text-[11px]">
                        <span className="font-bold text-[#36D97C]">
                          {Math.round(fpsNow)} FPS
                        </span>
                        <span className="text-[#58708C]">·</span>
                        <span className="font-semibold text-[#F4C461]">
                          {renderStats.backendBadge || 'WebGPU'}
                        </span>
                        <span className="text-[#58708C]">·</span>
                        <span className="font-semibold text-[#7CE6FC]">
                          {frameTimeMs.toFixed(1)} ms
                        </span>
                      </div>
                    </div>

                    {/* Card 1: Venue, Backend, GPU, FPS, VSync */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.blue}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">体育馆</span>
                        <NativeSegmentedSelector<VenueId>
                          height={30}
                          value={venueId}
                          options={[
                            { value: 'default_studio', label: '默认体育馆' },
                            { value: 'none', label: '无体育馆' },
                          ]}
                          onChange={setVenueId}
                        />
                      </div>

                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">渲染后端</span>
                        <NativeSegmentedSelector<RenderBackendId>
                          height={30}
                          value={activeRenderBackendId}
                          options={[
                            {
                              value: 'three-webgpu',
                              label: 'Three.js WebGPU',
                              badge: capabilities.hasWebGpu ? 'GPU' : '回退',
                              disabled: !capabilities.availableRenderBackends.includes('three-webgpu'),
                            },
                            {
                              value: 'three-webgl2',
                              label: 'Three.js WebGL2',
                              disabled: !capabilities.availableRenderBackends.includes('three-webgl2'),
                            },
                            {
                              value: 'simrender-shm',
                              label: 'SimRender',
                              badge: 'SHM',
                              disabled: !capabilities.canUseNativeSimRender,
                            },
                          ]}
                          onChange={setActiveRenderBackendId}
                        />
                      </div>

                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">渲染设备</span>
                        {capabilities.isElectronShell && availableGpus.length > 0 ? (
                          <select
                            value={renderQuality.selectedAdapterId ?? ''}
                            onChange={(e) =>
                              patchRenderQuality({ selectedAdapterId: e.target.value || null })
                            }
                            className="h-[32px] px-2.5 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11.5px] text-[#F1F6FC]"
                          >
                            <option value="">自动选择 GPU</option>
                            {availableGpus.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.name} ({g.vendor})
                              </option>
                            ))}
                          </select>
                        ) : (
                          <NativeSegmentedSelector<GpuPreference>
                            height={30}
                            value={renderQuality.gpuPreference}
                            options={[
                              { value: 'auto', label: '自动' },
                              { value: 'high-performance', label: '独显优先' },
                              { value: 'low-power', label: '核显优先' },
                            ]}
                            onChange={(gpuPreference) => patchRenderQuality({ gpuPreference })}
                          />
                        )}
                      </div>

                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">帧率上限</span>
                        <NativeSegmentedSelector<number>
                          height={30}
                          value={renderQuality.maxFps}
                          options={[
                            { value: 30, label: '30' },
                            { value: 60, label: '60' },
                            { value: 120, label: '120' },
                            { value: 0, label: '不限' },
                          ]}
                          onChange={(maxFps) => patchRenderQuality({ maxFps })}
                        />
                      </div>
                    </ArenaChamferFrame>

                    {/* Card 2: Plate & CNC Material Finish Pickers (exact match to 10-native-settings-expanded-0) */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.blue}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">战车板材</span>
                        <NativeSegmentedSelector<RobotPlateFinish>
                          height={30}
                          value={renderQuality.plateFinish ?? 'carbon'}
                          options={[
                            { value: 'carbon', label: '黑 3K 碳纤维' },
                            { value: 'matte', label: '黑色玻纤' },
                            { value: 'green', label: '绿色 FR-4' },
                            { value: 'amber', label: '黄色 3240' },
                          ]}
                          onChange={(plateFinish) => patchRenderQuality({ plateFinish })}
                        />
                      </div>

                      <div className="grid grid-cols-[112px_1fr] items-center gap-2">
                        <span className="text-[#B4C6DA]">战车 CNC 件</span>
                        <NativeSegmentedSelector<RobotCncFinish>
                          height={30}
                          value={renderQuality.cncFinish ?? 'anodized'}
                          options={[
                            { value: 'anodized', label: '黑色阳极氧化' },
                            { value: 'raw', label: '本色拉丝铝' },
                          ]}
                          onChange={(cncFinish) => patchRenderQuality({ cncFinish })}
                        />
                      </div>
                    </ArenaChamferFrame>

                    {/* Card 3: Quality Preset + Foldable Details */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.greenBright}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-bold text-[#F1F6FC]">画质预设</span>
                        <button
                          type="button"
                          onClick={() => setQualityDetailsOpen((v) => !v)}
                          className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
                        >
                          {qualityDetailsOpen ? '▾ 画质细节' : '▸ 画质细节'}
                        </button>
                      </div>
                      <NativeSegmentedSelector<QualityPreset>
                        height={32}
                        accentColor={SM_THEME.greenBright}
                        value={renderQuality.preset}
                        options={[
                          { value: 'low', label: '低' },
                          { value: 'medium', label: '中' },
                          { value: 'high', label: '高' },
                          { value: 'ultra', label: '极致' },
                        ]}
                        onChange={applyQualityPreset}
                      />
                      {qualityDetailsOpen && (
                        <div className="pt-2 space-y-2 border-t border-[#243852]">
                          <label className="block space-y-1">
                            <div className="flex justify-between text-[#B4C6DA]">
                              <span>渲染缩放比例</span>
                              <span className="font-mono text-[#7CE6FC]">
                                {Math.round(renderQuality.renderScale * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0.5}
                              max={1.5}
                              step={0.05}
                              value={renderQuality.renderScale}
                              onChange={(e) =>
                                patchRenderQuality({ renderScale: Number(e.target.value) })
                              }
                              className="w-full accent-[#00B4D8]"
                            />
                          </label>
                          <div className="grid grid-cols-2 gap-x-6">
                            <TacticalToggleSwitch
                              title="实时阴影"
                              compact
                              checked={renderQuality.shadows}
                              onChange={(shadows) => patchRenderQuality({ shadows })}
                            />
                            <TacticalToggleSwitch
                              title="多重采样 MSAA"
                              compact
                              checked={renderQuality.msaa}
                              onChange={(msaa) => patchRenderQuality({ msaa })}
                            />
                            <TacticalToggleSwitch
                              title="泛光 Bloom"
                              compact
                              checked={renderQuality.bloom}
                              onChange={(bloom) => patchRenderQuality({ bloom })}
                            />
                            <TacticalToggleSwitch
                              title="平面反射"
                              compact
                              checked={renderQuality.planarReflections}
                              onChange={(planarReflections) =>
                                patchRenderQuality({ planarReflections })
                              }
                            />
                            <TacticalToggleSwitch
                              title="头顶血条"
                              compact
                              checked={renderQuality.showOverheadHealthBars}
                              onChange={(showOverheadHealthBars) =>
                                patchRenderQuality({ showOverheadHealthBars })
                              }
                            />
                          </div>
                        </div>
                      )}
                    </ArenaChamferFrame>

                    {/* Card 4: Ray Tracing + Foldable Details */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.amber}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-bold text-[#F1F6FC]">光线追踪</span>
                        <button
                          type="button"
                          onClick={() => setRtDetailsOpen((v) => !v)}
                          className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
                        >
                          {rtDetailsOpen ? '▾ 光追细节' : '▸ 光追细节'}
                        </button>
                      </div>
                      <NativeSegmentedSelector<string>
                        height={32}
                        accentColor={SM_THEME.amber}
                        value={
                          renderQuality.rayTracing
                            ? 'hw'
                            : renderQuality.planarReflections
                              ? 'sim'
                              : 'off'
                        }
                        options={[
                          { value: 'off', label: '关闭' },
                          { value: 'sim', label: '模拟光追' },
                          {
                            value: 'hw',
                            label: '硬件光追',
                            disabled: !capabilities.canUseNativeSimRender,
                          },
                        ]}
                        onChange={(v) => {
                          if (v === 'off') patchRenderQuality({ rayTracing: false, planarReflections: false });
                          if (v === 'sim') patchRenderQuality({ rayTracing: false, planarReflections: true });
                          if (v === 'hw') patchRenderQuality({ rayTracing: true, planarReflections: true });
                        }}
                      />
                      {rtDetailsOpen && (
                        <div className="pt-2 border-t border-[#243852] text-[11px] text-[#95ABC6]">
                          当前模式：{renderQuality.rayTracing ? '硬件光追 (SimRender)' : renderQuality.planarReflections ? 'PBR + 平面反射' : '标准光栅化'}
                        </div>
                      )}
                    </ArenaChamferFrame>

                    {/* Card 5: Imaging Presets + Independent Main/Aimbot Exposure + Preview Toggle */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor="#38C8E8"
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[13px] font-bold text-[#F1F6FC]">成像预设与自瞄曝光</span>
                        <div className="flex items-center gap-2">
                          <TacticalActionBtn
                            variant={renderQuality.previewAimbotCamera ? 'amber' : 'primary'}
                            className="py-1 px-2.5 text-[11px]"
                            onClick={togglePreviewAimbotCamera}
                          >
                            {renderQuality.previewAimbotCamera ? (
                              <Eye className="w-3 h-3" />
                            ) : (
                              <Camera className="w-3 h-3" />
                            )}
                            <span>
                              {renderQuality.previewAimbotCamera
                                ? '退出自瞄预览'
                                : '预览自瞄画面（海康视角）'}
                            </span>
                          </TacticalActionBtn>
                          <button
                            type="button"
                            onClick={() => setImagingDetailsOpen((v) => !v)}
                            className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
                          >
                            {imagingDetailsOpen ? '▾ 成像细节' : '▸ 成像细节'}
                          </button>
                        </div>
                      </div>

                      <NativeSegmentedSelector<IspProfile>
                        height={32}
                        accentColor="#38C8E8"
                        value={renderQuality.mainImaging.ispProfile}
                        options={[
                          { value: 'clean', label: '官方直播' },
                          { value: 'fpv-link', label: 'RoboMaster 图传' },
                          { value: 'hikvision-low-exp', label: '海康低曝光' },
                        ]}
                        onChange={(ispProfile) => patchMainImaging({ ispProfile })}
                      />

                      {imagingDetailsOpen && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-[#243852]">
                          <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2">
                            <div className="text-[11px] font-semibold text-[#7CE6FC]">主画面曝光</div>
                            <label className="block space-y-0.5">
                              <div className="flex justify-between text-[11px] text-[#B4C6DA]">
                                <span>曝光 EV</span>
                                <span className="font-mono text-[#7CE6FC]">
                                  {renderQuality.mainImaging.exposureEv.toFixed(1)} EV
                                </span>
                              </div>
                              <input
                                type="range"
                                min={-6}
                                max={3}
                                step={0.1}
                                value={renderQuality.mainImaging.exposureEv}
                                onChange={(e) =>
                                  patchMainImaging({ exposureEv: Number(e.target.value) })
                                }
                                className="w-full accent-[#00B4D8]"
                              />
                            </label>
                            <label className="block space-y-0.5">
                              <div className="flex justify-between text-[11px] text-[#B4C6DA]">
                                <span>对比度</span>
                                <span className="font-mono text-[#7CE6FC]">
                                  {renderQuality.mainImaging.contrast.toFixed(2)}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0.5}
                                max={2}
                                step={0.02}
                                value={renderQuality.mainImaging.contrast}
                                onChange={(e) =>
                                  patchMainImaging({ contrast: Number(e.target.value) })
                                }
                                className="w-full accent-[#00B4D8]"
                              />
                            </label>
                          </div>

                          <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2">
                            <div className="text-[11px] font-semibold text-[#F4C461]">
                              自瞄工业相机独立曝光
                            </div>
                            <label className="block space-y-0.5">
                              <div className="flex justify-between text-[11px] text-[#B4C6DA]">
                                <span>自瞄低曝光 EV</span>
                                <span className="font-mono text-[#F4C461]">
                                  {renderQuality.aimbotImaging.exposureEv.toFixed(1)} EV
                                </span>
                              </div>
                              <input
                                type="range"
                                min={-6}
                                max={3}
                                step={0.1}
                                value={renderQuality.aimbotImaging.exposureEv}
                                onChange={(e) =>
                                  patchAimbotImaging({ exposureEv: Number(e.target.value) })
                                }
                                className="w-full accent-[#F4A261]"
                              />
                            </label>
                            <label className="block space-y-0.5">
                              <div className="flex justify-between text-[11px] text-[#B4C6DA]">
                                <span>对比度</span>
                                <span className="font-mono text-[#F4C461]">
                                  {renderQuality.aimbotImaging.contrast.toFixed(2)}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0.5}
                                max={2}
                                step={0.02}
                                value={renderQuality.aimbotImaging.contrast}
                                onChange={(e) =>
                                  patchAimbotImaging({ contrast: Number(e.target.value) })
                                }
                                className="w-full accent-[#F4A261]"
                              />
                            </label>
                          </div>
                        </div>
                      )}
                    </ArenaChamferFrame>

                    {/* Card 6: 4× DualSegmentUsageBar Live Resource Telemetry */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.blue}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[12.5px] font-bold text-[#F1F6FC]">
                          实时渲染与资源占用
                        </span>
                        <div className="flex items-center gap-3 text-[10.5px] text-[#95ABC6]">
                          <span className="inline-flex items-center gap-1">
                            <span className="w-2 h-2 rounded-[2px] bg-[#00D4FF]" />
                            当前负载
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="w-2 h-2 rounded-[2px] bg-[#3D5878]" />
                            预算上限
                          </span>
                        </div>
                      </div>

                      <DualSegmentUsageBar
                        label="FPS 帧率达成"
                        readout={`${Math.round(fpsNow)} / ${fpsTarget} FPS`}
                        appRatio={fpsRatio}
                        totalRatio={1}
                        appColor="#36D97C"
                        systemColor="#2D5248"
                      />
                      <DualSegmentUsageBar
                        label="Frame Time 帧耗时"
                        readout={`${frameTimeMs.toFixed(1)} ms / ${frameBudgetMs.toFixed(1)} ms`}
                        appRatio={frameTimeRatio}
                        totalRatio={Math.min(1, frameTimeRatio + 0.12)}
                        appColor="#00D4FF"
                        systemColor="#3D5878"
                      />
                      <DualSegmentUsageBar
                        label="Draw Calls & 三角面"
                        readout={`${renderStats.drawCalls} calls · ${(
                          renderStats.triangles / 1000
                        ).toFixed(1)}k tris`}
                        appRatio={drawCallsRatio}
                        totalRatio={Math.max(drawCallsRatio, trianglesRatio)}
                        appColor="#F4A261"
                        systemColor="#52463A"
                      />
                      <DualSegmentUsageBar
                        label="资产缓存 & 内存占用"
                        readout={`${formatBytes(cacheBytes)} / ${formatBytes(cacheTotalBytes)}`}
                        appRatio={cacheRatio}
                        totalRatio={Math.min(1, cacheRatio + 0.08)}
                        appColor="#38C8E8"
                        systemColor="#2B4660"
                      />
                    </ArenaChamferFrame>
                  </>
                )}

                {/* ================= TAB 1: 音频 ================= */}
                {activeTab === 'audio' && (
                  <ArenaChamferFrame
                    cutSize={10}
                    accentEdge="left"
                    accentColor={SM_THEME.blue}
                    surfaceColor={SM_THEME.surfaceCard}
                    borderColor="#324B6B"
                    className="p-4 space-y-4"
                  >
                    <TacticalToggleSwitch
                      title="全局音频总开关"
                      checked={audioConfig.enabled}
                      onChange={(enabled) => patchAudioConfig({ enabled })}
                      showDivider
                    />

                    {/* Master / SFX */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.5px] text-[#C2D4E8]">
                          主音量 / 音效与提示音 (SFX)
                        </span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] font-semibold text-[#00B4D8]">
                            {sfxMuted ? '0%' : `${Math.round(audioConfig.sfxVolume * 100)}%`}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const next = !sfxMuted;
                              setSfxMuted(next);
                              patchAudioConfig({ sfxVolume: next ? 0 : 0.75 });
                            }}
                            className="p-1 rounded bg-[#182638] border border-[#304A68] text-[#95ABC6] hover:text-white cursor-pointer"
                            title="静音音效"
                          >
                            {sfxMuted ? <VolumeX className="w-3.5 h-3.5 text-[#E63946]" /> : <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePlayTestSfx('音效')}
                            className="px-2 py-0.5 rounded bg-[#1A2D42] border border-[#35567B] text-[10.8px] text-[#7CE6FC] hover:brightness-115 cursor-pointer"
                          >
                            测试
                          </button>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.01}
                        value={audioConfig.sfxVolume}
                        onChange={(e) => {
                          setSfxMuted(false);
                          patchAudioConfig({ sfxVolume: Number(e.target.value) });
                        }}
                        className="w-full accent-[#00B4D8] cursor-pointer"
                      />
                    </div>

                    {/* BGM */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.5px] text-[#C2D4E8]">背景音乐 (BGM)</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] font-semibold text-[#00B4D8]">
                            {bgmMuted ? '0%' : `${Math.round(audioConfig.bgmVolume * 100)}%`}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const next = !bgmMuted;
                              setBgmMuted(next);
                              patchAudioConfig({ bgmVolume: next ? 0 : 0.35 });
                            }}
                            className="p-1 rounded bg-[#182638] border border-[#304A68] text-[#95ABC6] hover:text-white cursor-pointer"
                            title="静音背景音乐"
                          >
                            {bgmMuted ? <VolumeX className="w-3.5 h-3.5 text-[#E63946]" /> : <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePlayTestSfx('背景音乐提示')}
                            className="px-2 py-0.5 rounded bg-[#1A2D42] border border-[#35567B] text-[10.8px] text-[#7CE6FC] hover:brightness-115 cursor-pointer"
                          >
                            测试
                          </button>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.01}
                        value={audioConfig.bgmVolume}
                        onChange={(e) => {
                          setBgmMuted(false);
                          patchAudioConfig({ bgmVolume: Number(e.target.value) });
                        }}
                        className="w-full accent-[#00B4D8] cursor-pointer"
                      />
                    </div>

                    {/* Referee Voice */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.5px] text-[#C2D4E8]">裁判语音播报</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] font-semibold text-[#00B4D8]">
                            {voiceMuted ? '0%' : `${Math.round(refereeVoiceVolume * 100)}%`}
                          </span>
                          <button
                            type="button"
                            onClick={() => setVoiceMuted((v) => !v)}
                            className="p-1 rounded bg-[#182638] border border-[#304A68] text-[#95ABC6] hover:text-white cursor-pointer"
                            title="静音裁判语音"
                          >
                            {voiceMuted ? <VolumeX className="w-3.5 h-3.5 text-[#E63946]" /> : <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePlayTestSfx('裁判语音')}
                            className="px-2 py-0.5 rounded bg-[#1A2D42] border border-[#35567B] text-[10.8px] text-[#7CE6FC] hover:brightness-115 cursor-pointer"
                          >
                            测试
                          </button>
                        </div>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.01}
                        value={voiceMuted ? 0 : refereeVoiceVolume}
                        onChange={(e) => {
                          setVoiceMuted(false);
                          setRefereeVoiceVolume(Number(e.target.value));
                        }}
                        className="w-full accent-[#00B4D8] cursor-pointer"
                      />
                    </div>
                  </ArenaChamferFrame>
                )}

                {/* ================= TAB 2: 系统 ================= */}
                {activeTab === 'system' && (
                  <>
                    {/* Language */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.blue}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5"
                    >
                      <div className="grid grid-cols-[108px_minmax(280px,340px)] items-center gap-2">
                        <span className="text-[13px] font-bold text-[#F1F6FC]">界面语言</span>
                        <NativeSegmentedSelector<LanguagePreference>
                          height={28}
                          value={language}
                          options={[
                            { value: 'auto', label: '跟随系统' },
                            { value: 'zh-CN', label: '简体中文' },
                            { value: 'en-US', label: 'English' },
                          ]}
                          onChange={setLanguage}
                        />
                      </div>
                    </ArenaChamferFrame>

                    {/* Keybinds & Mobile Touch Layout Editor */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.greenBright}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Gamepad2 className="w-4 h-4 text-[#36D97C]" />
                          <span className="text-[13px] font-bold text-[#F1F6FC]">
                            键位绑定与触控布局
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <TacticalActionBtn
                            variant="primary"
                            className="py-1 px-2.5 text-[11px]"
                            onClick={() => {
                              handleClose();
                              openOverlay('touchEditor');
                            }}
                          >
                            触控与手游布局编辑器
                          </TacticalActionBtn>
                          <TacticalActionBtn
                            variant="ghost"
                            className="py-1 px-2.5 text-[11px]"
                            onClick={() => {
                              resetKeyBindings();
                              pushToast('info', '已恢复默认键位');
                            }}
                          >
                            <RotateCcw className="w-3 h-3" />
                            恢复默认
                          </TacticalActionBtn>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 md:grid-cols-3 gap-1.5">
                        {KEYBIND_ACTIONS.map((action) => {
                          const listening = capturingKey === action;
                          return (
                            <div
                              key={action}
                              className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-[3px] bg-[#070B12]/80 border border-[#283C54]"
                            >
                              <span className="text-[11px] text-[#C2D4E8] truncate">
                                {KEYBIND_LABELS[action] ?? action}
                              </span>
                              <button
                                type="button"
                                onClick={() => setCapturingKey(listening ? null : action)}
                                className={`min-w-[68px] px-1.5 py-0.5 rounded-[2px] font-mono text-[10.5px] cursor-pointer ${
                                  listening
                                    ? 'bg-[#3B2814] border border-[#F4A261] text-[#FFE0B5] animate-pulse'
                                    : 'bg-[#121F30] border border-[#385575] text-[#7CE6FC] hover:border-[#00D4FF]'
                                }`}
                              >
                                {listening ? '请按键…' : keyBindings[action]}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </ArenaChamferFrame>

                    {/* Player Identity Code */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.amber}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <KeyRound className="w-4 h-4 text-[#F4C461]" />
                          <span className="text-[13px] font-bold text-[#F1F6FC]">玩家身份码</span>
                        </div>
                        <TacticalActionBtn
                          variant="ghost"
                          className="py-1 px-2.5 text-[11px]"
                          onClick={() => openOverlay('identityModal')}
                        >
                          {identity ? '查看 / 导入身份码' : '创建 / 导入身份码'}
                        </TacticalActionBtn>
                      </div>
                      {identity ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-[4px] bg-[#070B12]/85 border border-[#2C425E]">
                          <div className="space-y-0.5">
                            <div className="text-[12px] font-semibold text-white">
                              {identity.displayName}{' '}
                              <span className="font-mono text-[10px] text-[#7CE6FC]">
                                ({identity.algorithm})
                              </span>
                            </div>
                            <div className="font-mono text-[11px] text-[#36D97C]">
                              {identity.publicPlayerId}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyText(identity.publicPlayerId, '已复制公开玩家 ID')
                              }
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#18293E] border border-[#355478] text-[10.5px] text-[#DCE8F5] cursor-pointer"
                            >
                              {copiedId ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                              复制 ID
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopyText(identity.identityCode, '已复制身份私钥码')
                              }
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#2B2214] border border-[#8F6A2E] text-[10.5px] text-[#F4C461] cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              复制私钥码
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="text-[11px] text-[#95ABC6]">
                          尚未设置身份码，点击上方按钮创建或导入。
                        </div>
                      )}
                    </ArenaChamferFrame>

                    {/* Local Engine, LAN Web Server & Relay/TURN Config */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor={SM_THEME.blue}
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Wifi className="w-4 h-4 text-[#7CE6FC]" />
                          <span className="text-[13px] font-bold text-[#F1F6FC]">
                            本地引擎、局域网共享与中继配置
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <CapabilityGateBadge
                            requiredCapability="localEngineConnected"
                            labelReady="本地引擎已连接"
                            labelLocked="未连接本地引擎"
                            showActions={false}
                          />
                          {!capabilities.localEngineConnected && (
                            <>
                              <TacticalActionBtn
                                variant="amber"
                                className="py-1 px-2.5 text-[11px]"
                                onClick={() => triggerLocalEngineWakeup(commands.wakeupLocalEngine)}
                              >
                                <Zap className="w-3 h-3" />
                                <span>唤醒本地引擎</span>
                              </TacticalActionBtn>
                              <TacticalActionBtn
                                variant="ghost"
                                className="py-1 px-2.5 text-[11px]"
                                onClick={() => triggerDesktopDownload(commands.openDesktopDownload)}
                              >
                                <Download className="w-3 h-3" />
                                <span>下载桌面完整版</span>
                              </TacticalActionBtn>
                            </>
                          )}
                        </div>
                      </div>

                      <TacticalToggleSwitch
                        title={`局域网网页共享 (LAN · 端口 ${lanWebServerStatus.port})`}
                        description={
                          lanWebServerStatus.urls.length > 0
                            ? lanWebServerStatus.urls.join(' · ')
                            : '需连接本地引擎后启用'
                        }
                        disabled={!capabilities.canHostLanWebServer}
                        checked={lanWebServerStatus.enabled}
                        onChange={(enabled) => void commands.toggleLanWebServer?.(enabled)}
                      />

                      <div className="pt-1 border-t border-[#22354D]">
                        <button
                          type="button"
                          onClick={() => setRelaySectionOpen((v) => !v)}
                          className="text-[11.2px] font-semibold text-[#7CE6FC] hover:underline cursor-pointer"
                        >
                          {relaySectionOpen ? '▾ 收起中继节点与 TURN 服务器配置' : '▸ 展开中继节点与 TURN 服务器配置'}
                        </button>

                        {relaySectionOpen && (
                          <div className="mt-2.5 space-y-3 p-2.5 rounded-[4px] bg-[#070B12]/85 border border-[#283C54]">
                            {/* Relays */}
                            <div className="space-y-1.5">
                              <div className="text-[11px] font-semibold text-[#C2D4E8]">
                                信令中继池 (MQTT / Nostr)
                              </div>
                              {relays.map((r) => (
                                <div
                                  key={r.id}
                                  className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#0E1624] border border-[#243850] text-[10.8px]"
                                >
                                  <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={r.enabled}
                                      onChange={() => toggleRelay(r.id)}
                                      className="accent-[#00B4D8]"
                                    />
                                    <span className="uppercase font-mono text-[#7CE6FC] text-[9.5px]">
                                      {r.kind}
                                    </span>
                                    <span className="font-mono text-[#DCE8F5] truncate">{r.url}</span>
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => removeRelay(r.id)}
                                    className="text-[#95ABC6] hover:text-[#E63946] cursor-pointer"
                                    title="移除中继"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              ))}
                              <div className="flex gap-1.5">
                                <select
                                  value={newRelayKind}
                                  onChange={(e) => setNewRelayKind(e.target.value as 'mqtt' | 'nostr')}
                                  className="h-[26px] px-1.5 rounded bg-[#0E1624] border border-[#304663] text-[11px] text-[#DCE8F5]"
                                >
                                  <option value="nostr">Nostr</option>
                                  <option value="mqtt">MQTT</option>
                                </select>
                                <input
                                  type="text"
                                  value={newRelayUrl}
                                  onChange={(e) => setNewRelayUrl(e.target.value)}
                                  placeholder="wss://relay.example.com"
                                  className="flex-1 h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]"
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!newRelayUrl.trim()) return;
                                    addRelay(newRelayKind, newRelayUrl);
                                    setNewRelayUrl('');
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 h-[26px] rounded bg-[#182F46] border border-[#3888C5] text-[11px] text-[#7CE6FC] cursor-pointer"
                                >
                                  <Plus className="w-3 h-3" />
                                  添加
                                </button>
                              </div>
                            </div>

                            {/* TURN Config */}
                            <div className="space-y-1.5 pt-2 border-t border-[#1D2F45]">
                              <div className="text-[11px] font-semibold text-[#C2D4E8]">
                                TURN 中继凭据模式
                              </div>
                              <NativeSegmentedSelector<TurnConfig['mode']>
                                height={26}
                                value={turnConfig.mode}
                                options={[
                                  { value: 'cf-functions', label: 'Cloudflare 接口' },
                                  { value: 'host-local-secret', label: 'Coturn 共享密钥' },
                                  { value: 'none', label: '仅直连/STUN' },
                                ]}
                                onChange={(mode) => patchTurnConfig({ mode })}
                              />
                              {turnConfig.mode === 'cf-functions' && (
                                <input
                                  type="text"
                                  value={turnConfig.cfEndpointUrl}
                                  onChange={(e) =>
                                    patchTurnConfig({ cfEndpointUrl: e.target.value })
                                  }
                                  placeholder="/api/turn-credentials"
                                  className="w-full h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]"
                                />
                              )}
                              {turnConfig.mode === 'host-local-secret' && (
                                <input
                                  type="password"
                                  value={turnConfig.sharedSecret}
                                  onChange={(e) =>
                                    patchTurnConfig({ sharedSecret: e.target.value })
                                  }
                                  placeholder="Coturn static-auth-secret"
                                  className="w-full h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]"
                                />
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </ArenaChamferFrame>

                    {/* Offline Logs & Diagnostics Export */}
                    <ArenaChamferFrame
                      cutSize={10}
                      accentEdge="left"
                      accentColor="#38C8E8"
                      surfaceColor={SM_THEME.surfaceCard}
                      borderColor="#324B6B"
                      className="p-3.5 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[13px] font-bold text-[#F1F6FC]">离线日志管理</span>
                        <div className="flex items-center gap-2">
                          <TacticalActionBtn
                            variant="primary"
                            className="py-1 px-2.5 text-[11px]"
                            disabled={exportingLogs}
                            onClick={() => void handleExportZip()}
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>{exportingLogs ? '打包中…' : '合并并导出诊断包 (ZIP)'}</span>
                          </TacticalActionBtn>
                          <TacticalActionBtn
                            variant="danger"
                            className="py-1 px-2.5 text-[11px]"
                            onClick={() => {
                              setRenderQuality({
                                ...DEFAULT_RENDER_QUALITY,
                                mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
                                aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
                              });
                              resetKeyBindings();
                              pushToast('info', '已恢复默认画质与键位配置');
                            }}
                          >
                            重置配置
                          </TacticalActionBtn>
                        </div>
                      </div>

                      <div className="grid grid-cols-[76px_312px] items-center gap-2">
                        <span className="text-[11.5px] text-[#7A93B0]">日志等级</span>
                        <NativeSegmentedSelector<LogLevel>
                          height={28}
                          value={logLevel}
                          options={[
                            { value: 'Error', label: '错误' },
                            { value: 'Warn', label: '警告' },
                            { value: 'Info', label: '信息' },
                            { value: 'Debug', label: '调试' },
                          ]}
                          onChange={setLogLevel}
                        />
                      </div>

                      {logStats && (
                        <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                          <div className="p-2 rounded bg-[#070B12]/85 border border-[#283C54]">
                            <div className="text-[#7A93B0]">日志记录条数</div>
                            <div className="text-[#DCE8F5] font-semibold">
                              {logStats.totalRecords}
                            </div>
                          </div>
                          <div className="p-2 rounded bg-[#070B12]/85 border border-[#283C54]">
                            <div className="text-[#7A93B0]">存储占用</div>
                            <div className="text-[#7CE6FC] font-semibold">
                              {formatBytes(logStats.estimatedBytes)} / {formatBytes(logStats.maxBytes)}
                            </div>
                          </div>
                          <div className="p-2 rounded bg-[#070B12]/85 border border-[#283C54]">
                            <div className="text-[#7A93B0]">保留天数</div>
                            <div className="text-[#DCE8F5] font-semibold">
                              {logStats.retentionDays} 天
                            </div>
                          </div>
                        </div>
                      )}
                    </ArenaChamferFrame>

                    {/* Asset Cache Manager (Real Directory Tree + Source URL + Hard Private Key Exemption) */}
                    <AssetCacheInspector
                      assetCacheSummary={assetCacheSummary}
                      clearingAllCaches={clearingAllCaches}
                      onRefreshManifest={() => void commands.refreshAssetManifest?.()}
                      onClearAssetCache={() => void commands.clearAssetCache?.()}
                      onClearAllWebCaches={() => void handleClearAllWebCachesAndReload()}
                      onCopyUrl={(url) => void handleCopyText(url, '已复制资产下载地址')}
                    />
                  </>
                )}
              </div>
            </div>
          )}
        </ArenaChamferFrame>
      </div>

      {/* Inline P-Key Player Settings modal when launched from Pause Rail */}
      <PlayerSettingsPanelView
        isOpen={playerModalOpen}
        onClose={() => setPlayerModalOpen(false)}
      />
    </>
  );
}

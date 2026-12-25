import React, { useEffect, useState } from 'react';
import {
  Camera,
  Check,
  Copy,
  Cpu,
  Download,
  Eye,
  Gamepad2,
  HardDrive,
  KeyRound,
  Monitor,
  RefreshCw,
  RotateCcw,
  Settings,
  Sliders,
  Trash2,
  Usb,
  Volume2,
  X,
} from 'lucide-react';
import {
  DEFAULT_KEY_BINDINGS,
  DEFAULT_RENDER_QUALITY,
  type CameraImagingPreset,
  type ControlSource,
  type GpuPreference,
  type IspProfile,
  type KeyBindingsConfig,
  type LogLevel,
  type QualityPreset,
  type RenderBackendId,
} from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore, type SettingsTabId } from '@/store';
import { CapabilityGateBadge, ChamferPanel, SegmentedControl, TacticalButton } from '@/ui/common';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildAttachPyScript(hostIp: string, usbipPort: number, mid360Port: number): string {
  return `#!/usr/bin/env python3
"""SimMaster WSL/Linux algorithm peripheral attach helper."""
import subprocess
import sys

HOST_IP = "${hostIp || '127.0.0.1'}"
USBIP_PORT = ${usbipPort || 3240}
MID360_PORT = ${mid360Port || 56301}

def run(cmd):
    print("+", " ".join(cmd))
    return subprocess.run(cmd, check=False)

def main():
    print(f"Listing USB/IP devices from {HOST_IP}:{USBIP_PORT} ...")
    res = subprocess.run(
        ["usbip", f"--tcp-port={USBIP_PORT}", "list", "-r", HOST_IP],
        capture_output=True, text=True, check=False
    )
    print(res.stdout or res.stderr)
    for line in res.stdout.splitlines():
        line = line.strip()
        if ":" in line and line[0].isdigit():
            busid = line.split(":", 1)[0].strip()
            run(["sudo", "usbip", f"--tcp-port={USBIP_PORT}", "attach", "-r", HOST_IP, "-b", busid])
    print(f"Livox MID-360 UDP listener expected on port {MID360_PORT}.")
    return 0

if __name__ == "__main__":
    sys.exit(main())
`;
}

function ImagingSliderGroup({
  title,
  preset,
  onChange,
  accent,
}: {
  title: string;
  preset: CameraImagingPreset;
  onChange: (patch: Partial<CameraImagingPreset>) => void;
  accent: 'sky' | 'amber';
}) {
  const { t } = useI18n();
  const textAccent = accent === 'sky' ? 'text-sky-300' : 'text-amber-300';

  return (
    <div className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`text-xs font-semibold tracking-wide ${textAccent}`}>{title}</span>
        <select
          value={preset.ispProfile}
          onChange={(e) => onChange({ ispProfile: e.target.value as IspProfile })}
          className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
        >
          <option value="clean">{t('web.settings.ispClean')}</option>
          <option value="fpv-link">{t('web.settings.ispFpvLink')}</option>
          <option value="hikvision-low-exp">{t('web.settings.ispHikvision')}</option>
        </select>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <label className="space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('web.settings.exposureEv')}</span>
            <span className="font-mono text-slate-200">{preset.exposureEv.toFixed(1)} EV</span>
          </div>
          <input
            type="range"
            min={-6}
            max={3}
            step={0.1}
            value={preset.exposureEv}
            onChange={(e) => onChange({ exposureEv: Number(e.target.value) })}
            className="w-full accent-sky-400 cursor-pointer"
          />
        </label>

        <label className="space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('web.settings.contrast')}</span>
            <span className="font-mono text-slate-200">{preset.contrast.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0.5}
            max={2.0}
            step={0.02}
            value={preset.contrast}
            onChange={(e) => onChange({ contrast: Number(e.target.value) })}
            className="w-full accent-sky-400 cursor-pointer"
          />
        </label>

        <label className="space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('web.settings.saturation')}</span>
            <span className="font-mono text-slate-200">{preset.saturation.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={2.0}
            step={0.05}
            value={preset.saturation}
            onChange={(e) => onChange({ saturation: Number(e.target.value) })}
            className="w-full accent-sky-400 cursor-pointer"
          />
        </label>

        <label className="space-y-1">
          <div className="flex justify-between text-slate-400">
            <span>{t('web.settings.gamma')}</span>
            <span className="font-mono text-slate-200">{preset.gamma.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0.5}
            max={2.2}
            step={0.05}
            value={preset.gamma}
            onChange={(e) => onChange({ gamma: Number(e.target.value) })}
            className="w-full accent-sky-400 cursor-pointer"
          />
        </label>

        <label className="space-y-1 sm:col-span-2">
          <div className="flex justify-between text-slate-400">
            <span>{t('web.settings.bloomStrength')}</span>
            <span className="font-mono text-slate-200">{preset.bloomStrength.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={1.5}
            step={0.05}
            value={preset.bloomStrength}
            onChange={(e) => onChange({ bloomStrength: Number(e.target.value) })}
            className="w-full accent-sky-400 cursor-pointer"
          />
        </label>
      </div>
    </div>
  );
}

const KEYBIND_ACTIONS: Array<keyof KeyBindingsConfig> = Object.keys(
  DEFAULT_KEY_BINDINGS
) as Array<keyof KeyBindingsConfig>;

export function SettingsOverlay() {
  const { t } = useI18n();
  const isOpen = useAppStore((s) => s.openOverlays.settings);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const openOverlay = useAppStore((s) => s.openOverlay);

  const capabilities = useAppStore((s) => s.capabilities);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const audioConfig = useAppStore((s) => s.audioConfig);
  const logLevel = useAppStore((s) => s.logLevel);
  const logStats = useAppStore((s) => s.logStats);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);
  const identity = useAppStore((s) => s.identity);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const setRenderQuality = useAppStore((s) => s.setRenderQuality);
  const patchMainImaging = useAppStore((s) => s.patchMainImaging);
  const patchAimbotImaging = useAppStore((s) => s.patchAimbotImaging);
  const togglePreviewAimbotCamera = useAppStore((s) => s.togglePreviewAimbotCamera);
  const setActiveRenderBackendId = useAppStore((s) => s.setActiveRenderBackendId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const setControlSource = useAppStore((s) => s.setControlSource);
  const patchSensorsStatus = useAppStore((s) => s.patchSensorsStatus);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);
  const setLogLevel = useAppStore((s) => s.setLogLevel);

  const [capturingKey, setCapturingKey] = useState<keyof KeyBindingsConfig | null>(null);
  const [exposureMsDraft, setExposureMsDraft] = useState(4.0);
  const [powerLimitDraft, setPowerLimitDraft] = useState(80);
  const [muzzleSpeedDraft, setMuzzleSpeedDraft] = useState(25);
  const [exportingLogs, setExportingLogs] = useState(false);
  const [copiedAttach, setCopiedAttach] = useState(false);
  const [gpuChangedNeedsRestart, setGpuChangedNeedsRestart] = useState(false);

  // Esc to close overlay (unless capturing keybind)
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (capturingKey) {
        e.preventDefault();
        e.stopPropagation();
        const { swappedWith } = setKeyBinding(capturingKey, e.code);
        if (swappedWith) {
          pushToast('info', t('web.controls.swapped', t(`web.kb.${swappedWith}`)));
        }
        setCapturingKey(null);
        return;
      }
      if (e.key === 'Escape') {
        closeOverlay('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, capturingKey, setKeyBinding, pushToast, t, closeOverlay]);

  if (!isOpen) return null;

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    patchSensorsStatus(patch);
    void commands.updateSensorsConfig?.(patch);
  };

  const handleCopyAttachPy = async () => {
    const script = buildAttachPyScript(
      sensorsStatus.mid360TargetHost,
      sensorsStatus.usbipPort,
      sensorsStatus.mid360TargetPort
    );
    try {
      await navigator.clipboard.writeText(script);
      setCopiedAttach(true);
      pushToast('success', t('web.sensors.attachCopied'));
      window.setTimeout(() => setCopiedAttach(false), 1600);
    } catch {
      pushToast('info', 'attach.py ready');
    }
  };

  const handleDownloadAttachPy = () => {
    const script = buildAttachPyScript(
      sensorsStatus.mid360TargetHost,
      sensorsStatus.usbipPort,
      sensorsStatus.mid360TargetPort
    );
    const blob = new Blob([script], { type: 'text/x-python;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'attach.py';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportZip = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
      pushToast('success', t('web.system.exportZip'));
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExportingLogs(false);
    }
  };

  const renderBackendOptions: Array<{ value: RenderBackendId; label: string; disabled?: boolean; badge?: string }> = [
    {
      value: 'three-webgpu',
      label: t('web.settings.backendThreeWebgpu'),
      disabled: !capabilities.availableRenderBackends.includes('three-webgpu'),
      badge: capabilities.hasWebGpu ? 'GPU' : 'FB',
    },
    {
      value: 'three-webgl2',
      label: t('web.settings.backendThreeWebgl2'),
      disabled: !capabilities.availableRenderBackends.includes('three-webgl2'),
    },
    {
      value: 'simrender-shm',
      label: t('web.settings.backendSimRender'),
      disabled: !capabilities.canUseNativeSimRender,
      badge: capabilities.canUseNativeSimRender ? 'SHM' : undefined,
    },
    {
      value: 'wgpu-native',
      label: t('web.settings.backendWgpu'),
      disabled: true,
      badge: t('web.common.reserved'),
    },
  ];

  const handleResetDefaults = () => {
    if (settingsTab === 'graphics') {
      setRenderQuality({
        ...DEFAULT_RENDER_QUALITY,
        mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
        aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
      });
    } else if (settingsTab === 'controls') {
      resetKeyBindings();
    }
    pushToast('info', t('web.common.reset'));
  };

  const activeTabItems: Array<{ id: SettingsTabId; label: string; icon: React.ReactNode }> = [
    { id: 'graphics', label: t('web.settings.tabGraphics'), icon: <Monitor className="w-3.5 h-3.5" /> },
    { id: 'robot', label: t('web.settings.tabRobot'), icon: <Cpu className="w-3.5 h-3.5" /> },
    { id: 'controls', label: t('web.settings.tabControls'), icon: <Gamepad2 className="w-3.5 h-3.5" /> },
    { id: 'system', label: t('web.settings.tabSystem'), icon: <HardDrive className="w-3.5 h-3.5" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <ChamferPanel
        accent="sky"
        cutSize={14}
        className="w-full max-w-5xl max-h-[90vh] flex flex-col"
        header={
          <>
            <Settings className="w-4 h-4 text-sky-400" />
            <span>{t('web.settings.title')}</span>
          </>
        }
        headerRight={
          <button
            type="button"
            onClick={() => closeOverlay('settings')}
            className="text-slate-400 hover:text-white cursor-pointer"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        }
        bodyClassName="p-0 flex flex-col flex-1 min-h-0"
      >
        {/* Tab Bar */}
        <div className="flex flex-wrap gap-1 px-4 py-2.5 border-b border-slate-800 bg-slate-950/50">
          {activeTabItems.map((tab) => {
            const active = tab.id === settingsTab;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSettingsTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-sky-500/20 text-sky-200 border border-sky-400/50'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent hover:bg-slate-800/60'
                }`}
              >
                {tab.icon}
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* ============ TAB 1: GRAPHICS & RENDER ============ */}
          {settingsTab === 'graphics' && (
            <>
              {/* Render Backend Switcher */}
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    {t('web.settings.renderBackend')}
                  </label>
                  <CapabilityGateBadge
                    requiredCapability="canUseNativeSimRender"
                    labelReady="SimRender"
                    labelLocked="SimRender · Desktop"
                    compact
                  />
                </div>
                <SegmentedControl<RenderBackendId>
                  fullWidth
                  value={activeRenderBackendId}
                  options={renderBackendOptions}
                  onChange={(backendId) => setActiveRenderBackendId(backendId)}
                />
              </section>

              {/* GPU Adapter / Preference Selector */}
              <section className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-200">
                    {t('web.settings.gpuAdapter')}
                  </span>
                  {gpuChangedNeedsRestart && capabilities.isElectronShell && (
                    <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/35 text-[10px] font-mono">
                      {t('web.common.restartRequired')}
                    </span>
                  )}
                </div>

                {capabilities.isElectronShell && availableGpus.length > 0 ? (
                  <select
                    value={renderQuality.selectedAdapterId ?? ''}
                    onChange={(e) => {
                      patchRenderQuality({ selectedAdapterId: e.target.value || null });
                      setGpuChangedNeedsRestart(true);
                    }}
                    className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100"
                  >
                    <option value="">{t('web.settings.gpuAuto')}</option>
                    {availableGpus.map((gpu) => (
                      <option key={gpu.id} value={gpu.id}>
                        {gpu.name} ({gpu.vendor} · {gpu.kind}){gpu.isActive ? ' ★' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <SegmentedControl<GpuPreference>
                    fullWidth
                    size="xs"
                    value={renderQuality.gpuPreference}
                    options={[
                      { value: 'auto', label: t('web.settings.gpuAuto') },
                      { value: 'high-performance', label: t('web.settings.gpuHighPerf') },
                      { value: 'low-power', label: t('web.settings.gpuLowPower') },
                    ]}
                    onChange={(gpuPreference) => patchRenderQuality({ gpuPreference })}
                  />
                )}
                <p className="text-[11px] text-slate-400">
                  {capabilities.isElectronShell
                    ? t('web.settings.gpuElectronNote')
                    : t('web.settings.gpuBrowserNote')}
                </p>
              </section>

              {/* Quality Preset & Toggles */}
              <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                  <div className="text-xs font-semibold text-slate-200">{t('web.settings.qualityPreset')}</div>
                  <SegmentedControl<QualityPreset>
                    fullWidth
                    size="xs"
                    value={renderQuality.preset}
                    options={[
                      { value: 'low', label: t('web.settings.presetLow') },
                      { value: 'medium', label: t('web.settings.presetMedium') },
                      { value: 'high', label: t('web.settings.presetHigh') },
                      { value: 'ultra', label: t('web.settings.presetUltra') },
                    ]}
                    onChange={(preset) => patchRenderQuality({ preset })}
                  />

                  <label className="block space-y-1 text-xs">
                    <div className="flex justify-between text-slate-400">
                      <span>{t('web.settings.renderScale')}</span>
                      <span className="font-mono text-slate-200">
                        {Math.round(renderQuality.renderScale * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.5}
                      max={1.5}
                      step={0.05}
                      value={renderQuality.renderScale}
                      onChange={(e) => patchRenderQuality({ renderScale: Number(e.target.value) })}
                      className="w-full accent-sky-400 cursor-pointer"
                    />
                  </label>

                  <label className="flex items-center justify-between text-xs text-slate-300">
                    <span>{t('web.settings.maxFps')}</span>
                    <select
                      value={renderQuality.maxFps}
                      onChange={(e) => patchRenderQuality({ maxFps: Number(e.target.value) })}
                      className="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-xs font-mono"
                    >
                      <option value={30}>30</option>
                      <option value={60}>60</option>
                      <option value={90}>90</option>
                      <option value={120}>120</option>
                      <option value={165}>165</option>
                      <option value={240}>240</option>
                      <option value={0}>{t('web.settings.fpsUncapped')}</option>
                    </select>
                  </label>
                </div>

                <div className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-2.5 text-xs">
                  {(
                    [
                      ['shadows', 'web.settings.shadows'],
                      ['msaa', 'web.settings.msaa'],
                      ['planarReflections', 'web.settings.reflections'],
                      ['bloom', 'web.settings.bloom'],
                      ['rayTracing', 'web.settings.rayTracing'],
                      ['showOverheadHealthBars', 'web.settings.overheadBars'],
                    ] as const
                  ).map(([key, labelKey]) => (
                    <label key={key} className="flex items-center justify-between gap-2 cursor-pointer">
                      <span className="text-slate-300">{t(labelKey)}</span>
                      <input
                        type="checkbox"
                        checked={renderQuality[key]}
                        onChange={(e) => patchRenderQuality({ [key]: e.target.checked })}
                        className="accent-sky-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                  ))}
                </div>
              </section>

              {/* Prominent 1-click Aimbot Industrial Camera Preview Toggle */}
              <div
                className={`p-3.5 rounded-lg border flex flex-wrap items-center justify-between gap-3 ${
                  renderQuality.previewAimbotCamera
                    ? 'bg-amber-500/18 border-amber-400/60'
                    : 'bg-slate-900/75 border-slate-700/60'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <Camera className={`w-5 h-5 ${renderQuality.previewAimbotCamera ? 'text-amber-300' : 'text-sky-400'}`} />
                  <div className="text-xs font-semibold text-slate-100">
                    {renderQuality.previewAimbotCamera
                      ? t('web.settings.previewAimbotActive')
                      : t('web.settings.previewAimbot')}
                  </div>
                </div>
                <TacticalButton
                  variant={renderQuality.previewAimbotCamera ? 'amber' : 'primary'}
                  size="sm"
                  leftIcon={<Eye className="w-3.5 h-3.5" />}
                  onClick={togglePreviewAimbotCamera}
                >
                  {t('web.settings.previewAimbot')}
                </TacticalButton>
              </div>

              {/* Dual Independent Imaging & ISP Sliders */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <ImagingSliderGroup
                  title={t('web.settings.mainImaging')}
                  preset={renderQuality.mainImaging}
                  onChange={patchMainImaging}
                  accent="sky"
                />
                <ImagingSliderGroup
                  title={t('web.settings.aimbotImaging')}
                  preset={renderQuality.aimbotImaging}
                  onChange={patchAimbotImaging}
                  accent="amber"
                />
              </div>
            </>
          )}

          {/* ============ TAB 2: ROBOT, MULTI-BOARD MCU & WSL SENSORS ============ */}
          {settingsTab === 'robot' && (
            <>
              <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                  <div className="text-xs font-semibold text-slate-200">{t('web.solo.robot')}</div>
                  <select
                    value={selectedProfileId}
                    onChange={(e) => setSelectedProfileId(e.target.value)}
                    className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100"
                  >
                    {robotCatalog.map((r) => (
                      <option key={r.profileId} value={r.profileId}>
                        {r.displayNameOverride ?? t(r.displayNameKey)} ({r.profileId})
                      </option>
                    ))}
                  </select>
                  <SegmentedControl<ControlSource>
                    fullWidth
                    size="xs"
                    value={controlSource}
                    options={[
                      { value: 'direct', label: t('web.solo.directControl') },
                      {
                        value: 'mcu',
                        label: t('web.solo.mcuSimulation'),
                        disabled: !capabilities.canRunRenodeMcu,
                      },
                    ]}
                    onChange={setControlSource}
                  />
                  <CapabilityGateBadge requiredCapability="canRunRenodeMcu" compact />
                </div>

                <div className="p-3.5 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                    <Sliders className="w-3.5 h-3.5 text-sky-400" />
                    <span>{t('web.robot.paramsTitle')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.robot.powerLimit')}</span>
                      <input
                        type="number"
                        min={20}
                        max={240}
                        value={powerLimitDraft}
                        onChange={(e) => setPowerLimitDraft(Number(e.target.value) || 80)}
                        className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono text-slate-100"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.robot.muzzleSpeed')}</span>
                      <input
                        type="number"
                        min={10}
                        max={40}
                        value={muzzleSpeedDraft}
                        onChange={(e) => setMuzzleSpeedDraft(Number(e.target.value) || 25)}
                        className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono text-slate-100"
                      />
                    </label>
                  </div>
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      void commands.updateRobotParams?.({
                        chassisPowerLimitWatts: powerLimitDraft,
                        muzzleSpeedMps: muzzleSpeedDraft,
                      })
                    }
                  >
                    {t('web.robot.applyParams')}
                  </TacticalButton>
                </div>
              </section>

              {/* Multi-Board MCU Telemetry Panel (driven by ecu.json boards) */}
              <section className="space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  <Cpu className="w-4 h-4 text-emerald-400" />
                  <span>{t('web.mcu.title')}</span>
                </div>
                {mcuBoards.length === 0 ? (
                  <div className="p-4 rounded-lg bg-slate-900/60 border border-slate-800 text-xs text-slate-400">
                    {t('web.mcu.empty')}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {mcuBoards.map((board) => (
                      <div
                        key={board.boardId}
                        className="p-3.5 rounded-lg bg-slate-900/80 border border-slate-700/70 space-y-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2">
                              <span
                                className={`w-2 h-2 rounded-full ${
                                  board.running ? 'bg-emerald-400' : 'bg-slate-500'
                                }`}
                              />
                              <span className="text-sm font-semibold text-white">
                                {board.boardName}
                              </span>
                              <span className="px-1.5 py-0.2 rounded bg-slate-800 text-[10px] font-mono text-slate-300">
                                {board.role}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-400 mt-0.5 truncate">
                              {board.firmwarePath}
                            </div>
                          </div>
                          <TacticalButton
                            variant="secondary"
                            size="xs"
                            leftIcon={<RotateCcw className="w-3 h-3" />}
                            onClick={() => void commands.restartMcuBoard?.(board.boardId)}
                          >
                            {t('web.mcu.restart')}
                          </TacticalButton>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
                          <div className="p-1.5 rounded bg-slate-950/75">
                            <div className="text-slate-500">{t('web.mcu.speedRatio')}</div>
                            <div className="text-sky-300">{board.simSpeedRatio.toFixed(2)}×</div>
                          </div>
                          <div className="p-1.5 rounded bg-slate-950/75">
                            <div className="text-slate-500">{t('web.mcu.mips')}</div>
                            <div className="text-emerald-300">{board.mips.toFixed(1)}</div>
                          </div>
                          <div className="p-1.5 rounded bg-slate-950/75">
                            <div className="text-slate-500">{t('web.mcu.canRate')}</div>
                            <div className="text-slate-200">
                              {board.canTxRateHz}/{board.canRxRateHz} Hz
                            </div>
                          </div>
                          <div className="p-1.5 rounded bg-slate-950/75">
                            <div className="text-slate-500">{t('web.mcu.uartBytes')}</div>
                            <div className="text-slate-200">
                              {formatBytes(board.uartTxBytes)}/{formatBytes(board.uartRxBytes)}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1 text-xs">
                          <span className="font-mono text-slate-400">
                            {t('web.mcu.gdbPort', board.gdbPort)}
                          </span>
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <span className="text-slate-300">{t('web.mcu.gdbToggle')}</span>
                            <input
                              type="checkbox"
                              checked={board.gdbConnected}
                              onChange={(e) =>
                                void commands.toggleMcuGdb?.(board.boardId, e.target.checked)
                              }
                              className="accent-sky-400 w-4 h-4 cursor-pointer"
                            />
                          </label>
                        </div>

                        {board.faultText && (
                          <div className="px-2 py-1 rounded bg-red-500/15 border border-red-400/40 text-[11px] text-red-200">
                            {board.faultText}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Inline WSL / Linux Algorithm Peripherals Card */}
              <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/70 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
                    <Usb className="w-4 h-4" />
                    <span>{t('web.sensors.title')}</span>
                  </div>
                  <CapabilityGateBadge requiredCapability="canBridgeWslSensors" compact />
                </div>

                <div
                  className={`space-y-4 ${
                    !capabilities.canBridgeWslSensors ? 'opacity-60 pointer-events-none' : ''
                  }`}
                >
                  {/* USB/IP & WSL Distro */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    <label className="flex items-center justify-between gap-2 p-2.5 rounded bg-slate-950/75 border border-slate-800 cursor-pointer">
                      <div>
                        <div className="text-slate-200">
                          {t('web.sensors.usbipToggle', sensorsStatus.usbipPort)}
                        </div>
                        <div className="text-[10px] font-mono text-slate-400">
                          {sensorsStatus.usbipListening
                            ? t('web.sensors.listening')
                            : t('web.sensors.stopped')}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={sensorsStatus.enabled}
                        onChange={(e) => updateSensors({ enabled: e.target.checked })}
                        className="accent-sky-400 w-4 h-4 cursor-pointer"
                      />
                    </label>

                    <div className="p-2.5 rounded bg-slate-950/75 border border-slate-800 flex items-center justify-between">
                      <span className="text-slate-300">{t('web.sensors.cdcStatus')}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                          sensorsStatus.cdcSerialAttached
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {sensorsStatus.cdcSerialAttached
                          ? t('web.sensors.cdcAttached')
                          : t('web.sensors.cdcDetached')}
                      </span>
                    </div>

                    <label className="p-2.5 rounded bg-slate-950/75 border border-slate-800 flex items-center justify-between gap-2">
                      <span className="text-slate-300 shrink-0">{t('web.sensors.wslDistro')}</span>
                      <select
                        value={sensorsStatus.selectedWslDistro}
                        onChange={(e) => updateSensors({ selectedWslDistro: e.target.value })}
                        className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-xs text-slate-100"
                      >
                        {sensorsStatus.availableWslDistros.map((d) => (
                          <option key={d} value={d}>
                            {d}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Camera Mode, Resolution, FPS, Exposure & Bandwidth */}
                  <div className="grid grid-cols-1 md:grid-cols-5 gap-3 text-xs items-end">
                    <div className="md:col-span-2 space-y-1">
                      <div className="text-slate-400">{t('web.sensors.cameraMode')}</div>
                      <SegmentedControl<'uvc-mjpeg' | 'hikvision-u3v'>
                        fullWidth
                        size="xs"
                        value={sensorsStatus.cameraMode}
                        options={[
                          { value: 'uvc-mjpeg', label: t('web.sensors.cameraUvc') },
                          { value: 'hikvision-u3v', label: t('web.sensors.cameraHik') },
                        ]}
                        onChange={(cameraMode) => updateSensors({ cameraMode })}
                      />
                    </div>

                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.sensors.resolution')}</span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          value={sensorsStatus.cameraWidth}
                          onChange={(e) => updateSensors({ cameraWidth: Number(e.target.value) || 1280 })}
                          className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                        />
                        <span>×</span>
                        <input
                          type="number"
                          value={sensorsStatus.cameraHeight}
                          onChange={(e) => updateSensors({ cameraHeight: Number(e.target.value) || 1024 })}
                          className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                        />
                      </div>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.sensors.fps')}</span>
                      <input
                        type="number"
                        min={10}
                        max={240}
                        value={sensorsStatus.cameraFps}
                        onChange={(e) => updateSensors({ cameraFps: Number(e.target.value) || 60 })}
                        className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                      />
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.sensors.exposureMs')}</span>
                      <input
                        type="number"
                        min={0.01}
                        max={1000}
                        step={0.1}
                        value={exposureMsDraft}
                        onChange={(e) => setExposureMsDraft(Number(e.target.value) || 4)}
                        className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                      />
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono text-slate-400">
                    <span>
                      {t('web.sensors.source')}:{' '}
                      <strong className="text-sky-300">{sensorsStatus.cameraSource}</strong>
                    </span>
                    <span>
                      {t('web.sensors.bandwidth')}:{' '}
                      <strong className="text-emerald-300">
                        {sensorsStatus.cameraBandwidthMbps.toFixed(2)} Mbps
                      </strong>
                    </span>
                  </div>

                  {/* Livox MID-360 UDP Forward */}
                  <div className="pt-3 border-t border-slate-800 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs items-end">
                    <label className="flex items-center justify-between gap-2 p-2 rounded bg-slate-950/75 border border-slate-800 cursor-pointer">
                      <span className="text-slate-200">{t('web.sensors.mid360Title')}</span>
                      <input
                        type="checkbox"
                        checked={sensorsStatus.mid360UdpEnabled}
                        onChange={(e) => updateSensors({ mid360UdpEnabled: e.target.checked })}
                        className="accent-sky-400 w-4 h-4 cursor-pointer"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.sensors.mid360Host')}</span>
                      <input
                        type="text"
                        value={sensorsStatus.mid360TargetHost}
                        onChange={(e) => updateSensors({ mid360TargetHost: e.target.value })}
                        className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-slate-400">{t('web.sensors.mid360Port')}</span>
                      <input
                        type="number"
                        value={sensorsStatus.mid360TargetPort}
                        onChange={(e) =>
                          updateSensors({ mid360TargetPort: Number(e.target.value) || 56301 })
                        }
                        className="w-full px-2 py-1.5 rounded bg-slate-950 border border-slate-700 font-mono"
                      />
                    </label>
                    <div className="p-2 rounded bg-slate-950/75 border border-slate-800 font-mono text-slate-300">
                      {t('web.sensors.mid360Rate')}:{' '}
                      <span className="text-emerald-300">
                        {(sensorsStatus.mid360PointsPerSec / 1000).toFixed(1)} k/s
                      </span>
                    </div>
                  </div>
                </div>

                {/* Copy / Download attach.py helper (always handy even in browser preview!) */}
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800">
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    leftIcon={copiedAttach ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    onClick={() => void handleCopyAttachPy()}
                  >
                    {t('web.sensors.copyAttachPy')}
                  </TacticalButton>
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    leftIcon={<Download className="w-3 h-3" />}
                    onClick={handleDownloadAttachPy}
                  >
                    {t('web.sensors.downloadAttachPy')}
                  </TacticalButton>
                </div>
              </section>
            </>
          )}

          {/* ============ TAB 3: KEYBINDS, TOUCH EDITOR & AUDIO ============ */}
          {settingsTab === 'controls' && (
            <>
              <div className="p-4 rounded-lg bg-slate-900/75 border border-sky-400/30 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-white">{t('web.controls.touchEditorBtn')}</div>
                  <p className="text-xs text-slate-400">{t('web.controls.touchEditorDesc')}</p>
                </div>
                <TacticalButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    closeOverlay('settings');
                    openOverlay('touchEditor');
                  }}
                >
                  {t('web.controls.touchEditorBtn')}
                </TacticalButton>
              </div>

              <section className="space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {t('web.controls.keybindsTitle')}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {KEYBIND_ACTIONS.map((action) => {
                    const isListening = capturingKey === action;
                    return (
                      <div
                        key={action}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded bg-slate-900/75 border border-slate-700/60 text-xs"
                      >
                        <span className="text-slate-300 truncate">{t(`web.kb.${action}`)}</span>
                        <button
                          type="button"
                          onClick={() => setCapturingKey(isListening ? null : action)}
                          className={`px-2 py-1 rounded font-mono text-[11px] min-w-[78px] text-center cursor-pointer transition-colors ${
                            isListening
                              ? 'bg-amber-500/25 border border-amber-400 text-amber-200 animate-pulse'
                              : 'bg-slate-950 border border-slate-600 text-sky-300 hover:border-sky-400'
                          }`}
                        >
                          {isListening ? t('web.controls.pressKey') : keyBindings[action]}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                    <Volume2 className="w-4 h-4 text-sky-400" />
                    <span>{t('web.controls.audioTitle')}</span>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                    <span>{t('web.controls.audioEnabled')}</span>
                    <input
                      type="checkbox"
                      checked={audioConfig.enabled}
                      onChange={(e) => patchAudioConfig({ enabled: e.target.checked })}
                      className="accent-sky-400 w-4 h-4 cursor-pointer"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                  <label className="space-y-1">
                    <div className="flex justify-between text-slate-400">
                      <span>{t('web.controls.bgmVolume')}</span>
                      <span className="font-mono">{Math.round(audioConfig.bgmVolume * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={audioConfig.bgmVolume}
                      onChange={(e) => patchAudioConfig({ bgmVolume: Number(e.target.value) })}
                      className="w-full accent-sky-400 cursor-pointer"
                    />
                  </label>

                  <label className="space-y-1">
                    <div className="flex justify-between text-slate-400">
                      <span>{t('web.controls.sfxVolume')}</span>
                      <span className="font-mono">{Math.round(audioConfig.sfxVolume * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.02}
                      value={audioConfig.sfxVolume}
                      onChange={(e) => patchAudioConfig({ sfxVolume: Number(e.target.value) })}
                      className="w-full accent-sky-400 cursor-pointer"
                    />
                  </label>
                </div>
              </section>
            </>
          )}

          {/* ============ TAB 4: SYSTEM, CACHE, IDENTITY & DIAGNOSTICS ============ */}
          {settingsTab === 'system' && (
            <>
              {/* Asset Cache Manager */}
              <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                      {t('web.system.cacheTitle')}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                      {assetCacheSummary
                        ? t(
                            'web.system.cacheSummary',
                            formatBytes(assetCacheSummary.totalCachedBytes),
                            assetCacheSummary.totalCachedFiles
                          )
                        : t('web.system.cacheEmpty')}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <TacticalButton
                      variant="secondary"
                      size="xs"
                      leftIcon={<RefreshCw className="w-3 h-3" />}
                      onClick={() => void commands.refreshAssetManifest?.()}
                    >
                      {t('web.system.refreshManifest')}
                    </TacticalButton>
                    <TacticalButton
                      variant="danger"
                      size="xs"
                      leftIcon={<Trash2 className="w-3 h-3" />}
                      onClick={() => void commands.clearAssetCache?.()}
                    >
                      {t('web.system.clearCache')}
                    </TacticalButton>
                  </div>
                </div>

                {assetCacheSummary && assetCacheSummary.bundles.length > 0 && (
                  <div className="space-y-2">
                    {assetCacheSummary.bundles.map((b) => {
                      const pct = b.totalBytes > 0 ? Math.min(100, (b.cachedBytes / b.totalBytes) * 100) : 0;
                      return (
                        <div key={b.bundleId} className="space-y-1 text-[11px]">
                          <div className="flex justify-between font-mono text-slate-300">
                            <span>{b.bundleId}</span>
                            <span>
                              {formatBytes(b.cachedBytes)} / {formatBytes(b.totalBytes)} ({b.cachedFiles}/{b.totalFiles})
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-950 overflow-hidden">
                            <div
                              className={`h-full transition-all ${b.isComplete ? 'bg-emerald-400' : 'bg-sky-400'}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Logs & Diagnostics Export */}
              <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                      {t('web.system.logsTitle')}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">{t('web.system.exportNote')}</p>
                  </div>
                  <TacticalButton
                    variant="primary"
                    size="sm"
                    loading={exportingLogs}
                    leftIcon={<Download className="w-3.5 h-3.5" />}
                    onClick={() => void handleExportZip()}
                  >
                    {t('web.system.exportZip')}
                  </TacticalButton>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs text-slate-400">{t('web.system.logLevel')}</span>
                  <SegmentedControl<LogLevel>
                    size="xs"
                    value={logLevel}
                    options={[
                      { value: 'Error', label: 'Error' },
                      { value: 'Warn', label: 'Warn' },
                      { value: 'Info', label: 'Info' },
                      { value: 'Debug', label: 'Debug' },
                    ]}
                    onChange={setLogLevel}
                  />
                </div>

                {logStats && (
                  <div className="grid grid-cols-3 gap-2 text-[11px] font-mono">
                    <div className="p-2 rounded bg-slate-950/75">
                      <div className="text-slate-500">{t('web.system.logRecords')}</div>
                      <div className="text-slate-200">{logStats.totalRecords}</div>
                    </div>
                    <div className="p-2 rounded bg-slate-950/75">
                      <div className="text-slate-500">{t('web.system.logUsage')}</div>
                      <div className="text-sky-300">
                        {formatBytes(logStats.estimatedBytes)} / {formatBytes(logStats.maxBytes)}
                      </div>
                    </div>
                    <div className="p-2 rounded bg-slate-950/75">
                      <div className="text-slate-500">{t('web.system.logRetention')}</div>
                      <div className="text-slate-200">{logStats.retentionDays}d</div>
                    </div>
                  </div>
                )}
              </section>

              {/* Player Identity & Local Engine Cards */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                    <KeyRound className="w-4 h-4 text-emerald-400" />
                    <span>{t('web.system.identityCardTitle')}</span>
                  </div>
                  {identity ? (
                    <div className="space-y-1 text-xs">
                      <div className="font-semibold text-white">{identity.displayName}</div>
                      <div className="font-mono text-emerald-300 text-[11px]">
                        {identity.publicPlayerId}
                      </div>
                      <div className="font-mono text-slate-500 text-[10px]">{identity.algorithm}</div>
                    </div>
                  ) : (
                    <div className="text-xs text-slate-400">{t('web.identity.subtitle')}</div>
                  )}
                  <TacticalButton
                    variant="secondary"
                    size="xs"
                    onClick={() => openOverlay('identityModal')}
                  >
                    {identity ? t('web.system.manageIdentity') : t('web.system.createIdentity')}
                  </TacticalButton>
                </section>

                <section className="p-4 rounded-lg bg-slate-900/75 border border-slate-700/60 space-y-3">
                  <div className="text-xs font-semibold text-slate-200">
                    {t('web.system.engineCardTitle')}
                  </div>
                  <CapabilityGateBadge
                    requiredCapability="localEngineConnected"
                    labelReady={t('web.capability.engineConnected')}
                    labelLocked={t('web.capability.engineDisconnected')}
                  />
                </section>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-slate-800 bg-slate-950/60">
          <TacticalButton
            variant="ghost"
            size="sm"
            leftIcon={<RotateCcw className="w-3.5 h-3.5" />}
            onClick={handleResetDefaults}
          >
            {t('web.common.reset')}
          </TacticalButton>
          <TacticalButton variant="primary" size="sm" onClick={() => closeOverlay('settings')}>
            {t('web.common.close')}
          </TacticalButton>
        </div>
      </ChamferPanel>
    </div>
  );
}

import React, { useRef, useState } from 'react';
import {
  Activity,
  FileArchive,
  Gamepad2,
  Globe,
  HardDrive,
  Play,
  Radio,
  Settings,
  Upload,
  Users,
  Zap,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ChamferPanel, TacticalButton, triggerLocalEngineWakeup } from '@/ui/common';

export function MainMenuPanel() {
  const { t, language, toggleLanguage } = useI18n();
  const capabilities = useAppStore((s) => s.capabilities);
  const isEngineConnecting = useAppStore((s) => s.isEngineConnecting);
  const renderStats = useAppStore((s) => s.renderStats);
  const rooms = useAppStore((s) => s.rooms);
  const identity = useAppStore((s) => s.identity);
  const setScreen = useAppStore((s) => s.setScreen);
  const requestMultiplayerEntry = useAppStore((s) => s.requestMultiplayerEntry);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const registerCustomRobot = useAppStore((s) => s.registerCustomRobot);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);
  const setLanguageStore = useAppStore((s) => s.setLanguage);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDraggingZip, setIsDraggingZip] = useState(false);

  const handleToggleLanguage = () => {
    const next = language === 'zh-CN' ? 'en-US' : 'zh-CN';
    toggleLanguage();
    setLanguageStore(next);
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      pushToast('warning', t('web.menu.dropzoneInvalid'));
      return;
    }
    try {
      if (commands.importRobotZip) {
        const entry = await commands.importRobotZip(file);
        if (entry) {
          registerCustomRobot(entry);
        }
      } else {
        const baseId = file.name.replace(/\.zip$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_');
        registerCustomRobot({
          profileId: baseId || `custom_${Date.now()}`,
          displayNameKey: baseId,
          displayNameOverride: file.name.replace(/\.zip$/i, ''),
          chassisSummaryKey: baseId,
          chassisSummaryOverride: 'ZIP Package',
          roles: ['Infantry'],
          capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
          canStrafe: true,
          canJump: false,
          isCustomImported: true,
        });
      }
      pushToast('success', t('web.menu.dropzoneImported', file.name));
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDraggingZip) setIsDraggingZip(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setIsDraggingZip(false);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingZip(false);
    const file = e.dataTransfer.files?.[0];
    void handleImportFile(file);
  };

  const openDiagnostics = () => {
    setSettingsTab('system');
    openOverlay('settings');
  };

  return (
    <div
      className="relative w-full h-full flex flex-col justify-between sm-tactical-grid bg-[#070b12] text-slate-100 overflow-y-auto"
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Ambient glows */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_20%_20%,rgba(56,189,248,0.11),transparent_42%),radial-gradient(circle_at_85%_80%,rgba(239,68,68,0.08),transparent_42%)]"
      />

      {/* Full-viewport zip drag overlay */}
      {isDraggingZip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-md border-2 border-dashed border-sky-400 m-4 rounded-xl pointer-events-none">
          <div className="flex flex-col items-center gap-3 text-sky-200">
            <FileArchive className="w-12 h-12 text-sky-400 animate-pulse" />
            <div className="text-lg font-semibold tracking-wider">{t('web.menu.dropzoneActive')}</div>
          </div>
        </div>
      )}

      {/* Top status bar */}
      <header className="relative z-10 flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-slate-800/70 bg-slate-950/45 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <img
            src="./assets/images/brand/emblem.png"
            alt="SimMaster"
            className="w-8 h-8 object-contain"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = 'none';
            }}
          />
          <div className="text-xs font-mono tracking-widest text-slate-400 uppercase">
            {t('web.brand.subtitle')}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Local Engine connection status pill */}
          <div
            className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs border ${
              capabilities.localEngineConnected
                ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-300'
                : isEngineConnecting
                  ? 'bg-sky-500/12 border-sky-400/35 text-sky-300'
                  : 'bg-slate-900/80 border-slate-700/70 text-slate-300'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                capabilities.localEngineConnected
                  ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]'
                  : isEngineConnecting
                    ? 'bg-sky-400 animate-pulse'
                    : 'bg-slate-500'
              }`}
            />
            <span>
              {capabilities.localEngineConnected
                ? t('web.capability.engineConnected')
                : isEngineConnecting
                  ? t('web.capability.engineConnecting')
                  : t('web.capability.engineDisconnected')}
            </span>
          </div>

          {!capabilities.localEngineConnected && (
            <TacticalButton
              variant="amber"
              size="xs"
              leftIcon={<Zap className="w-3.5 h-3.5" />}
              onClick={() => {
                triggerLocalEngineWakeup(commands.wakeupLocalEngine);
                pushToast('info', `${t('web.capability.wakeupEngine')} (simmaster://)`);
              }}
            >
              {t('web.capability.wakeupEngine')} (simmaster://)
            </TacticalButton>
          )}

          {/* Render backend badge */}
          <span className="px-2.5 py-1 rounded bg-slate-900/85 border border-slate-700/70 text-[11px] font-mono text-sky-300">
            {renderStats.backendBadge}
          </span>

          {/* Language toggle */}
          <TacticalButton
            variant="secondary"
            size="xs"
            leftIcon={<Globe className="w-3.5 h-3.5" />}
            onClick={handleToggleLanguage}
          >
            {language === 'zh-CN' ? '中文 / EN' : 'EN / 中文'}
          </TacticalButton>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10 flex-1 max-w-6xl w-full mx-auto px-6 py-10 flex flex-col justify-center gap-8">
        {/* Hero Wordmark */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
          <div className="space-y-3">
            <div className="flex items-center gap-4">
              <img
                src="./assets/images/brand/emblem.png"
                alt="SimMaster Emblem"
                className="w-16 h-16 md:w-20 md:h-20 object-contain drop-shadow-[0_0_24px_rgba(56,189,248,0.3)]"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.display = 'none';
                }}
              />
              <div>
                <img
                  src="./assets/images/brand/wordmark.png"
                  alt="SimMaster"
                  className="h-9 md:h-12 object-contain"
                  onError={(e) => {
                    const img = e.currentTarget as HTMLImageElement;
                    img.style.display = 'none';
                    const fallback = img.nextElementSibling as HTMLElement | null;
                    if (fallback) fallback.style.display = 'block';
                  }}
                />
                <h1 className="hidden text-4xl md:text-5xl font-black tracking-[0.14em] text-white">
                  SIMMASTER <span className="text-sky-400">2027</span>
                </h1>
                <div className="mt-2 flex items-center gap-2">
                  <span className="px-2 py-0.5 text-[10px] font-mono uppercase tracking-widest rounded bg-sky-500/15 text-sky-300 border border-sky-400/30">
                    v0.13.0
                  </span>
                  <span className="text-sm text-slate-400">
                    {t('mainMenu.StillBuildingYourRobotRun7')}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {identity && (
            <button
              type="button"
              onClick={() => openOverlay('identityModal')}
              className="flex items-center gap-3 px-4 py-2 rounded-lg bg-slate-900/75 border border-slate-700/60 hover:border-sky-400/50 transition-colors cursor-pointer text-left"
            >
              <div className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
              <div>
                <div className="text-xs font-semibold text-slate-100">{identity.displayName}</div>
                <div className="text-[11px] font-mono text-slate-400">{identity.publicPlayerId}</div>
              </div>
            </button>
          )}
        </div>

        {/* Primary Action Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* Solo Arena */}
          <ChamferPanel
            accent="sky"
            cutSize={14}
            className="group transition-transform duration-150 hover:-translate-y-0.5"
            bodyClassName="p-6 flex flex-col justify-between gap-5"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-sky-300 text-xs font-mono uppercase tracking-widest">
                  <Play className="w-3.5 h-3.5" />
                  <span>01 · SOLO</span>
                </div>
                <h2 className="text-2xl font-bold tracking-wide text-white">{t('web.menu.solo')}</h2>
                <p className="text-sm text-slate-400">{t('web.menu.soloDesc')}</p>
              </div>
              <div className="p-3 rounded-lg bg-sky-500/12 border border-sky-400/25 text-sky-300">
                <Gamepad2 className="w-7 h-7" />
              </div>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-mono text-slate-500">
                RMUC / RMUL / LAB · Z-UP
              </span>
              <TacticalButton
                variant="primary"
                size="md"
                leftIcon={<Play className="w-4 h-4 fill-current" />}
                onClick={() => setScreen('solo-setup')}
              >
                {t('web.menu.solo')}
              </TacticalButton>
            </div>
          </ChamferPanel>

          {/* Single Unified Multiplayer Button */}
          <ChamferPanel
            accent="red"
            cutSize={14}
            className="group transition-transform duration-150 hover:-translate-y-0.5"
            bodyClassName="p-6 flex flex-col justify-between gap-5"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-red-300 text-xs font-mono uppercase tracking-widest">
                  <Radio className="w-3.5 h-3.5" />
                  <span>02 · WEBRTC + MDNS</span>
                </div>
                <h2 className="text-2xl font-bold tracking-wide text-white">
                  {t('web.menu.multiplayer')}
                </h2>
                <p className="text-sm text-slate-400">{t('web.menu.multiplayerDesc')}</p>
              </div>
              <div className="p-3 rounded-lg bg-red-500/12 border border-red-400/25 text-red-300">
                <Users className="w-7 h-7" />
              </div>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-mono text-slate-400">
                {t('web.menu.roomsBadge', rooms.length)}
              </span>
              <TacticalButton
                variant="danger"
                size="md"
                leftIcon={<Users className="w-4 h-4" />}
                onClick={requestMultiplayerEntry}
              >
                {t('web.menu.multiplayer')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>

        {/* Secondary Row: Settings, Diagnostics, Tools & Robot ZIP Dropzone */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <ChamferPanel accent="slate" cutSize={10} bodyClassName="p-4 flex flex-col justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-slate-200 font-semibold text-sm">
                <Settings className="w-4 h-4 text-sky-400" />
                {t('web.menu.settings')}
              </div>
              <p className="text-xs text-slate-400">{t('web.menu.settingsDesc')}</p>
            </div>
            <div className="flex items-center gap-2">
              <TacticalButton
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSettingsTab('graphics');
                  openOverlay('settings');
                }}
              >
                {t('web.menu.settings')}
              </TacticalButton>
              <TacticalButton
                variant="ghost"
                size="sm"
                onClick={() => openOverlay('vt13')}
              >
                {t('web.menu.vt13')}
              </TacticalButton>
            </div>
          </ChamferPanel>

          <ChamferPanel accent="slate" cutSize={10} bodyClassName="p-4 flex flex-col justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-slate-200 font-semibold text-sm">
                <HardDrive className="w-4 h-4 text-emerald-400" />
                {t('web.menu.diagnostics')}
              </div>
              <p className="text-xs text-slate-400">{t('web.menu.diagnosticsDesc')}</p>
            </div>
            <div className="flex items-center gap-2">
              <TacticalButton variant="secondary" size="sm" onClick={openDiagnostics}>
                {t('web.menu.diagnostics')}
              </TacticalButton>
              <TacticalButton
                variant="ghost"
                size="sm"
                leftIcon={<Activity className="w-3.5 h-3.5" />}
                onClick={() => openOverlay('oscilloscope')}
              >
                {t('web.menu.oscilloscope')}
              </TacticalButton>
            </div>
          </ChamferPanel>

          {/* Drag-and-Drop .zip Custom Robot Package Dropzone */}
          <ChamferPanel
            accent={isDraggingZip ? 'sky' : 'slate'}
            cutSize={10}
            className="border-dashed"
            bodyClassName="p-4 flex flex-col justify-between gap-3 h-full"
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-slate-200 font-semibold text-sm">
                <Upload className="w-4 h-4 text-amber-400" />
                {t('web.menu.dropzoneTitle')}
              </div>
              <p className="text-xs text-slate-400">{t('web.menu.dropzoneDesc')}</p>
            </div>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  void handleImportFile(file);
                  e.target.value = '';
                }}
              />
              <TacticalButton
                variant="secondary"
                size="sm"
                leftIcon={<FileArchive className="w-3.5 h-3.5" />}
                onClick={() => fileInputRef.current?.click()}
              >
                {t('web.menu.dropzoneBrowse')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>
      </main>
    </div>
  );
}

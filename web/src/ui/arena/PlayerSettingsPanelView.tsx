import React, { useEffect, useState } from 'react';
import { Check, Cpu, Info, LogOut, ShieldCheck, X, Zap } from 'lucide-react';
import { MatchStage, type ControlSource, type SensorsBridgeStatus, type TeamSide } from '@/contracts';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { useI18n } from '@/i18n';
import type { AutoAimMode, ChassisPriority, WeaponPriority } from '@/sim/types';
import { useAppStore } from '@/store';
import { CapabilityGateBadge, triggerLocalEngineWakeup } from '@/ui/common';
import { NativeSegmentedSelector, useHudScale } from './arenaTheme';

export interface OfficialHudUiPrefs {
  showCrosshair: boolean;
  showMinimap: boolean;
  showCustomUi: boolean;
  keyboardControlSource: 'official' | 'custom';
  videoOrientation: 'normal' | 'reversed';
}

export interface PlayerVehicleConfig {
  team: TeamSide;
  robotId: number;
  profileId: string;
  controlSource: ControlSource;
  autoAimMode: AutoAimMode;
  sensitivity: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
  powerLimitWatts: number;
  heatLimit: number;
  muzzleSpeedMps: number;
  initialAmmo: number;
  spawnSlotIndex: number;
}

export interface PlayerSettingsPanelViewProps {
  isOpen: boolean;
  onClose: () => void;
  onApply?: (config: PlayerVehicleConfig) => void;
  sensorsStatusOverride?: SensorsBridgeStatus;
  uiPrefs?: OfficialHudUiPrefs;
  onUiPrefsChange?: (patch: Partial<OfficialHudUiPrefs>) => void;
  onClearCustomUi?: () => void;
}

const SEAT_NAMES: Record<number, string> = { 1: '英雄', 2: '工程', 3: '步兵', 4: '步兵', 5: '步兵', 6: '空中', 7: '哨兵' };
const DEFAULT_UI_PREFS: OfficialHudUiPrefs = {
  showCrosshair: true, showMinimap: true, showCustomUi: true, keyboardControlSource: 'official', videoOrientation: 'normal',
};
let lastAppliedPrefs = {
  autoAimMode: 'enemy' as AutoAimMode, sensitivity: 36, chassisPriority: 'health' as ChassisPriority,
  weaponPriority: 'cooling' as WeaponPriority, muzzleSpeedMps: 24, vsync: false, uiPrefs: { ...DEFAULT_UI_PREFS },
};

const SELECT_CLS =
  'h-[30px] rounded-[3px] border border-[#454950] bg-[#26282D] px-2 text-[12px] font-medium text-[#00DBFF] outline-none focus:border-[#00DBFF] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed';

function formatSeatShort(robotId: number): string {
  if (robotId <= 0) return '观众席';
  const blue = robotId >= 100;
  const num = blue ? robotId - 100 : robotId;
  return `${blue ? 'B' : 'R'}${num} ${SEAT_NAMES[num] ?? '战车'}`;
}

function SelectRow({
  label, value, options, onChange, widthClass = 'w-[146px]', disabled, tip, dataAttr,
}: {
  label: string; value: string; options: ReadonlyArray<readonly [string, string]>;
  onChange: (val: string) => void; widthClass?: string; disabled?: boolean; tip?: string; dataAttr?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 text-[12.5px]" {...(dataAttr ? { [dataAttr]: true } : undefined)}>
      <span className="inline-flex items-center gap-1 text-[#C8D0DA]">
        <span>{label}</span>
        {tip && <span title={tip}><Info className="w-3.5 h-3.5 text-[#8C939C]" /></span>}
      </span>
      <select aria-label={label} disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)} className={`${widthClass} ${SELECT_CLS}`}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </div>
  );
}

function SliderRow({
  label, value, display, min, max, step = 1, onChange,
}: {
  label: string; value: number; display: string; min: number; max: number; step?: number; onChange: (v: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <div className="flex justify-between text-[12px]">
        <span className="text-[#C8D0DA]">{label}</span>
        <span className="font-mono font-semibold text-[#00DBFF]">{display}</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-[#00DBFF] cursor-pointer" />
    </label>
  );
}

/**
 * 1:1 Official RoboMasterClient 12.0.0.213 P-Key Login & Settings Modal (`1600×511` scaled).
 * Dark obsidian `#212121` shell, `#272727` header, 4 distinct `1px #454950` bordered cards
 * (`320 | 360 | 360 | 400`), `#181818` bottom `图传` telemetry bar, cyan `#00DBFF` accent.
 */
export function PlayerSettingsPanelView({
  isOpen, onClose, onApply, sensorsStatusOverride, uiPrefs: controlledUiPrefs, onUiPrefsChange, onClearCustomUi,
}: PlayerSettingsPanelViewProps) {
  const { t } = useI18n();
  const scale = useHudScale();

  const arenaId = useAppStore((s) => s.arenaId);
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const audioConfig = useAppStore((s) => s.audioConfig);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const identity = useAppStore((s) => s.identity);
  const capabilities = useAppStore((s) => s.capabilities);
  const storeSensorsStatus = useAppStore((s) => s.sensorsStatus);
  const sensorsStatus = sensorsStatusOverride ?? storeSensorsStatus;
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const { commands, setSelectedTeam, setSelectedRobotId, setSelectedProfileId, setControlSource, patchAudioConfig, patchRenderQuality, pushToast } = useAppStore.getState();

  const activeArena = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const redSeats = activeArena?.redSeatIds ?? [1, 3, 4, 6, 7];
  const blueSeats = activeArena?.blueSeatIds ?? [101, 103, 104, 106, 107];
  const currentlySpectating = selectedTeam === 'spectator' || selectedRobotId <= 0;

  const [draftTeam, setDraftTeam] = useState<TeamSide>(selectedTeam === 'spectator' ? 'red' : selectedTeam);
  const [draftRobotId, setDraftRobotId] = useState<number>(selectedRobotId > 0 ? selectedRobotId : (redSeats[0] ?? 3));
  const [draftProfileId, setDraftProfileId] = useState<string>(selectedProfileId);
  const [draftControlSource, setDraftControlSource] = useState<ControlSource>(controlSource);
  const [autoAimMode, setAutoAimMode] = useState<AutoAimMode>(lastAppliedPrefs.autoAimMode);
  const [sensitivity, setSensitivity] = useState(lastAppliedPrefs.sensitivity);
  const [chassisPriority, setChassisPriority] = useState<ChassisPriority>(lastAppliedPrefs.chassisPriority);
  const [weaponPriority, setWeaponPriority] = useState<WeaponPriority>(lastAppliedPrefs.weaponPriority);
  const [muzzleSpeedMps, setMuzzleSpeedMps] = useState(lastAppliedPrefs.muzzleSpeedMps);
  const [vsync, setVsync] = useState(lastAppliedPrefs.vsync);
  const [localUiPrefs, setLocalUiPrefs] = useState<OfficialHudUiPrefs>(lastAppliedPrefs.uiPrefs);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  const uiPrefs = controlledUiPrefs ?? localUiPrefs;
  const updateUiPrefs = (patch: Partial<OfficialHudUiPrefs>) => {
    const next = { ...uiPrefs, ...patch };
    lastAppliedPrefs.uiPrefs = next;
    if (!controlledUiPrefs) setLocalUiPrefs(next);
    onUiPrefsChange?.(patch);
  };

  useEffect(() => {
    if (!isOpen) return;
    const isSpec = selectedTeam === 'spectator' || selectedRobotId <= 0;
    const fallbackSeat = redSeats.includes(3) ? 3 : (redSeats[0] ?? 3);
    setDraftTeam(isSpec ? 'red' : selectedTeam);
    setDraftRobotId(isSpec ? fallbackSeat : selectedRobotId);
    setDraftProfileId(selectedProfileId); setDraftControlSource(controlSource);
    setAutoAimMode(lastAppliedPrefs.autoAimMode); setSensitivity(lastAppliedPrefs.sensitivity);
    setChassisPriority(lastAppliedPrefs.chassisPriority); setWeaponPriority(lastAppliedPrefs.weaponPriority);
    setMuzzleSpeedMps(lastAppliedPrefs.muzzleSpeedMps); setVsync(lastAppliedPrefs.vsync);
    setConflictMsg(null);
  }, [isOpen, selectedTeam, selectedRobotId, selectedProfileId, controlSource, redSeats]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      if (e.key === 'Escape' || e.code === 'KeyP') { e.preventDefault(); onClose(); e.stopImmediatePropagation(); e.stopPropagation(); }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const liveRobot = matchSnapshot?.robots.find((r) => r.robotId === draftRobotId);
  const isHeroSeat = draftRobotId % 100 === 1;
  const perfLocked = matchSnapshot?.stage === MatchStage.InProgress;
  const getSeatOccupant = (robotId: number) =>
    roomMembers.find((m) => m.role === 0 && m.robotId === robotId && (!identity || m.publicPlayerId !== identity.publicPlayerId));

  const handleSelectSeat = (team: TeamSide, robotId: number) => {
    if (team !== 'spectator') {
      const occ = getSeatOccupant(robotId);
      if (occ) {
        setConflictMsg(`登录角色已存在：${formatSeatShort(robotId)} 已被 ${occ.displayName} 占用`);
        return;
      }
    }
    setConflictMsg(null);
    setDraftTeam(team);
    setDraftRobotId(robotId);
  };

  const handleResetPanel = () => {
    setAutoAimMode('enemy');
    setSensitivity(36);
    setChassisPriority('health');
    setWeaponPriority('cooling');
    setMuzzleSpeedMps(24);
    setVsync(false);
    patchAudioConfig({ sfxVolume: 0.5, bgmVolume: 0.5 });
    patchRenderQuality({ maxFps: 60 });
    updateUiPrefs({ ...DEFAULT_UI_PREFS });
    onClearCustomUi?.();
    setConflictMsg(null);
    pushToast('info', '已一键重置所有设置项为官方默认配置');
  };

  const commitLogin = (team: TeamSide, robotId: number) => {
    if (team !== 'spectator') {
      const occ = getSeatOccupant(robotId);
      if (occ) {
        setConflictMsg(`登录角色已存在：${formatSeatShort(robotId)} 已被 ${occ.displayName} 占用`);
        return;
      }
    }
    const isSpec = team === 'spectator' || robotId <= 0;
    const effectiveId = isSpec ? 0 : robotId;
    lastAppliedPrefs = { autoAimMode, sensitivity, chassisPriority, weaponPriority, muzzleSpeedMps, vsync, uiPrefs };
    setSelectedTeam(isSpec ? 'spectator' : team);
    setSelectedRobotId(effectiveId);
    setSelectedProfileId(draftProfileId);
    setControlSource(draftControlSource);
    void commands.selectSeat?.(effectiveId, isSpec ? 1 : 0);
    void commands.updateRobotParams?.({ muzzleSpeedMps });
    onApply?.({
      team: isSpec ? 'spectator' : team, robotId: effectiveId, profileId: draftProfileId,
      controlSource: draftControlSource, autoAimMode, sensitivity, chassisPriority, weaponPriority,
      powerLimitWatts: liveRobot?.chassisPowerLimitWatts ?? 80, heatLimit: liveRobot?.heatLimit ?? 200,
      muzzleSpeedMps, initialAmmo: liveRobot?.ammoRemaining ?? 200, spawnSlotIndex: 0,
    });
    pushToast('success', isSpec ? '已退出登录 · 返回观众席' : `已登录战车：${formatSeatShort(effectiveId)}`);
    onClose();
  };

  const hasActiveCamera = Boolean(sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0);
  const linkOnline = Boolean(capabilities.localEngineConnected && (sensorsStatus.enabled || sensorsStatus.cdcSerialAttached));
  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);
  const isFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenElement);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#06080D]/62 backdrop-blur-[2px] select-none" role="dialog" aria-modal="true" aria-label="官方设置与战车登录面板" data-player-settings-panel>
      <div style={{ transform: `scale(${Math.min(1, scale)})`, transformOrigin: 'center center' }}>
        <div className="w-[1600px] max-w-[98vw] min-h-[511px] flex flex-col overflow-hidden rounded-[6px] border border-[#454950] bg-[#212121]/96 shadow-[0_16px_48px_rgba(0,0,0,0.78)]" style={{ borderTop: '2px solid #00DBFF' }}>
          {/* #272727 Top Header Bar */}
          <div className="h-[68px] px-7 bg-[#272727] border-b border-[#34383F] flex items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <span className="text-[21px] font-bold tracking-wide text-white">设置面板</span>
              <span className="text-[13px] font-mono text-[#8C939C]">SimMaster 2027</span>
              <button type="button" onClick={handleResetPanel} className="h-[34px] px-4 rounded-[3px] bg-[#2E2E2E] border border-[#5A5F66] text-[13px] font-medium text-[#E4EAF0] hover:border-[#00DBFF] hover:text-white transition-colors cursor-pointer">
                一键重置
              </button>
              <span className="hidden md:inline text-[13px] text-[#C8D0DA]">一键重置所有设置项，请谨慎使用</span>
            </div>
            <button type="button" onClick={onClose} className="inline-flex items-center gap-1.5 text-[13.5px] text-[#A8B2BE] hover:text-white transition-colors cursor-pointer">
              <span>P键关闭面板</span><X className="w-4 h-4" />
            </button>
          </div>

          {/* 4-Card Official Body Band: 320 | 360 | 360 | 400 */}
          <div className="flex-1 px-7 py-5 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[320px_360px_360px_400px] gap-6 justify-between">
            {/* CARD 1 (320px): 登录 (阵营与席位) */}
            <section className="rounded-[4px] border border-[#454950] bg-[#1C1E22] p-4 flex flex-col justify-between gap-3">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-baseline gap-2">
                    <h3 className="text-[15.5px] font-bold text-white">登录</h3>
                    <span className="text-[11px] text-[#8C939C]">阵营与席位</span>
                  </div>
                  <span className="font-mono text-[11px] text-[#00DBFF]">{activeArena?.format ?? '7V7'}</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {([['red', '红方 1-7', redSeats, '#FF7D85', 'bg-[#3B171D] border-[#E63946] text-white'], ['blue', '蓝方 1-7', blueSeats, '#52DFF5', 'bg-[#113144] border-[#00DBFF] text-white']] as const).map(([team, label, seats, color, activeCls]) => (
                    <div key={team} className="space-y-1">
                      <div className="text-[11px] font-semibold" style={{ color }}>{label}</div>
                      <div className="space-y-1">
                        {seats.map((id) => {
                          const occ = getSeatOccupant(id);
                          const active = draftTeam === team && draftRobotId === id;
                          return (
                            <button key={id} type="button" disabled={Boolean(occ)} onClick={() => handleSelectSeat(team, id)} className={`w-full px-2 py-1 rounded-[3px] border text-left flex items-center justify-between text-[11.5px] transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${active ? `${activeCls} font-semibold` : 'bg-[#26282D] border-[#3C414A] text-[#CBD3DC] hover:border-[#6A7382]'}`}>
                              <span className="truncate">{formatSeatShort(id)}</span>
                              <span className="text-[10px] font-mono shrink-0">{occ ? occ.displayName : id === selectedRobotId && !currentlySpectating ? '当前' : active ? '✓' : ''}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="space-y-2 pt-1">
                <button type="button" onClick={() => commitLogin(draftTeam, draftRobotId)} className="w-full h-[38px] rounded-[3px] border border-[#3CA8BC] bg-gradient-to-b from-[#1F4652] to-[#142D36] hover:brightness-115 text-[13.5px] font-semibold text-[#EFFBFF] inline-flex items-center justify-center gap-1.5 shadow-[0_0_12px_rgba(0,219,255,0.18)] transition cursor-pointer">
                  <Check className="w-4 h-4 text-[#00DBFF]" /><span>登录战车 / 应用设置</span>
                </button>
                <button type="button" onClick={() => commitLogin('spectator', 0)} className="w-full h-[32px] rounded-[3px] border border-[#454950] bg-[#26282D] hover:border-[#8C939C] hover:text-white text-[12px] font-medium text-[#C2CAD4] inline-flex items-center justify-center gap-1.5 transition cursor-pointer">
                  <LogOut className="w-3.5 h-3.5" /><span>退出登录 / 返回观众</span>
                </button>
                <div className="flex items-center justify-center">
                  <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-[#2B2E33] px-3 py-1 text-[11.5px] text-[#DCE4EE]">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: currentlySpectating ? '#8C939C' : '#8AE59D' }} />
                    <span>{currentlySpectating ? '观战中 · 未登录' : `已登录 · ${formatSeatShort(selectedRobotId)}`}</span>
                    {identity && <ShieldCheck className="w-3.5 h-3.5 text-[#8AE59D]" />}
                  </span>
                </div>
                {conflictMsg && <div className="px-2.5 py-1.5 rounded-[3px] bg-[#B03D3B]/25 border border-[#B03D3B] text-[11px] font-medium text-[#FFB4B2]">{conflictMsg}</div>}
              </div>
            </section>

            {/* CARD 2 (360px): 性能设置(战车参数) + 战车机型 (Manifest-Driven) */}
            <div className="flex flex-col gap-3">
              <section className="rounded-[4px] border border-[#454950] bg-[#1C1E22] p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-[15px] font-bold text-white">性能设置</h3>
                    <span className="text-[11px] text-[#8C939C]">战车参数</span>
                    <span title="2027 赛制性能体系：准备与自检阶段允许修改，比赛中锁定"><Info className="w-3.5 h-3.5 text-[#8C939C]" /></span>
                  </div>
                  <span className="font-mono text-[10.5px] text-[#00DBFF]">{liveRobot ? `Lv.${liveRobot.level}` : '2027'}</span>
                </div>
                <SelectRow label="底盘类型" value={chassisPriority} disabled={perfLocked} widthClass="w-[138px]" options={[['health', '血量优先'], ['power', '功率优先']]} onChange={(v) => setChassisPriority(v as ChassisPriority)} />
                <SelectRow label={isHeroSeat ? '42mm发射机构' : '17mm发射机构'} value={weaponPriority} disabled={perfLocked} widthClass="w-[138px]" options={[['cooling', '冷却优先'], ['burst', '爆发优先']]} onChange={(v) => setWeaponPriority(v as WeaponPriority)} />
                <SliderRow label="弹丸初速" value={muzzleSpeedMps} display={`${muzzleSpeedMps.toFixed(1)} m/s`} min={12} max={32} step={0.5} onChange={setMuzzleSpeedMps} />
                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 pt-1 border-t border-[#2E323A] font-mono text-[10.8px] text-[#9AA4B2]">
                  <div className="flex justify-between"><span>功率上限</span><span className="text-[#E6EDF5]">{liveRobot ? `${liveRobot.chassisPowerLimitWatts}W` : '随等级'}</span></div>
                  <div className="flex justify-between"><span>最大血量</span><span className="text-[#E6EDF5]">{liveRobot ? `${liveRobot.maxHp}` : '随等级'}</span></div>
                  <div className="flex justify-between"><span>热量上限</span><span className="text-[#E6EDF5]">{liveRobot ? `${liveRobot.heatLimit}` : '随等级'}</span></div>
                  <div className="flex justify-between"><span>冷却速率</span><span className="text-[#E6EDF5]">{liveRobot ? `${liveRobot.coolingRate}/s` : '随等级'}</span></div>
                </div>
              </section>
              <section className="flex-1 rounded-[4px] border border-[#454950] bg-[#1C1E22] p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-[14.5px] font-bold text-white">战车机型</h3>
                  <span className="text-[10.5px] text-[#8C939C]">清单驱动</span>
                </div>
                <div className="space-y-1.5 max-h-[148px] overflow-y-auto sm-scroll pr-0.5">
                  {robotCatalog.map((robot) => {
                    const selected = robot.profileId === draftProfileId;
                    const title = robot.displayNameOverride ?? (robot.displayNameKey ? t(robot.displayNameKey) : robot.profileId);
                    const tags = [
                      robot.canJump ? '可跳跃' : '', robot.canStrafe ? '全向移动' : '', robot.hasFold ? '可折叠' : '',
                      robot.capabilitySlots.includes('Gimbal') ? '云台稳像' : '', robot.capabilitySlots.includes('Camera') ? '工业相机' : '',
                      (robot.boardCount ?? 1) >= 2 ? `${robot.boardCount}板电控` : '',
                    ].filter(Boolean);
                    return (
                      <button key={robot.profileId} type="button" onClick={() => setDraftProfileId(robot.profileId)} className={`w-full p-2 rounded-[3px] border text-left space-y-1 transition cursor-pointer ${selected ? 'bg-[#122D38] border-[#00DBFF]' : 'bg-[#24272D] border-[#3A3F48] hover:border-[#636C7A]'}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12.2px] font-bold text-white truncate">{title}</span>
                          <span className="font-mono text-[10px] text-[#00DBFF]">{robot.profileId}</span>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {tags.map((tag) => <span key={tag} className="px-1.5 py-[1px] rounded-[2px] bg-[#181B20] border border-[#3E4550] text-[9.8px] text-[#C8D6E6]">{tag}</span>)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>

            {/* CARD 3 (360px): 硬件设置 / 图形设置 (操控与自瞄) */}
            <section className="rounded-[4px] border border-[#454950] bg-[#1C1E22] p-4 flex flex-col justify-between gap-2.5">
              <div className="space-y-2.5">
                <div className="flex items-baseline justify-between">
                  <h3 className="text-[15.5px] font-bold text-white">硬件设置 / 图形设置</h3>
                  <span className="text-[11px] text-[#8C939C]">操控与自瞄</span>
                </div>
                <SliderRow label="控制灵敏度" value={sensitivity} display={String(sensitivity)} min={1} max={100} onChange={setSensitivity} />
                <SliderRow label="音量设置" value={sfxPct} display={String(sfxPct)} min={0} max={100} onChange={(v) => patchAudioConfig({ sfxVolume: v / 100 })} />
                <SliderRow label="背景音量设置" value={bgmPct} display={String(bgmPct)} min={0} max={100} onChange={(v) => patchAudioConfig({ bgmVolume: v / 100 })} />
                <SelectRow label="垂直同步" value={vsync ? 'on' : 'off'} widthClass="w-[122px]" options={[['off', '关闭'], ['on', '开启']]} onChange={(v) => setVsync(v === 'on')} />
                <SelectRow label="帧率设置" value={String(renderQuality.maxFps)} widthClass="w-[122px]" options={[['30', '30 FPS'], ['60', '60 FPS'], ['120', '120 FPS'], ['0', '不限']]} onChange={(v) => patchRenderQuality({ maxFps: Number(v) as 0 | 30 | 60 | 120 })} />
                <div className="space-y-1 pt-1 border-t border-[#2E323A]">
                  <span className="text-[11.5px] text-[#B4C0CE]">网页辅助自瞄</span>
                  <NativeSegmentedSelector<AutoAimMode> height={26} accentColor="#00DBFF" value={autoAimMode} options={[{ value: 'off', label: '关闭' }, { value: 'enemy', label: '仅敌方' }, { value: 'both', label: '敌我均可' }]} onChange={setAutoAimMode} />
                </div>
              </div>
              <div className="space-y-1.5 pt-1 border-t border-[#2E323A]">
                <div className="flex items-center justify-between text-[11.5px] text-[#B4C0CE]">
                  <span className="inline-flex items-center gap-1"><Cpu className="w-3.5 h-3.5 text-[#00DBFF]" /><span>仿真模式</span></span>
                  <CapabilityGateBadge requiredCapability="canRunRenodeMcu" labelReady="单片机就绪" labelLocked="需本地客户端" compact showActions={false} />
                </div>
                <NativeSegmentedSelector<ControlSource> height={26} accentColor="#00DBFF" value={draftControlSource} options={[{ value: 'direct', label: '键鼠直控' }, { value: 'mcu', label: '单片机仿真', disabled: !capabilities.canRunRenodeMcu }]} onChange={setDraftControlSource} />
                {!capabilities.canRunRenodeMcu && (
                  <button type="button" onClick={() => { triggerLocalEngineWakeup(commands.wakeupLocalEngine); pushToast('info', '正在唤醒本地引擎…'); }} className="w-full h-[26px] rounded-[3px] bg-[#242C36] hover:bg-[#2C3745] border border-[#45566A] text-[11px] font-medium text-[#8CE6FA] inline-flex items-center justify-center gap-1 transition cursor-pointer">
                    <Zap className="w-3 h-3" /><span>唤醒本地引擎</span>
                  </button>
                )}
              </div>
            </section>

            {/* CARD 4 (400px): UI 设置 / 操作设置 */}
            <section className="rounded-[4px] border border-[#454950] bg-[#1C1E22] p-4 flex flex-col justify-between gap-3">
              <div className="space-y-3.5">
                <h3 className="text-[15.5px] font-bold text-white">UI 设置 / 操作设置</h3>
                <div className="flex items-center justify-between gap-3 text-[12.5px]">
                  <span className="text-[#C8D0DA]">自定义UI</span>
                  <div className="grid grid-cols-2 gap-2 w-[216px]">
                    <button type="button" onClick={() => updateUiPrefs({ showCustomUi: !uiPrefs.showCustomUi })} className="h-[32px] rounded-[3px] bg-[#2A2D32] border border-[#585E66] hover:border-[#00DBFF] text-[12.5px] font-medium text-[#E6ECF2] cursor-pointer transition">{uiPrefs.showCustomUi ? '隐藏' : '显示'}</button>
                    <button type="button" onClick={() => { onClearCustomUi?.(); pushToast('info', '已清除自定义 UI 图层'); }} className="h-[32px] rounded-[3px] bg-[#2A2D32] border border-[#585E66] hover:border-[#00DBFF] text-[12.5px] font-medium text-[#E6ECF2] cursor-pointer transition">清除</button>
                  </div>
                </div>
                <SelectRow label="准心显示" value={uiPrefs.showCrosshair ? 'show' : 'hide'} widthClass="w-[152px]" options={[['show', '显示'], ['hide', '隐藏']]} onChange={(v) => updateUiPrefs({ showCrosshair: v === 'show' })} />
                <SelectRow label="小地图设置" value={uiPrefs.showMinimap ? 'show' : 'hide'} widthClass="w-[152px]" options={[['show', '显示'], ['hide', '隐藏']]} onChange={(v) => updateUiPrefs({ showMinimap: v === 'show' })} />
                <SelectRow label="显示设置" value={isFullscreen ? 'fullscreen' : 'windowed'} widthClass="w-[152px]" options={[['windowed', '窗口化'], ['fullscreen', '全屏']]} onChange={() => { void togglePlatformFullscreen(); }} />
                <SelectRow label="键鼠控制指令来源" value={uiPrefs.keyboardControlSource} widthClass="w-[152px]" tip="切换键盘鼠标控制指令由官方客户端或自定义客户端接管" dataAttr="data-control-command-source-row" options={[['official', '官方客户端'], ['custom', '自定义客户端']]} onChange={(v) => updateUiPrefs({ keyboardControlSource: v as 'official' | 'custom' })} />
                <SelectRow label="图传方向" value={uiPrefs.videoOrientation} widthClass="w-[152px]" options={[['normal', '正向'], ['reversed', '反向']]} onChange={(v) => updateUiPrefs({ videoOrientation: v as 'normal' | 'reversed' })} />
              </div>
              <div className="rounded-[3px] border border-[#34383F] bg-[#16181C] px-3 py-2 text-[11px] text-[#9AA4B2] flex items-center justify-between">
                <span>指令源状态</span>
                <span className="font-semibold text-[#00DBFF]">{uiPrefs.keyboardControlSource === 'official' ? '官方客户端接管' : '自定义客户端接管'}</span>
              </div>
            </section>
          </div>

          {/* #181818 Bottom Full-Width 图传 Telemetry Bar */}
          <div className="h-[58px] px-7 bg-[#181818] border-t border-[#34383F] flex flex-wrap items-center justify-between gap-4 text-[12.5px]">
            <div className="flex flex-wrap items-center gap-5 text-[#C8D0DA]">
              <span className="text-[14px] font-bold text-white">图传</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ backgroundColor: sensorsStatus.cdcSerialAttached ? '#8AE59D' : '#B03D3B' }} />图传串口</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ backgroundColor: hasActiveCamera ? '#8AE59D' : '#B03D3B' }} />工业相机</span>
              <span className="inline-flex items-center gap-1.5"><span className="w-2 h-2 rounded-full" style={{ backgroundColor: linkOnline ? '#8AE59D' : '#B03D3B' }} />{linkOnline ? '已接入' : '未接入'}</span>
            </div>
            <div className="flex items-center gap-6 text-[#9AA4B2]">
              <span>信道模式 <strong className="font-mono text-[#DCE4EE]">-</strong></span>
              <span className="inline-flex items-center gap-1.5">
                <span>速率</span>
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: hasActiveCamera ? '#8AE59D' : '#B03D3B' }} />
                <strong className="font-mono text-[#DCE4EE]">{hasActiveCamera ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps` : '--'}</strong>
              </span>
              <span>温度 <strong className="font-mono text-[#DCE4EE]">-</strong></span>
              <span>模式 <strong className="text-white">{matchSnapshot?.stage === MatchStage.InProgress ? '正赛' : '备赛'}</strong></span>
              <span>信道 <strong className="font-mono text-[#DCE4EE]">-</strong></span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

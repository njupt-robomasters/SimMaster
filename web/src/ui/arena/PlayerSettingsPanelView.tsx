import React, { useEffect, useState } from 'react';
import { Check, Cpu, ShieldCheck, X, Zap } from 'lucide-react';
import type { ControlSource, SensorsBridgeStatus, TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import type { AutoAimMode, ChassisPriority, WeaponPriority } from '@/sim/types';
import { useAppStore } from '@/store';
import { CapabilityGateBadge, triggerLocalEngineWakeup } from '@/ui/common';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  useHudScale,
} from './arenaTheme';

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
  /** Optional sensors status override (useful for SSR/unit tests; defaults to store `sensorsStatus`). */
  sensorsStatusOverride?: SensorsBridgeStatus;
}

const SEAT_NAMES: Record<number, string> = {
  1: '英雄',
  3: '步兵',
  4: '步兵',
  6: '空中',
  7: '哨兵',
};

const SPAWN_POINTS = [
  { index: 0, label: '默认启动区' },
  { index: 1, label: '前线公路点' },
  { index: 2, label: '高地测试点' },
  { index: 3, label: '补给站旁' },
];

function formatSeatTitle(robotId: number): string {
  if (robotId === 0) return '裁判 / 导播观战席';
  const isBlue = robotId >= 100;
  const num = isBlue ? robotId - 100 : robotId;
  return `${isBlue ? 'B' : 'R'}${num} · ${isBlue ? '蓝' : '红'} ${num} ${SEAT_NAMES[num] ?? '战车'}`;
}

/**
 * Exact 1:1 1140px 4-Column P-Key Official Robot / Team / Profile / Control-Source Login Panel
 * matching `08-native-robot-panel.png` & `PlayerSettingsPanelView.axaml` + Bottom Video Link bar.
 */
export function PlayerSettingsPanelView({
  isOpen,
  onClose,
  onApply,
  sensorsStatusOverride,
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
  const roomMembers = useAppStore((s) => s.roomMembers);
  const identity = useAppStore((s) => s.identity);
  const capabilities = useAppStore((s) => s.capabilities);
  const storeSensorsStatus = useAppStore((s) => s.sensorsStatus);
  const sensorsStatus = sensorsStatusOverride ?? storeSensorsStatus;
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const commands = useAppStore((s) => s.commands);

  const setSelectedTeam = useAppStore((s) => s.setSelectedTeam);
  const setSelectedRobotId = useAppStore((s) => s.setSelectedRobotId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const setControlSource = useAppStore((s) => s.setControlSource);
  const pushToast = useAppStore((s) => s.pushToast);

  const [draftTeam, setDraftTeam] = useState<TeamSide>(selectedTeam);
  const [draftRobotId, setDraftRobotId] = useState<number>(selectedRobotId);
  const [draftProfileId, setDraftProfileId] = useState<string>(selectedProfileId);
  const [draftControlSource, setDraftControlSource] = useState<ControlSource>(controlSource);
  const [autoAimMode, setAutoAimMode] = useState<AutoAimMode>('enemy');
  const [sensitivity, setSensitivity] = useState(36);
  const [chassisPriority, setChassisPriority] = useState<ChassisPriority>('health');
  const [weaponPriority, setWeaponPriority] = useState<WeaponPriority>('cooling');
  const [powerLimitWatts, setPowerLimitWatts] = useState(80);
  const [heatLimit, setHeatLimit] = useState(200);
  const [muzzleSpeedMps, setMuzzleSpeedMps] = useState(24);
  const [initialAmmo, setInitialAmmo] = useState(200);
  const [spawnSlotIndex, setSpawnSlotIndex] = useState(0);
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDraftTeam(selectedTeam);
    setDraftRobotId(selectedRobotId);
    setDraftProfileId(selectedProfileId);
    setDraftControlSource(controlSource);
    setConflictMsg(null);
  }, [isOpen, selectedTeam, selectedRobotId, selectedProfileId, controlSource]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) {
        return;
      }
      if (e.key === 'Escape' || e.code === 'KeyP') {
        e.preventDefault();
        onClose();
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const activeArena = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const redSeats = activeArena?.redSeatIds ?? [1, 3, 4, 7];
  const blueSeats = activeArena?.blueSeatIds ?? [101, 103, 104, 107];

  const getSeatOccupant = (robotId: number) =>
    roomMembers.find(
      (m) =>
        m.role === 0 &&
        m.robotId === robotId &&
        (!identity || m.publicPlayerId !== identity.publicPlayerId)
    );

  const handleSelectSeat = (team: TeamSide, robotId: number) => {
    if (team !== 'spectator') {
      const occ = getSeatOccupant(robotId);
      if (occ) {
        setConflictMsg(`席位 ${formatSeatTitle(robotId)} 已被 ${occ.displayName} 占用`);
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
    setPowerLimitWatts(80);
    setHeatLimit(200);
    setMuzzleSpeedMps(24);
    setInitialAmmo(200);
    setSpawnSlotIndex(0);
    setConflictMsg(null);
    pushToast('info', '已重置面板参数为默认配置');
  };

  const handleConfirm = () => {
    setSelectedTeam(draftTeam);
    setSelectedRobotId(draftRobotId);
    setSelectedProfileId(draftProfileId);
    setControlSource(draftControlSource);

    void commands.selectSeat?.(draftRobotId, draftTeam === 'spectator' ? 1 : 0);
    void commands.updateRobotParams?.({
      chassisPowerLimitWatts: powerLimitWatts,
      muzzleSpeedMps,
    });

    onApply?.({
      team: draftTeam,
      robotId: draftRobotId,
      profileId: draftProfileId,
      controlSource: draftControlSource,
      autoAimMode,
      sensitivity,
      chassisPriority,
      weaponPriority,
      powerLimitWatts,
      heatLimit,
      muzzleSpeedMps,
      initialAmmo,
      spawnSlotIndex,
    });

    pushToast('success', `已登录：${formatSeatTitle(draftRobotId)}`);
    onClose();
  };

  const vtOnline = Boolean(capabilities.localEngineConnected);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#050911]/52 backdrop-blur-[2px] select-none"
      role="dialog"
      aria-modal="true"
      aria-label="战车与席位登录面板"
      data-player-settings-panel
    >
      <div
        style={{
          transform: `scale(${Math.min(1, scale * 1.05)})`,
          transformOrigin: 'center center',
        }}
      >
        <ArenaChamferFrame
          cutSize={12}
          accentEdge="top"
          accentColor={SM_THEME.blue}
          showBrackets
          surfaceColor="rgba(18, 25, 36, 0.93)"
          borderColor="#3A4E69"
          className="w-[1140px] max-w-[96vw] flex flex-col overflow-hidden"
        >
          {/* TOP HEADER BAR (52px) */}
          <div className="h-[52px] px-6 bg-[#101723]/95 border-b border-[#2C3D54] flex items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <span className="text-[16.5px] font-bold text-[#F0F4F8]">设置面板</span>
              <span className="text-[11.5px] font-mono text-[#768BA3]">SimMaster 2027</span>
              <button
                type="button"
                onClick={handleResetPanel}
                title="恢复默认战车与操控参数"
                className="h-[26px] px-3 rounded-[3px] bg-[#202B3B] border border-[#3E536E] text-[11.5px] text-[#DCE6F2] hover:border-[#00B4D8] hover:text-white transition-colors cursor-pointer"
              >
                一键重置
              </button>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 text-[12px] text-[#B8C8DA] hover:text-white transition-colors cursor-pointer"
            >
              <span>P 键关闭</span>
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* 4-COLUMN BODY */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#28394F] py-4">
            {/* COL 1: 阵营与席位 */}
            <div className="px-5 py-1 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[13.5px] font-bold tracking-wide text-[#EFF4F8]">阵营与席位</h3>
                <span className="font-mono text-[10.5px] text-[#7CE6FC]">
                  {activeArena?.format ?? '7V7'}
                </span>
              </div>

              {/* Red Team Seats */}
              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-[#FF8C94]">红方席位</div>
                <div className="space-y-1">
                  {redSeats.map((id) => {
                    const occ = getSeatOccupant(id);
                    const active = draftTeam === 'red' && draftRobotId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={Boolean(occ)}
                        onClick={() => handleSelectSeat('red', id)}
                        className={`w-full px-2.5 py-1.5 rounded-[3px] border text-left flex items-center justify-between text-[11.8px] transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                          active
                            ? 'bg-[#3A161D] border-[#E63946] text-white font-semibold'
                            : 'bg-[#171F2E] border-[#2E3F55] text-[#C8D6E6] hover:border-[#E63946]/70'
                        }`}
                      >
                        <span>{formatSeatTitle(id)}</span>
                        <span className="text-[10.5px] font-mono">
                          {occ ? occ.displayName : active ? '已选' : '空闲'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Blue Team Seats */}
              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-[#7CE6FC]">蓝方席位</div>
                <div className="space-y-1">
                  {blueSeats.map((id) => {
                    const occ = getSeatOccupant(id);
                    const active = draftTeam === 'blue' && draftRobotId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        disabled={Boolean(occ)}
                        onClick={() => handleSelectSeat('blue', id)}
                        className={`w-full px-2.5 py-1.5 rounded-[3px] border text-left flex items-center justify-between text-[11.8px] transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                          active
                            ? 'bg-[#103044] border-[#00B4D8] text-white font-semibold'
                            : 'bg-[#171F2E] border-[#2E3F55] text-[#C8D6E6] hover:border-[#00B4D8]/70'
                        }`}
                      >
                        <span>{formatSeatTitle(id)}</span>
                        <span className="text-[10.5px] font-mono">
                          {occ ? occ.displayName : active ? '已选' : '空闲'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Spectator Seat */}
              <button
                type="button"
                onClick={() => handleSelectSeat('spectator', 0)}
                className={`w-full px-2.5 py-1.5 rounded-[3px] border text-left flex items-center justify-between text-[11.8px] transition cursor-pointer ${
                  draftTeam === 'spectator'
                    ? 'bg-[#253347] border-[#95ABC6] text-white font-semibold'
                    : 'bg-[#131A26] border-[#2A3A4F] text-[#9EB2C8] hover:border-[#95ABC6]'
                }`}
              >
                <span>裁判 / 导播观战席</span>
                <span className="text-[10.5px] font-mono">
                  {draftTeam === 'spectator' ? '观战中' : '自由视角'}
                </span>
              </button>

              {conflictMsg && (
                <div className="px-2.5 py-1.5 rounded-[3px] bg-[#321319] border border-[#E63946]/70 text-[11px] text-[#FF9BA4]">
                  {conflictMsg}
                </div>
              )}
            </div>

            {/* COL 2: 战车机型 (Manifest/Capability-Driven) */}
            <div className="px-5 py-1 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[13.5px] font-bold tracking-wide text-[#EFF4F8]">战车机型</h3>
              </div>

              <div className="space-y-2 max-h-[300px] overflow-y-auto sm-scroll pr-0.5">
                {robotCatalog.map((robot) => {
                  const selected = robot.profileId === draftProfileId;
                  const title =
                    robot.displayNameOverride ??
                    (robot.displayNameKey ? t(robot.displayNameKey) : robot.profileId);

                  // Capability tags strictly derived from manifest descriptors
                  const capTags: string[] = [];
                  if (robot.canJump) capTags.push('可跳跃');
                  if (robot.canStrafe) capTags.push('全向移动');
                  if (Boolean(robot.hasFold)) {
                    capTags.push('可折叠');
                  }
                  if (robot.capabilitySlots.includes('Gimbal')) capTags.push('云台稳像');
                  if (robot.capabilitySlots.includes('Camera')) capTags.push('工业相机');
                  if ((robot.boardCount ?? 1) >= 2) capTags.push(`${robot.boardCount}板电控`);

                  return (
                    <button
                      key={robot.profileId}
                      type="button"
                      onClick={() => setDraftProfileId(robot.profileId)}
                      className={`w-full p-2.5 rounded-[4px] border text-left space-y-1.5 transition cursor-pointer ${
                        selected
                          ? 'bg-[#102A3D] border-[#00B4D8] shadow-[inset_0_0_12px_rgba(0,180,216,0.2)]'
                          : 'bg-[#141D2B] border-[#2C3F56] hover:border-[#496A90]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12.8px] font-bold text-[#F1F6FC]">{title}</span>
                        <span className="font-mono text-[10px] text-[#7CE6FC]">
                          {robot.profileId}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {capTags.map((tag) => (
                          <span
                            key={tag}
                            className="px-1.5 py-[1px] rounded-[2px] bg-[#0B1422] border border-[#2C4766] text-[10px] text-[#B8D4EE]"
                          >
                            {tag}
                          </span>
                        ))}
                        {robot.isCustomImported && (
                          <span className="px-1.5 py-[1px] rounded-[2px] bg-[#3B2814] border border-[#F4A261]/60 text-[10px] text-[#FFE0B5]">
                            自定义包
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* COL 3: 操控与自瞄 */}
            <div className="px-5 py-1 space-y-3">
              <h3 className="text-[13.5px] font-bold tracking-wide text-[#EFF4F8]">操控与自瞄</h3>

              <div className="space-y-1.5">
                <span className="text-[11.5px] text-[#B4C6DA]">控制来源</span>
                <NativeSegmentedSelector<ControlSource>
                  height={30}
                  value={draftControlSource}
                  options={[
                    { value: 'direct', label: '键鼠直控' },
                    {
                      value: 'mcu',
                      label: '本地真单片机',
                      disabled: !capabilities.canRunRenodeMcu,
                    },
                  ]}
                  onChange={setDraftControlSource}
                />
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <CapabilityGateBadge
                    requiredCapability="canRunRenodeMcu"
                    labelReady="真机固件仿真就绪"
                    labelLocked="真单片机需本地引擎"
                    compact
                    showActions={false}
                  />
                  {!capabilities.canRunRenodeMcu && (
                    <button
                      type="button"
                      onClick={() => {
                        triggerLocalEngineWakeup(commands.wakeupLocalEngine);
                        pushToast('info', '正在唤醒本地引擎…');
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-[#16273B] hover:bg-[#1E354F] border border-[#35597D] text-[10.8px] font-medium text-[#8CE6FA] hover:text-white transition-colors cursor-pointer"
                    >
                      <Zap className="w-3 h-3" />
                      <span>唤醒本地引擎</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-1.5 pt-1 border-t border-[#24364C]">
                <span className="text-[11.5px] text-[#B4C6DA]">网页辅助自瞄</span>
                <NativeSegmentedSelector<AutoAimMode>
                  height={28}
                  accentColor={SM_THEME.amber}
                  value={autoAimMode}
                  options={[
                    { value: 'off', label: '关闭' },
                    { value: 'enemy', label: '仅敌方' },
                    { value: 'both', label: '敌我均可' },
                  ]}
                  onChange={setAutoAimMode}
                />
              </div>

              <label className="block space-y-1 pt-1">
                <div className="flex justify-between text-[12px]">
                  <span className="text-[#B4C6DA]">控制灵敏度</span>
                  <span className="font-mono font-semibold text-[#42C4DC]">{sensitivity}</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={sensitivity}
                  onChange={(e) => setSensitivity(Number(e.target.value))}
                  className="w-full accent-[#00B4D8] cursor-pointer"
                />
              </label>

              <div className="p-2.5 rounded-[4px] bg-[#0D1522] border border-[#263B54] space-y-1 text-[11px] text-[#95ABC6]">
                <div className="flex items-center gap-1.5 text-[#DCE8F5] font-semibold">
                  <Cpu className="w-3.5 h-3.5 text-[#7CE6FC]" />
                  <span>当前登录状态</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-[#36D97C]" />
                  <span>目标席位：{formatSeatTitle(draftRobotId)}</span>
                </div>
                {identity && (
                  <div className="flex items-center gap-1 text-[10.5px] text-[#7CE6FC]">
                    <ShieldCheck className="w-3 h-3 text-[#2ECC71]" />
                    <span>{identity.displayName}</span>
                  </div>
                )}
              </div>
            </div>

            {/* COL 4: 战车参数 */}
            <div className="px-5 py-1 space-y-2.5">
              <h3 className="text-[13.5px] font-bold tracking-wide text-[#EFF4F8]">战车参数</h3>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <span className="text-[11px] text-[#B4C6DA]">底盘类型</span>
                  <NativeSegmentedSelector<ChassisPriority>
                    height={26}
                    value={chassisPriority}
                    options={[
                      { value: 'health', label: '血量优先' },
                      { value: 'power', label: '功率优先' },
                    ]}
                    onChange={setChassisPriority}
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-[11px] text-[#B4C6DA]">17mm 发射</span>
                  <NativeSegmentedSelector<WeaponPriority>
                    height={26}
                    value={weaponPriority}
                    options={[
                      { value: 'cooling', label: '冷却优先' },
                      { value: 'burst', label: '爆发优先' },
                    ]}
                    onChange={setWeaponPriority}
                  />
                </div>
              </div>

              <label className="block space-y-1">
                <div className="flex justify-between text-[11.5px]">
                  <span className="text-[#B4C6DA]">底盘功率上限</span>
                  <span className="font-mono text-[#7CE6FC]">{powerLimitWatts} W</span>
                </div>
                <input
                  type="range"
                  min={45}
                  max={120}
                  step={5}
                  value={powerLimitWatts}
                  onChange={(e) => setPowerLimitWatts(Number(e.target.value))}
                  className="w-full accent-[#00B4D8]"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex justify-between text-[11.5px]">
                  <span className="text-[#B4C6DA]">枪口热量上限</span>
                  <span className="font-mono text-[#7CE6FC]">{heatLimit}</span>
                </div>
                <input
                  type="range"
                  min={50}
                  max={400}
                  step={10}
                  value={heatLimit}
                  onChange={(e) => setHeatLimit(Number(e.target.value))}
                  className="w-full accent-[#00B4D8]"
                />
              </label>

              <div className="grid grid-cols-2 gap-2 text-[11.5px]">
                <label className="space-y-1">
                  <span className="text-[#B4C6DA]">弹丸初速 (m/s)</span>
                  <input
                    type="number"
                    min={12}
                    max={32}
                    value={muzzleSpeedMps}
                    onChange={(e) => setMuzzleSpeedMps(Number(e.target.value) || 24)}
                    className="w-full h-[28px] px-2 rounded-[2px] bg-[#0B121E] border border-[#324964] font-mono text-[#F1F6FC]"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[#B4C6DA]">初始弹量</span>
                  <input
                    type="number"
                    min={0}
                    max={750}
                    step={25}
                    value={initialAmmo}
                    onChange={(e) => setInitialAmmo(Number(e.target.value) || 0)}
                    className="w-full h-[28px] px-2 rounded-[2px] bg-[#0B121E] border border-[#324964] font-mono text-[#F1F6FC]"
                  />
                </label>
              </div>

              <div className="space-y-1">
                <span className="text-[11px] text-[#B4C6DA]">初始出场选点</span>
                <select
                  value={spawnSlotIndex}
                  onChange={(e) => setSpawnSlotIndex(Number(e.target.value))}
                  className="w-full h-[28px] px-2 rounded-[2px] bg-[#0B121E] border border-[#324964] text-[11.5px] text-[#F1F6FC]"
                >
                  {SPAWN_POINTS.map((sp) => (
                    <option key={sp.index} value={sp.index}>
                      {sp.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* BOTTOM FULL-WIDTH VIDEO LINK & CONFIRM BAR */}
          <div className="min-h-[48px] px-6 py-2 bg-[#101620] border-t border-[#2C3D54] flex flex-wrap items-center justify-between gap-4">
            {/* Left: Video Link LEDs & Telemetry */}
            <div className="flex flex-wrap items-center gap-4 text-[11.5px] text-[#C8D0DA]">
              <span className="text-[13px] font-bold text-[#EFF4F8]">图传</span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="w-[7px] h-[7px] rounded-full"
                  style={{
                    backgroundColor: sensorsStatus.cdcSerialAttached
                      ? SM_THEME.greenBright
                      : '#C84048',
                  }}
                />
                图传串口
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="w-[7px] h-[7px] rounded-full"
                  style={{
                    backgroundColor: sensorsStatus.enabled ? SM_THEME.greenBright : '#C84048',
                  }}
                />
                工业相机
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="w-[7px] h-[7px] rounded-full"
                  style={{ backgroundColor: vtOnline ? SM_THEME.greenBright : '#C84048' }}
                />
                连接状态
              </span>
              <span className="hidden xl:inline font-mono text-[11px] text-[#8FA2B8]">
                速率{' '}
                <strong className="text-[#DCE4EE]">
                  {sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0
                    ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps`
                    : '--'}
                </strong>{' '}
                · 模式{' '}
                <strong className="text-[#EFF4F8]">
                  {matchSnapshot?.stage === 4 ? '比赛中' : '备赛'}
                </strong>
              </span>
            </div>

            {/* Right: Cancel + Confirm Primary Chamfer Button */}
            <div className="flex items-center gap-2.5">
              <TacticalActionBtn variant="ghost" onClick={onClose}>
                取消
              </TacticalActionBtn>
              <TacticalActionBtn variant="primary" onClick={handleConfirm}>
                <Check className="w-3.5 h-3.5" />
                <span>登录战车 / 应用设置</span>
              </TacticalActionBtn>
            </div>
          </div>
        </ArenaChamferFrame>
      </div>
    </div>
  );
}

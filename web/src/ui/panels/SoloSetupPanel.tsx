import React, { useEffect, useState } from 'react';
import { Bot, Cpu, Play, Shield, Users } from 'lucide-react';
import type { ArenaId, ControlSource, LobbyRules, TeamSide, VenueId } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  CapabilityGateBadge,
  ChamferPanel,
  ControlHintStrip,
  PageBreadcrumbBar,
  SegmentedControl,
  TacticalButton,
  TacticalToggleRow,
  type ChamferAccent,
} from '@/ui/common';

type CreateRoomMode = 'solo' | 'multiplayer';

interface ArenaCardMeta {
  id: ArenaId;
  accent: ChamferAccent;
  accentHex: string;
  zhTitle: string;
  enTitle: string;
  zhRoster: string;
  enRoster: string;
  zhSoloInfo: string;
  enSoloInfo: string;
  zhFormatInfo: string;
  enFormatInfo: string;
}

const ARENA_CARD_LIST: ArenaCardMeta[] = [
  {
    id: 'rmuc2027_7v7',
    accent: 'red',
    accentHex: '#E63946',
    zhTitle: 'RMUC 2027 7V7 赛场',
    enTitle: 'RMUC 2027 7V7 Arena',
    zhRoster: '1重装、3/4步兵、6无人机、7哨兵、飞镖、雷达',
    enRoster: '1 Hero, 3/4 Infantry, 6 Aerial, 7 Sentry, Dart, Radar',
    zhSoloInfo: '28m × 16m 超级对抗赛标准场地 · 7 分钟赛制',
    enSoloInfo: '28m × 16m RMUC Standard · 7 min match',
    zhFormatInfo: '28m × 16m 超级对抗赛标准场地 · 7 分钟赛制 · 最多 14 人',
    enFormatInfo: '28m × 16m RMUC Standard · 7 min · Up to 14 players',
  },
  {
    id: 'rmul2027_3v3',
    accent: 'cyan',
    accentHex: '#00B4D8',
    zhTitle: 'RMUL 2027 3V3 赛场',
    enTitle: 'RMUL 2027 3V3 Arena',
    zhRoster: '1重装、3步兵、7哨兵',
    enRoster: '1 Hero, 3 Infantry, 7 Sentry',
    zhSoloInfo: '12m × 8m 高校联盟赛标准场地 · 5 分钟赛制',
    enSoloInfo: '12m × 8m RMUL Standard · 5 min match',
    zhFormatInfo: '12m × 8m 高校联盟赛标准场地 · 5 分钟赛制 · 最多 8 人',
    enFormatInfo: '12m × 8m RMUL Standard · 5 min · Up to 8 players',
  },
  {
    id: 'rmul2027_1v1',
    accent: 'amber',
    accentHex: '#F4A261',
    zhTitle: 'RMUL 2027 1V1 赛场',
    enTitle: 'RMUL 2027 1V1 Arena',
    zhRoster: '3步兵',
    enRoster: '3 Infantry',
    zhSoloInfo: '5m × 5m 步兵对抗场地 · 2 分钟赛制',
    enSoloInfo: '5m × 5m Infantry Duel · 2 min match',
    zhFormatInfo: '5m × 5m 步兵对抗场地 · 2 分钟赛制 · 最多 4 人',
    enFormatInfo: '5m × 5m Infantry Duel · 2 min · Up to 4 players',
  },
  {
    id: 'lab_flat',
    accent: 'emerald',
    accentHex: '#2ECC71',
    zhTitle: '实验平地',
    enTitle: 'Flat Calibration Lab',
    zhRoster: '1重装、3/4步兵、6无人机、7哨兵、飞镖、雷达',
    enRoster: '1 Hero, 3/4 Infantry, 6 Aerial, 7 Sentry, Dart, Radar',
    zhSoloInfo: '标定网格平地 · 自由调试无时长限制',
    enSoloInfo: 'Calibration Grid · Unlimited Free Practice',
    zhFormatInfo: '标定网格平地 · 自由调试无时长限制 · 最多 8 人',
    enFormatInfo: 'Calibration Grid · Unlimited Free Practice · Up to 8 players',
  },
];

const CONTROL_RULES: ReadonlyArray<{ key: keyof LobbyRules; zh: string; en: string; multiplayerOnly?: boolean }> = [
  { key: 'allowDirectControl', zh: '允许键鼠直控', en: 'Allow Keyboard/Mouse Direct Control' },
  { key: 'allowExtraCameras', zh: '允许额外视角', en: 'Allow Extra / Free Cameras' },
  { key: 'allowManualSentryControl', zh: '允许手动控制哨兵', en: 'Allow Manual Sentry Control' },
  { key: 'allowRobotUpright', zh: '允许防翻扶正', en: 'Allow Self-Righting Recovery' },
  { key: 'allowDebugMode', zh: '允许调试模式', en: 'Allow Debug Mode' },
  { key: 'followHostRobotParams', zh: '跟随房主战车参数', en: 'Follow Host Robot Parameters', multiplayerOnly: true },
];

const INTEL_RULES: ReadonlyArray<{ key: keyof LobbyRules; zh: string; en: string }> = [
  { key: 'allowOverheadHealthBars', zh: '头顶血条显示', en: 'Overhead Health Bars' },
  { key: 'showEnemyInfo', zh: '显示敌方信息', en: 'Show Enemy Details' },
  { key: 'allowReturnToSpawn', zh: '允许返回出生点', en: 'Allow Return to Spawn' },
];

/**
 * Create Room / Solo Setup view over live Layer 0 3D Arena.
 * Strictly gates multiplayer host rules and player caps out of Solo mode.
 */
export function SoloSetupPanel() {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const controlSource = useAppStore((s) => s.controlSource);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const identity = useAppStore((s) => s.identity);
  const capabilities = useAppStore((s) => s.capabilities);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setScreen = useAppStore((s) => s.setScreen);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const setVenueId = useAppStore((s) => s.setVenueId);
  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const setSelectedTeam = useAppStore((s) => s.setSelectedTeam);
  const setSelectedRobotId = useAppStore((s) => s.setSelectedRobotId);
  const setControlSource = useAppStore((s) => s.setControlSource);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const openOverlay = useAppStore((s) => s.openOverlay);

  const [mode, setMode] = useState<CreateRoomMode>('solo');
  const [roomName, setRoomName] = useState('');
  const [roomPassword, setRoomPassword] = useState('');
  const [launching, setLaunching] = useState(false);

  const activeMeta = ARENA_CARD_LIST.find((m) => m.id === arenaId) ?? ARENA_CARD_LIST[0];
  const activeCatalogEntry = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const seats = selectedTeam === 'red' ? activeCatalogEntry?.redSeatIds ?? [3] : selectedTeam === 'blue' ? activeCatalogEntry?.blueSeatIds ?? [103] : [];
  const visibleControlRules = CONTROL_RULES.filter((r) => mode === 'multiplayer' || !r.multiplayerOnly);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (useAppStore.getState().openOverlays.settings) return;
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
      setScreen('menu');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setScreen]);

  const handleSelectArena = (nextArenaId: ArenaId) => {
    setArenaId(nextArenaId);
    void commands.previewArena?.(nextArenaId, venueId);
  };

  const handleSelectVenue = (nextVenueId: VenueId) => {
    setVenueId(nextVenueId);
    void commands.previewArena?.(arenaId, nextVenueId);
  };

  const handleLaunch = async () => {
    setLaunching(true);
    try {
      if (mode === 'multiplayer') {
        if (!identity) {
          pushToast('info', isEn ? 'Please set your player identity first' : '请先设置选手身份密钥');
          openOverlay('identityModal');
          return;
        }
        await commands.createRoom?.({
          roomName: roomName.trim() || `${identity.displayName} · ${activeCatalogEntry?.format ?? '7V7'}`,
          arenaId,
          venueId,
          password: roomPassword.trim() || undefined,
          rules: lobbyRules,
        });
        return;
      }
      if (commands.startSoloSession) {
        await commands.startSoloSession({
          arenaId,
          venueId,
          profileId: selectedProfileId,
          robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
          team: selectedTeam,
          controlSource,
        });
      } else {
        setScreen('arena');
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div
      className="relative w-full h-full flex flex-col justify-between text-[#F0F4F8] overflow-hidden"
      style={{ background: 'linear-gradient(95deg, rgba(6, 10, 17, 0.84) 0%, rgba(6, 10, 17, 0.60) 52%, rgba(6, 10, 17, 0.78) 100%)' }}
    >
      <GlobalTopChromeView showRobotPill={false} />

      <div className="flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-5 pb-3 max-w-[1200px] w-full mx-auto">
        <PageBreadcrumbBar
          breadcrumbTrail={isEn ? 'SIMMASTER  /  CREATE ROOM' : 'SimMaster  /  创建房间'}
          pageTitle={isEn ? 'Create Room' : '创建房间'}
          showBackButton={false}
          onBack={() => setScreen('menu')}
          className="mb-4 shrink-0"
        />

        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1fr_1.15fr] gap-5 overflow-hidden">
          {/* LEFT COLUMN: Arena & Venue + Initial Vehicle */}
          <div className="min-h-0 overflow-y-auto sm-scroll pr-1.5 space-y-4">
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="sm-eyebrow">{isEn ? 'ARENA & VENUE' : '战场与场馆'}</span>
                <span className="text-[11px] text-[#9BB0C9]">{isEn ? 'Click to preview' : '点击切换预览'}</span>
              </div>
              <div className="space-y-2.5">
                {ARENA_CARD_LIST.map((card) => {
                  const selected = card.id === arenaId;
                  return (
                    <button key={card.id} type="button" onClick={() => handleSelectArena(card.id)} className="block w-full text-left cursor-pointer focus:outline-none">
                      <ChamferPanel
                        accent={card.accent}
                        accentEdge="left"
                        accentColor={card.accentHex}
                        borderColor={selected ? card.accentHex : '#2C405B'}
                        surfaceColor={selected ? 'rgba(23, 36, 54, 0.90)' : 'rgba(13, 21, 34, 0.74)'}
                        showBrackets={selected}
                        cutSize={12}
                        bodyClassName="px-5 py-3.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[16.5px] font-bold text-[#F1F6FC] tracking-wide">{isEn ? card.enTitle : card.zhTitle}</span>
                          <span className="px-1.5 py-0.5 text-[10px] sm-mono font-bold border" style={{ borderColor: selected ? card.accentHex : '#334964', color: selected ? card.accentHex : '#9BB0C9', backgroundColor: selected ? `${card.accentHex}1A` : 'rgba(15,22,34,0.6)' }}>
                            {arenaCatalog.find((a) => a.id === card.id)?.format ?? 'ARENA'}
                          </span>
                        </div>
                        <div className="text-[12.5px] text-[#B3C7DC] mt-1">{isEn ? card.enRoster : card.zhRoster}</div>
                      </ChamferPanel>
                    </button>
                  );
                })}
              </div>

              <ChamferPanel accent="slate" cutSize={10} surfaceColor="rgba(15, 22, 34, 0.80)" bodyClassName="p-3.5 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[#9BB0C9]">{isEn ? 'Venue Environment' : '场馆环境'}</div>
                    <SegmentedControl<VenueId> fullWidth size="xs" value={venueId} options={[{ value: 'default_studio', label: isEn ? 'Dark Arena Hall' : '默认暗棚' }, { value: 'none', label: isEn ? 'No Venue' : '无场馆' }]} onChange={handleSelectVenue} />
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[#9BB0C9]">{isEn ? 'Session Mode' : '演练 / 联机'}</div>
                    <SegmentedControl<CreateRoomMode> fullWidth size="xs" value={mode} options={[{ value: 'solo', label: isEn ? 'Solo Practice' : '单机演练' }, { value: 'multiplayer', label: isEn ? 'Host Match' : '创建联机房间' }]} onChange={setMode} />
                  </div>
                </div>
                {mode === 'multiplayer' && (
                  <div className="pt-2.5 border-t border-[#24354B] grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-[11px] text-[#9BB0C9]">{isEn ? 'Room Name' : '房间名称'}</label>
                      <input type="text" value={roomName} onChange={(e) => setRoomName(e.target.value)} placeholder={isEn ? 'e.g. Evening 7V7 Scrim' : '例如：晚间 7V7 联训（留空自动命名）'} className="sm-input w-full" />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] text-[#9BB0C9]">{isEn ? 'Password (Optional)' : '房间密码（可选）'}</label>
                      <input type="password" value={roomPassword} onChange={(e) => setRoomPassword(e.target.value)} placeholder={isEn ? 'Leave blank for open room' : '留空则公开可加入'} className="sm-input w-full" />
                    </div>
                    <div className="sm:col-span-2 flex items-center justify-between text-[11px] text-[#9BB0C9]">
                      <span className="inline-flex items-center gap-1.5"><Users className="w-3.5 h-3.5 text-[#00B4D8]" />{isEn ? 'Public & LAN discovery' : '支持公网与局域网加入'}</span>
                      <span className="sm-mono text-[#00B4D8]">{isEn ? 'Public + LAN' : '公网 + 局域网'}</span>
                    </div>
                  </div>
                )}
              </ChamferPanel>
            </section>

            {/* Card 2: Initial Vehicle & Controls */}
            <ChamferPanel accent="slate" cutSize={10} surfaceColor="rgba(15, 22, 34, 0.80)" bodyClassName="p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-[#F0F4F8] tracking-wide">
                  <Bot className="w-3.5 h-3.5 text-[#00B4D8]" />
                  <span>{mode === 'solo' ? (isEn ? 'Initial Vehicle & Controls' : '初始战车与操控') : isEn ? 'Room Basics & Initial Vehicle' : '房间基础设置'}</span>
                </div>
                {mode === 'multiplayer' && (
                  <span className="text-[11px] sm-mono text-[#9BB0C9]">
                    {isEn ? `Max ${activeCatalogEntry?.maxMembers ?? 14} players` : `人数上限 ${activeCatalogEntry?.maxMembers ?? 14} 人`}
                  </span>
                )}
              </div>
              <div className="text-[11.5px] text-[#9BB0C9]">
                {mode === 'solo' ? (isEn ? activeMeta.enSoloInfo : activeMeta.zhSoloInfo) : isEn ? activeMeta.enFormatInfo : activeMeta.zhFormatInfo}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div className="space-y-1.5">
                  <div className="text-[11px] text-[#9BB0C9]">{isEn ? 'Initial Side' : '初始阵营 / 观战'}</div>
                  <SegmentedControl<TeamSide> fullWidth size="xs" value={selectedTeam} options={[{ value: 'red', label: t('web.solo.teamRed') }, { value: 'blue', label: t('web.solo.teamBlue') }, { value: 'spectator', label: t('web.solo.teamSpectator') }]} onChange={setSelectedTeam} />
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] text-[#9BB0C9] flex items-center gap-1"><Cpu className="w-3 h-3 text-[#00B4D8]" /><span>{t('web.solo.controlSource')}</span></div>
                  <SegmentedControl<ControlSource>
                    fullWidth
                    size="xs"
                    value={controlSource}
                    options={[
                      { value: 'direct', label: t('web.solo.directControl') },
                      { value: 'mcu', label: isEn ? 'MCU Firmware' : '单片机 MCU', disabled: !capabilities.canRunRenodeMcu, title: !capabilities.canRunRenodeMcu ? t('web.solo.mcuHint') : undefined },
                    ]}
                    onChange={setControlSource}
                  />
                </div>
              </div>

              {selectedTeam !== 'spectator' && (
                <div className="space-y-2.5 pt-1 border-t border-[#24354B]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[#9BB0C9] mr-1">{isEn ? 'Seat:' : '初始编号:'}</span>
                    {seats.map((seatId) => {
                      const active = seatId === selectedRobotId;
                      const teamHex = selectedTeam === 'red' ? '#E63946' : '#00B4D8';
                      return (
                        <button key={seatId} type="button" onClick={() => setSelectedRobotId(seatId)} className="px-2 py-0.5 text-[11px] sm-mono border transition-colors cursor-pointer" style={{ borderColor: active ? teamHex : '#334964', backgroundColor: active ? `${teamHex}28` : 'rgba(13, 21, 34, 0.7)', color: active ? '#FFFFFF' : '#9BB0C9' }}>
                          #{seatId}
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {robotCatalog.map((robot) => {
                      const active = robot.profileId === selectedProfileId;
                      const name = robot.displayNameOverride ?? t(robot.displayNameKey);
                      const summary = robot.chassisSummaryOverride ?? t(robot.chassisSummaryKey);
                      return (
                        <button key={robot.profileId} type="button" onClick={() => setSelectedProfileId(robot.profileId)} className="p-2.5 text-left border transition-colors cursor-pointer" style={{ borderColor: active ? '#00B4D8' : '#283C54', backgroundColor: active ? 'rgba(0, 180, 216, 0.14)' : 'rgba(13, 21, 34, 0.65)' }}>
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-xs font-bold text-[#F0F4F8] truncate">{name}</span>
                            {robot.isCustomImported && <span className="px-1 py-0.2 text-[9.5px] sm-mono bg-[#F4A261]/20 text-[#FAD48E]">ZIP</span>}
                          </div>
                          <div className="text-[10.5px] text-[#9BB0C9] truncate mt-0.5">{summary}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {!capabilities.canRunRenodeMcu && (
                <div className="pt-1"><CapabilityGateBadge requiredCapability="canRunRenodeMcu" labelReady={t('web.solo.mcuSimulation')} compact /></div>
              )}
            </ChamferPanel>
          </div>

          {/* RIGHT COLUMN: Arena & Match Rules */}
          <ChamferPanel accent="cyan" cutSize={14} showBrackets surfaceColor="rgba(15, 22, 34, 0.84)" borderColor="#334964" className="min-h-0 flex flex-col" bodyClassName="flex-1 min-h-0 flex flex-col p-5 overflow-y-auto sm-scroll space-y-3">
            <div className="space-y-0.5">
              <div className="sm-eyebrow">{mode === 'solo' ? (isEn ? 'SOLO OPTIONS' : '演练选项') : isEn ? 'ROOM OPTIONS' : '房间选项'}</div>
              <div className="text-[19px] font-bold text-[#F1F6FC] leading-snug">{isEn ? activeMeta.enTitle : activeMeta.zhTitle}</div>
              <div className="text-[12.5px] font-semibold text-[#F4A261]">{isEn ? activeMeta.enRoster : activeMeta.zhRoster}</div>
            </div>
            <div className="h-[1px] bg-[#253852]" />
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#9BB0C9]">
                <Shield className="w-3.5 h-3.5 text-[#00B4D8]" />
                <span>{mode === 'solo' ? (isEn ? 'Arena & Practice Rules' : '演练与赛场规则') : isEn ? 'Fair Play & Host Rules' : '公平竞技与房主规则'}</span>
              </div>
              <span className="text-[10.5px] sm-mono text-[#627893]">{isEn ? '2027 OFFICIAL' : '2027 赛制规则'}</span>
            </div>

            <div className="rounded-[4px] bg-[#101824]/70 border border-[#283C54] px-3 py-2">
              <div className="text-[12px] font-semibold text-[#EEF4FC] px-1.5 pb-1">{isEn ? 'Controls & Assist Permissions' : '操控与辅助权限'}</div>
              {visibleControlRules.map((rule, idx) => (
                <TacticalToggleRow
                  key={rule.key}
                  title={isEn ? rule.en : rule.zh}
                  checked={Boolean(lobbyRules[rule.key])}
                  onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                  showBottomDivider={idx < visibleControlRules.length - 1}
                />
              ))}
            </div>

            <div className="rounded-[4px] bg-[#101824]/70 border border-[#283C54] px-3 py-2">
              <div className="text-[12px] font-semibold text-[#EEF4FC] px-1.5 pb-1">{isEn ? 'Battlefield Intel & Return Rules' : '战场信息与回城规则'}</div>
              <div className="flex items-center justify-between gap-3 px-1.5 py-1.5 border-b border-[#1C2A3D]">
                <span className="text-[12px] text-[#B4C6DA] shrink-0">{isEn ? 'Minimap Visibility' : '小地图可见性'}</span>
                <SegmentedControl<number> size="xs" value={lobbyRules.minimapVisibility} options={[{ value: 0, label: isEn ? 'Official' : '官方规则' }, { value: 1, label: isEn ? 'Allies' : '仅己方' }, { value: 2, label: isEn ? 'Global' : '全局可见' }]} onChange={(minimapVisibility) => patchLobbyRules({ minimapVisibility })} />
              </div>
              {INTEL_RULES.map((rule, idx) => (
                <TacticalToggleRow
                  key={rule.key}
                  title={isEn ? rule.en : rule.zh}
                  checked={Boolean(lobbyRules[rule.key])}
                  onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                  showBottomDivider={idx < INTEL_RULES.length - 1}
                />
              ))}
            </div>
          </ChamferPanel>
        </div>

        <div className="shrink-0 flex items-center justify-between gap-3 pt-3.5">
          <span className="text-xs text-[#9BB0C9] truncate">
            {mode === 'solo' ? (isEn ? 'Solo practice session' : '单机演练，立即进入赛场') : isEn ? 'Creates room with 6-digit invite code' : '创建房间并生成 6 位房间号'}
          </span>
          <div className="flex items-center gap-3 shrink-0">
            <TacticalButton variant="ghost" size="md" className="min-w-[108px]" onClick={() => setScreen('menu')}>{isEn ? 'Back' : '返回'}</TacticalButton>
            <TacticalButton variant="amber" size="md" loading={launching} className="min-w-[156px]" leftIcon={<Play className="w-3.5 h-3.5 fill-current" />} onClick={() => void handleLaunch()}>
              {mode === 'solo' ? (isEn ? 'Enter Arena' : '进入赛场') : isEn ? 'Create & Enter' : '创建并进入'}
            </TacticalButton>
          </div>
        </div>
      </div>

      <ControlHintStrip context="create-room" />
    </div>
  );
}

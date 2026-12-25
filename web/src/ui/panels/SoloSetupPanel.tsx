import React, { useEffect, useState } from 'react';
import { Play, Shield, Users } from 'lucide-react';
import type { ArenaId, LobbyRules } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  ChamferPanel,
  ControlHintStrip,
  PageBreadcrumbBar,
  SegmentedControl,
  TacticalButton,
  TacticalToggleRow,
  type ChamferAccent,
} from '@/ui/common';
import { getArenaDimensions, getMinimapImageUrl } from '@/ui/hud';

type MatchNetworkMode = 'solo' | 'multiplayer';

interface ArenaCardMeta {
  id: ArenaId;
  accent: ChamferAccent;
  accentHex: string;
  zhTitle: string;
  enTitle: string;
  zhRoster: string;
  enRoster: string;
  hasMinimapImage: boolean;
}

const ARENA_CARD_LIST: ArenaCardMeta[] = [
  {
    id: 'rmuc2027_7v7',
    accent: 'red',
    accentHex: '#E63946',
    zhTitle: 'RMUC 2027 7V7 赛场',
    enTitle: 'RMUC 2027 7V7 Arena',
    zhRoster: '1重装、3/4步兵、6无人机、7哨兵、飞镖、雷达',
    enRoster: '1 Heavy, 3/4 Infantry, 6 Aerial, 7 Sentry, Dart, Radar',
    hasMinimapImage: true,
  },
  {
    id: 'rmul2027_3v3',
    accent: 'cyan',
    accentHex: '#00B4D8',
    zhTitle: 'RMUL 2027 3V3 赛场',
    enTitle: 'RMUL 2027 3V3 Arena',
    zhRoster: '1重装、3步兵、7哨兵',
    enRoster: '1 Heavy, 3 Infantry, 7 Sentry',
    hasMinimapImage: true,
  },
  {
    id: 'rmul2027_1v1',
    accent: 'amber',
    accentHex: '#F4A261',
    zhTitle: 'RMUL 2027 1V1 赛场',
    enTitle: 'RMUL 2027 1V1 Arena',
    zhRoster: '3步兵',
    enRoster: '3 Infantry',
    hasMinimapImage: true,
  },
  {
    id: 'lab_flat',
    accent: 'emerald',
    accentHex: '#2ECC71',
    zhTitle: '实验平地',
    enTitle: 'Flat Calibration Lab',
    zhRoster: '1重装、3/4步兵、6无人机、7哨兵、飞镖、雷达',
    enRoster: '1 Heavy, 3/4 Infantry, 6 Aerial, 7 Sentry, Dart, Radar',
    hasMinimapImage: false,
  },
];

const CONTROL_RULES: ReadonlyArray<{ key: keyof LobbyRules; zh: string; en: string }> = [
  { key: 'allowDirectControl', zh: '允许游戏直控', en: 'Allow Direct Control' },
  { key: 'followHostRobotParams', zh: '机器人参数跟随房主/管理员', en: 'Follow Host / Admin Robot Parameters' },
  { key: 'allowManualSentryControl', zh: '哨兵手动控制', en: 'Manual Sentry Control' },
  { key: 'allowRobotUpright', zh: '允许一键扶正', en: 'Allow One-Key Upright' },
  { key: 'allowReturnToSpawn', zh: '允许一键回出生点', en: 'Allow Return to Spawn' },
  { key: 'allowDebugMode', zh: '允许调试模式', en: 'Allow Debug Mode' },
];

const VISION_RULES: ReadonlyArray<{ key: keyof LobbyRules; zh: string; en: string }> = [
  { key: 'allowOverheadHealthBars', zh: '头顶血条', en: 'Overhead Health Bars' },
  { key: 'showEnemyInfo', zh: '查看对方信息', en: 'Show Enemy Details' },
];

/**
 * Start Match view over live Layer 0 3D Arena.
 * Matches native layout: left pure arena selector, right minimap preview + network toggle + fairness rules.
 * Players always enter as Spectator and press P inside the arena to log into a robot seat.
 */
export function SoloSetupPanel() {
  const { language } = useI18n();
  const isEn = language === 'en-US';

  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setScreen = useAppStore((s) => s.setScreen);
  const setArenaId = useAppStore((s) => s.setArenaId);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const requestIdentityThen = useAppStore((s) => s.requestIdentityThen);

  const [networkMode, setNetworkMode] = useState<MatchNetworkMode>('solo');
  const [roomName, setRoomName] = useState('');
  const [roomPassword, setRoomPassword] = useState('');
  const [launching, setLaunching] = useState(false);

  const activeMeta = ARENA_CARD_LIST.find((m) => m.id === arenaId) ?? ARENA_CARD_LIST[0];
  const activeCatalogEntry = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const dims = getArenaDimensions(arenaId);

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

  const executeCreateMultiplayerRoom = async () => {
    const curIdentity = useAppStore.getState().identity;
    const ownerName = curIdentity?.displayName || 'Player';
    setLaunching(true);
    try {
      await commands.createRoom?.({
        roomName: roomName.trim() || `${ownerName} · ${activeCatalogEntry?.format ?? '7V7'}`,
        arenaId,
        venueId,
        password: roomPassword.trim() || undefined,
        rules: lobbyRules,
      });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  const handleLaunch = async () => {
    if (networkMode === 'multiplayer') {
      requestIdentityThen(() => {
        void executeCreateMultiplayerRoom();
      });
      return;
    }

    setLaunching(true);
    try {
      if (commands.startSoloSession) {
        await commands.startSoloSession({
          arenaId,
          venueId,
          profileId: selectedProfileId,
          robotId: 0,
          team: 'spectator',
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
      style={{
        background:
          'linear-gradient(95deg, rgba(6, 10, 17, 0.84) 0%, rgba(6, 10, 17, 0.60) 52%, rgba(6, 10, 17, 0.78) 100%)',
      }}
    >
      <GlobalTopChromeView showRobotPill={false} />

      <div className="flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-4 pb-2 max-w-[1200px] w-full mx-auto">
        <PageBreadcrumbBar
          breadcrumbTrail={isEn ? 'SIMMASTER  /  START MATCH' : 'SimMaster  /  开始比赛'}
          pageTitle={isEn ? 'Start Match' : '开始比赛'}
          showBackButton={false}
          onBack={() => setScreen('menu')}
          className="mb-2.5 shrink-0"
        />

        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[0.95fr_1.2fr] gap-5 overflow-hidden">
          {/* LEFT COLUMN: Clean 4-Arena Selector (1:1 Native Layout) */}
          <div className="min-h-0 overflow-y-auto sm-scroll pr-1.5 space-y-2.5">
            <div className="flex items-center justify-between pb-0.5">
              <span className="sm-eyebrow">{isEn ? 'SELECT ARENA' : '选择赛场'}</span>
              <span className="text-[11px] text-[#9BB0C9]">{isEn ? 'Live 3D preview' : '点击切换预览'}</span>
            </div>

            {ARENA_CARD_LIST.map((card) => {
              const selected = card.id === arenaId;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => handleSelectArena(card.id)}
                  className="block w-full text-left cursor-pointer focus:outline-none"
                >
                  <ChamferPanel
                    accent={card.accent}
                    accentEdge="left"
                    accentColor={card.accentHex}
                    borderColor={selected ? card.accentHex : '#2C405B'}
                    surfaceColor={selected ? 'rgba(23, 36, 54, 0.90)' : 'rgba(13, 21, 34, 0.74)'}
                    showBrackets={selected}
                    cutSize={12}
                    bodyClassName="px-5 py-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[17px] font-bold text-[#F1F6FC] tracking-wide">
                        {isEn ? card.enTitle : card.zhTitle}
                      </span>
                      <span
                        className="px-1.5 py-0.5 text-[10px] sm-mono font-bold border"
                        style={{
                          borderColor: selected ? card.accentHex : '#334964',
                          color: selected ? card.accentHex : '#9BB0C9',
                          backgroundColor: selected ? `${card.accentHex}1A` : 'rgba(15,22,34,0.6)',
                        }}
                      >
                        {arenaCatalog.find((a) => a.id === card.id)?.format ?? 'ARENA'}
                      </span>
                    </div>
                    <div className="text-[12.5px] text-[#B3C7DC] mt-1.5">
                      {isEn ? card.enRoster : card.zhRoster}
                    </div>
                  </ChamferPanel>
                </button>
              );
            })}
          </div>

          {/* RIGHT COLUMN: Minimap Preview + Network Mode + Native Fairness Rules */}
          <ChamferPanel
            accent="cyan"
            cutSize={14}
            showBrackets
            surfaceColor="rgba(15, 22, 34, 0.86)"
            borderColor="#334964"
            className="min-h-0 flex flex-col"
            bodyClassName="flex-1 min-h-0 flex flex-col px-4 py-3 overflow-y-auto sm-scroll space-y-2"
          >
            {/* Arena Title + Tactical Minimap Preview */}
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_196px] gap-3 items-center">
              <div className="space-y-0.5 min-w-0">
                <div className="sm-eyebrow">{isEn ? 'MATCH OPTIONS' : '房间选项'}</div>
                <div className="text-[17px] font-bold text-[#F1F6FC] leading-snug truncate">
                  {isEn ? activeMeta.enTitle : activeMeta.zhTitle}
                </div>
                <div className="text-[11.5px] font-semibold text-[#F4A261]">
                  {isEn ? activeMeta.enRoster : activeMeta.zhRoster}
                </div>
                <div className="text-[10.5px] sm-mono text-[#88A2BF]">
                  {dims.widthM}m × {dims.depthM}m ·{' '}
                  {isEn ? 'Spectator entry (press P to join a seat)' : '默认观众入场，按 P 登录战车'}
                </div>
              </div>

              <div
                data-start-match-minimap-preview={arenaId}
                className="relative w-full h-[84px] rounded-[4px] overflow-hidden border border-[#2C4461] bg-[#070D17] flex items-center justify-center shrink-0"
              >
                {activeMeta.hasMinimapImage ? (
                  <img
                    src={getMinimapImageUrl(arenaId)}
                    alt={isEn ? activeMeta.enTitle : activeMeta.zhTitle}
                    className="w-full h-full object-contain p-1 select-none"
                    draggable={false}
                  />
                ) : (
                  <div
                    className="w-full h-full flex flex-col items-center justify-center gap-1 text-[#7B97B8]"
                    style={{
                      backgroundImage:
                        'linear-gradient(to right, rgba(56,189,248,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(56,189,248,0.12) 1px, transparent 1px)',
                      backgroundSize: '18px 18px',
                    }}
                  >
                    <span className="text-[11px] sm-mono font-semibold text-[#9EC5E6]">
                      {dims.widthM}m × {dims.depthM}m
                    </span>
                    <span className="text-[10px] text-[#7D9BB8]">
                      {isEn ? 'Flat Calibration Grid' : '标定平地网格'}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="h-[1px] bg-[#253852]" />

            {/* Network Mode (Unified: Off vs Open Multiplayer) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[12px] font-medium text-[#B4C6DA] shrink-0">
                  {isEn ? 'Multiplayer' : '联机模式'}
                </span>
                <div className="w-[248px] max-w-full">
                  <SegmentedControl<MatchNetworkMode>
                    fullWidth
                    size="xs"
                    value={networkMode}
                    options={[
                      { value: 'solo', label: isEn ? 'Offline Solo' : '关闭联机' },
                      { value: 'multiplayer', label: isEn ? 'Open Match' : '开放联机' },
                    ]}
                    onChange={setNetworkMode}
                  />
                </div>
              </div>

              {networkMode === 'multiplayer' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-2.5 rounded-[4px] bg-[#0C1422]/85 border border-[#24374F]">
                  <div className="space-y-1">
                    <label className="block text-[11px] text-[#9BB0C9]">
                      {isEn ? 'Room Name (Optional)' : '房间名称（可选）'}
                    </label>
                    <input
                      type="text"
                      value={roomName}
                      onChange={(e) => setRoomName(e.target.value)}
                      placeholder={isEn ? 'Auto-named if blank' : '留空自动命名'}
                      className="sm-input w-full"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-[11px] text-[#9BB0C9]">
                      {isEn ? 'Password (Optional)' : '房间密码（可选）'}
                    </label>
                    <input
                      type="password"
                      value={roomPassword}
                      onChange={(e) => setRoomPassword(e.target.value)}
                      placeholder={isEn ? 'Public if blank' : '留空公开加入'}
                      className="sm-input w-full"
                    />
                  </div>
                  <div className="sm:col-span-2 flex items-center justify-between text-[11px] text-[#8DA5C0]">
                    <span className="inline-flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5 text-[#00B4D8]" />
                      {isEn ? 'Auto direct/relay discovery with 6-digit code' : '自动生成 6 位房间号，局域网与公网自动直连'}
                    </span>
                    <span className="sm-mono text-[#7CE6FC]">
                      {isEn ? `Up to ${activeCatalogEntry?.maxMembers ?? 14}` : `最多 ${activeCatalogEntry?.maxMembers ?? 14} 人`}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Fairness Settings (1:1 Native Grouping) */}
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#9BB0C9]">
              <Shield className="w-3.5 h-3.5 text-[#00B4D8]" />
              <span>{isEn ? 'Fairness Settings' : '公平性设置'}</span>
            </div>

            <div className="rounded-[4px] bg-[#101824]/70 border border-[#283C54] px-3 py-1">
              <div className="text-[11.5px] font-semibold text-[#EEF4FC] px-1.5 pb-0.5">
                {isEn ? 'Match & Control Rules' : '对战与控制规则'}
              </div>
              {CONTROL_RULES.map((rule, idx) => (
                <TacticalToggleRow
                  key={rule.key}
                  title={isEn ? rule.en : rule.zh}
                  checked={Boolean(lobbyRules[rule.key])}
                  onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                  showBottomDivider={idx < CONTROL_RULES.length - 1}
                  className="!h-[26px]"
                />
              ))}
            </div>

            <div className="rounded-[4px] bg-[#101824]/70 border border-[#283C54] px-3 py-1">
              <div className="text-[11.5px] font-semibold text-[#EEF4FC] px-1.5 pb-0.5">
                {isEn ? 'Vision Assist' : '视野增强'}
              </div>
              <div className="flex items-center justify-between gap-3 px-1.5 py-1 border-b border-[#1C2A3D]">
                <span className="text-[12px] text-[#B4C6DA] shrink-0">
                  {isEn ? 'Minimap' : '小地图'}
                </span>
                <SegmentedControl<number>
                  size="xs"
                  value={lobbyRules.minimapVisibility}
                  options={[
                    { value: 0, label: isEn ? 'Off' : '关闭' },
                    { value: 1, label: isEn ? 'Allies' : '仅己方' },
                    { value: 2, label: isEn ? 'Both' : '双方' },
                  ]}
                  onChange={(minimapVisibility) => patchLobbyRules({ minimapVisibility })}
                />
              </div>
              {VISION_RULES.map((rule, idx) => (
                <TacticalToggleRow
                  key={rule.key}
                  title={isEn ? rule.en : rule.zh}
                  checked={Boolean(lobbyRules[rule.key])}
                  onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                  showBottomDivider={idx < VISION_RULES.length - 1}
                  className="!h-[26px]"
                />
              ))}
            </div>
          </ChamferPanel>
        </div>

        <div className="shrink-0 flex items-center justify-end gap-3 pt-2.5">
          <TacticalButton
            variant="ghost"
            size="md"
            className="min-w-[108px]"
            onClick={() => setScreen('menu')}
          >
            {isEn ? 'Back' : '返回'}
          </TacticalButton>
          <TacticalButton
            variant="amber"
            size="md"
            loading={launching}
            className="min-w-[156px]"
            leftIcon={<Play className="w-3.5 h-3.5 fill-current" />}
            onClick={() => void handleLaunch()}
          >
            {networkMode === 'solo'
              ? isEn
                ? 'Start Match'
                : '开始进入'
              : isEn
                ? 'Open & Enter'
                : '开房并进入'}
          </TacticalButton>
        </div>
      </div>

      <ControlHintStrip context="create-room" />
    </div>
  );
}

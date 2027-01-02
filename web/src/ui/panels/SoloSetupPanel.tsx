import { useEffect, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { preferredRoomName, rememberRoomName, savedRoomName } from '@/app/roomNamePreferences';
import { CONTROL_RULES, VISION_RULES } from '@/ui/arena/room/fairnessRules';
import { RoomNameInput } from '@/ui/arena/room/RoomNameInput';
import { getDefaultLobbyRulesForMode, type ArenaId, type MinimapVisibilityMode } from '@/contracts';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import './handheldMenus.css';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import { robotZipDrop } from '@/ui/common/robotZipDrop';
import {
  ChamferPanel,
  ControlHintStrip,
  PageBreadcrumbBar,
  SegmentedControl,
  TacticalButton,
  TacticalToggleRow,
  type ChamferAccent,
} from '@/ui/common';
import { minimapOptions } from '@/ui/hud/utils/minimapMath';
import { useMinimapImageUrl } from '@/ui/hud/useMinimapImageUrl';

type MatchNetworkMode = 'solo' | 'multiplayer';

interface ArenaCardMeta {
  id: ArenaId;
  accent: ChamferAccent;
  accentHex: string;
  zhTitle: string;
  enTitle: string;
  zhRoster: string;
  enRoster: string;
  minimapAspectClass: string;
  minimapWidthClass: string;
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
    minimapAspectClass: 'aspect-[28/15]',
    minimapWidthClass: 'w-[161px]',
  },
  {
    id: 'rmul2027_3v3',
    accent: 'cyan',
    accentHex: '#00B4D8',
    zhTitle: 'RMUL 2027 3V3 赛场',
    enTitle: 'RMUL 2027 3V3 Arena',
    zhRoster: '1重装、3步兵、7哨兵',
    enRoster: '1 Heavy, 3 Infantry, 7 Sentry',
    minimapAspectClass: 'aspect-[3/2]',
    minimapWidthClass: 'w-[138px]',
  },
  {
    id: 'rmul2027_1v1',
    accent: 'amber',
    accentHex: '#F4A261',
    zhTitle: 'RMUL 2027 1V1 赛场',
    enTitle: 'RMUL 2027 1V1 Arena',
    zhRoster: '3步兵',
    enRoster: '3 Infantry',
    minimapAspectClass: 'aspect-square',
    minimapWidthClass: 'w-[92px]',
  },
  {
    id: 'lab_flat',
    accent: 'emerald',
    accentHex: '#2ECC71',
    zhTitle: '实验平地',
    enTitle: 'Flat Calibration Lab',
    zhRoster: '1重装、3/4步兵、6无人机、7哨兵、飞镖、雷达',
    enRoster: '1 Heavy, 3/4 Infantry, 6 Aerial, 7 Sentry, Dart, Radar',
    minimapAspectClass: 'aspect-square',
    minimapWidthClass: 'w-[92px]',
  },
];

/**
 * Start Match view over live Layer 0 3D Arena.
 * Matches native layout: left pure arena selector, right minimap preview + network toggle + unified fairness card.
 * Players always enter as Spectator and press P inside the arena to log into a robot seat.
 */
export function SoloSetupPanel() {
  const handheld = useMobileArena();
  const { language, t } = useI18n();
  const isEn = language === 'en-US';

  // Editing this card must not switch the live background or the engine's active scene.
  const [arenaId, setArenaId] = useState(() => useAppStore.getState().arenaId);
  const minimapUrl = useMinimapImageUrl(arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setScreen = useAppStore((s) => s.setScreen);
  const setLobbyRules = useAppStore((s) => s.setLobbyRules);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const requestIdentityThen = useAppStore((s) => s.requestIdentityThen);

  const [networkMode, setNetworkMode] = useState<MatchNetworkMode>('solo');
  const [roomName, setRoomName] = useState(() => savedRoomName());
  const [roomPassword, setRoomPassword] = useState('');
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);

  const activeMeta = ARENA_CARD_LIST.find((m) => m.id === arenaId) ?? ARENA_CARD_LIST[0];

  useEffect(() => {
    setLobbyRules(getDefaultLobbyRulesForMode(useAppStore.getState().arenaId, false));
  }, [setLobbyRules]);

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
    setLobbyRules(getDefaultLobbyRulesForMode(nextArenaId, networkMode === 'multiplayer'));
  };

  const handleNetworkModeChange = (nextMode: MatchNetworkMode) => {
    setNetworkMode(nextMode);
    setLobbyRules(getDefaultLobbyRulesForMode(arenaId, nextMode === 'multiplayer'));
  };

  const executeCreateMultiplayerRoom = async (ownerName: string) => {
    if (launchingRef.current) return;
    launchingRef.current = true;
    setLaunching(true);
    try {
      const customName = rememberRoomName(roomName);
      await commands.createRoom?.({
        roomName: preferredRoomName(ownerName, customName),
        arenaId,
        venueId,
        password: roomPassword.trim() || undefined,
        rules: lobbyRules,
      });
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '创建房间失败，请稍后重试'));
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  };

  const handleLaunch = async () => {
    if (launching || launchingRef.current) return;
    if (networkMode === 'multiplayer') {
      requestIdentityThen((identity) => executeCreateMultiplayerRoom(identity.displayName));
      return;
    }

    launchingRef.current = true;
    setLaunching(true);
    try {
      useAppStore.getState().setCurrentRoom(null);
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
      pushToast('error', localizeRuntimeError(err, '进入赛场失败，请稍后重试'));
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  };

  return (
    <div data-handheld-menu={handheld ? 'start' : undefined}
      className="relative w-full h-full flex flex-col justify-between text-[#F0F4F8] overflow-hidden"
      {...robotZipDrop(commands.importRobotZip)}
      style={{
        background:
          'linear-gradient(95deg, rgba(6, 10, 17, 0.84) 0%, rgba(6, 10, 17, 0.60) 52%, rgba(6, 10, 17, 0.78) 100%)',
      }}
    >
      <GlobalTopChromeView showRobotPill={false} />

      <div data-menu-content className="flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-4 pb-2 max-w-[1200px] w-full mx-auto">
        <PageBreadcrumbBar
          breadcrumbTrail={isEn ? 'SimMaster  /  Start Match' : 'SimMaster  /  开始比赛'}
          pageTitle={isEn ? 'Start Match' : '开始比赛'}
          backLabel={isEn ? 'Back' : '返回'}
          showBackButton
          onBack={() => setScreen('menu')}
          className="mb-2.5 shrink-0"
        />

        <div
          data-menu-grid
          className={`flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[0.95fr_1.2fr] gap-5 ${
            handheld
              ? 'overflow-hidden'
              : 'overflow-y-auto lg:overflow-hidden sm-scroll content-start lg:content-stretch pr-0.5 lg:pr-0'
          }`}
        >
          {/* LEFT COLUMN: Clean 4-Arena Selector (1:1 Native Layout) */}
          <div className={`${handheld ? 'min-h-0 overflow-y-auto' : 'lg:min-h-0 lg:overflow-y-auto'} sm-scroll pr-1.5 space-y-2.5`}>
            <div className="pb-0.5">
              <span className="sm-eyebrow">{isEn ? 'SELECT ARENA' : '选择赛场'}</span>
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
                    <div className="text-[17px] font-bold text-[#F1F6FC] tracking-wide">
                      {isEn ? card.enTitle : card.zhTitle}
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
            className={`${handheld ? 'min-h-0' : 'lg:min-h-0'} flex flex-col`}
            bodyClassName={`sm-match-options flex-1 ${handheld ? 'min-h-0 overflow-y-auto' : 'lg:min-h-0 lg:overflow-y-auto'} flex flex-col px-5 py-3.5 sm-scroll space-y-2.5`}
          >
            {/* Arena Title + Aspect-Exact Minimap Preview (Zero Letterboxing) */}
            <div className="flex items-center justify-between gap-4">
              <div className="space-y-1 min-w-0 flex-1">
                <div className="sm-eyebrow">{isEn ? 'MATCH OPTIONS' : '房间选项'}</div>
                <div className="text-[18px] font-bold text-[#F1F6FC] leading-snug truncate">
                  {isEn ? activeMeta.enTitle : activeMeta.zhTitle}
                </div>
                <div className="text-[12px] font-semibold text-[#F4A261]">
                  {isEn ? activeMeta.enRoster : activeMeta.zhRoster}
                </div>
              </div>

              <div
                data-start-match-minimap-preview={arenaId}
                className={`relative ${activeMeta.minimapWidthClass} ${activeMeta.minimapAspectClass} rounded-[3px] overflow-hidden border border-[#2A3F5A] bg-[#070D17] shrink-0`}
                style={{
                  backgroundImage:
                    'linear-gradient(to right, rgba(56,189,248,0.10) 1px, transparent 1px), linear-gradient(to bottom, rgba(56,189,248,0.10) 1px, transparent 1px)',
                  backgroundSize: '16px 16px',
                }}
              >
                {minimapUrl && <img
                  src={minimapUrl}
                  alt={isEn ? activeMeta.enTitle : activeMeta.zhTitle}
                  className="block w-full h-full object-cover select-none"
                  decoding="async"
                  draggable={false}
                />}
              </div>
            </div>

            <div className="h-[1px] bg-[#22344B]" />

            {/* Network Mode (Unified: Offline Solo vs Open Multiplayer) */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-4">
                <span className="text-[12.5px] font-medium text-[#B4C6DA] shrink-0">
                  {isEn ? 'Multiplayer' : '联机模式'}
                </span>
                <div data-match-network-mode className="w-[260px] max-w-full">
                  <SegmentedControl<MatchNetworkMode>
                    fullWidth
                    size="xs"
                    value={networkMode}
                    options={[
                      { value: 'solo', label: isEn ? 'Offline Solo' : '关闭联机' },
                      { value: 'multiplayer', label: isEn ? 'Open Match' : '开放联机' },
                    ]}
                    onChange={handleNetworkModeChange}
                  />
                </div>
              </div>

              {networkMode === 'multiplayer' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-2.5 rounded-[4px] bg-[#0B121F]/70 border border-[#24364E]">
                  <label className="block min-w-0 space-y-1">
                    <span className="block text-[11px] text-[#95ABC6]">
                      {t('web.room.optionalName')}
                    </span>
                    <RoomNameInput
                      value={roomName}
                      onChange={setRoomName}
                      onBlur={rememberRoomName}
                      disabled={launching}
                      className="sm-input w-full"
                    />
                  </label>
                  <label className="block min-w-0 space-y-1">
                    <span className="block text-[11px] text-[#95ABC6]">
                      {t('createRoom.PasswordOptional')}
                    </span>
                    <input
                      type="password"
                      value={roomPassword}
                      onChange={(e) => setRoomPassword(e.target.value)}
                      placeholder={isEn ? 'Public if blank' : '留空公开加入'}
                      className="sm-input w-full"
                    />
                  </label>
                </div>
              )}
            </div>

            {/* Fairness Settings: External Flush-Left Label + Single Clean Container */}
            <div className="space-y-1.5">
              <div
                data-fairness-heading
                className="text-[12px] font-medium text-[#95ABC6]"
              >
                {isEn ? 'Fairness Settings' : '公平性设置'}
              </div>

              <div
                data-fairness-container
                className="rounded-[4px] bg-[#0B121F]/70 border border-[#24364E] px-4 py-3"
              >
                <div className="text-[12px] font-semibold text-[#EEF4FC] pb-1">
                  {t('web.room.rulesCardControls')}
                </div>
                {CONTROL_RULES.map((rule, idx) => (
                  <TacticalToggleRow
                    key={rule.key}
                    flush
                    title={t(rule.i18nKey)}
                    checked={lobbyRules[rule.key]}
                    onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                    showBottomDivider={idx < CONTROL_RULES.length - 1}
                    className="!h-[29px]"
                  />
                ))}

                <div className="my-2.5 border-t border-[#22344D]" />

                <div className="text-[12px] font-semibold text-[#EEF4FC] pb-1">
                  {isEn ? 'Vision Assist' : '视野增强'}
                </div>
                <div className="flex items-center justify-between gap-3 py-1.5 border-b border-[#1D2D42]/80">
                  <span className="text-[12px] text-[#B4C6DA] shrink-0">
                    {isEn ? 'Minimap' : '小地图'}
                  </span>
                  <div className="w-[240px] max-w-full">
                    <SegmentedControl<MinimapVisibilityMode>
                      fullWidth
                      size="xs"
                      value={lobbyRules.minimapVisibility}
                      options={minimapOptions(t)}
                      onChange={(minimapVisibility) => patchLobbyRules({ minimapVisibility })}
                    />
                  </div>
                </div>
                {VISION_RULES.map((rule, idx) => (
                  <TacticalToggleRow
                    key={rule.key}
                    flush
                    title={t(rule.i18nKey)}
                    checked={lobbyRules[rule.key]}
                    onChange={(v) => patchLobbyRules({ [rule.key]: v })}
                    showBottomDivider={idx < VISION_RULES.length - 1}
                    className="!h-[29px]"
                  />
                ))}
              </div>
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
            data-start-match-confirm
            onClick={() => void handleLaunch()}
          >
            {networkMode === 'solo'
              ? isEn
                ? 'Start Match'
                : '开始进入'
              : isEn
                ? 'Create & Join Room'
                : '创建房间并加入'}
          </TacticalButton>
        </div>
      </div>

      <div className="relative shrink-0">
        <ControlHintStrip context="create-room" />
        <div
          data-solo-spectator-hint
          className="pointer-events-none absolute inset-y-0 left-6 sm:left-9 flex items-center text-[11.5px] text-[#7F97B4] select-none max-w-[calc(100%-220px)] truncate"
        >
          {handheld
            ? (isEn ? 'Join as spectator · Tap P to select a seat' : '默认观战，点 P 选择席位')
            : (isEn ? 'Spectator entry by default · Press P in arena to log into a robot' : '默认观众入场，按 P 登录战车')}
        </div>
      </div>
    </div>
  );
}

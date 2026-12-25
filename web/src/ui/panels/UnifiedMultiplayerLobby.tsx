import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  Fingerprint,
  Link2,
  Lock,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Server,
  Settings2,
  Shield,
  ShieldCheck,
  Trash2,
  Users,
  Wifi,
  X,
} from 'lucide-react';
import {
  DEFAULT_LOBBY_RULES,
  type ArenaId,
  type LobbyRules,
  type PeerConnectionPath,
  type RoomDirectoryEntry,
  type RoomSourceKind,
  type TurnConfig,
  type VenueId,
} from '@/contracts';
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
} from '@/ui/common';

type SourceFilter = 'all' | 'webrtc' | 'lan';

function defaultProbeWebSocket(
  url: string,
  timeoutMs = 4000,
): Promise<{ ok: boolean; latencyMs: number | null }> {
  return new Promise((resolve) => {
    const start = performance.now();
    let settled = false;
    let ws: WebSocket | null = null;

    const finish = (ok: boolean, latencyMs: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // Ignore close errors
      }
      resolve({ ok, latencyMs });
    };

    const timer = window.setTimeout(() => finish(false, null), timeoutMs);
    try {
      ws = new WebSocket(url);
      ws.onopen = () => finish(true, Math.max(1, Math.round(performance.now() - start)));
      ws.onerror = () => finish(false, null);
    } catch {
      finish(false, null);
    }
  });
}

function formatArenaBadge(format: string, isEn: boolean): string {
  if (format === 'LAB') return isEn ? 'Flat' : '平地';
  return format;
}

/**
 * 1:1 Web port of native `SimMaster.Shell.Views.JoinMatchView` + Joined Room Roster:
 * Translucent scrim over live Layer 0 3D arena, `PageBreadcrumbBar`, unified room browser
 * merging WebRTC public + mDNS offline LAN + LAN-WS rooms, 6-digit quick join, Identity badge,
 * Relay/TURN gear popover, joined room roster with path badges & host/acting-host indicators,
 * and persistent bottom `ControlHintStrip`.
 */
export function UnifiedMultiplayerLobby() {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const screen = useAppStore((s) => s.screen);
  const rooms = useAppStore((s) => s.rooms);
  const currentRoom = useAppStore((s) => s.currentRoom);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const venueCatalog = useAppStore((s) => s.venueCatalog);
  const identity = useAppStore((s) => s.identity);
  const relays = useAppStore((s) => s.relays);
  const turnConfig = useAppStore((s) => s.turnConfig);
  const capabilities = useAppStore((s) => s.capabilities);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setScreen = useAppStore((s) => s.setScreen);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const updateRelayProbe = useAppStore((s) => s.updateRelayProbe);
  const patchTurnConfig = useAppStore((s) => s.patchTurnConfig);
  const setLanWebServerStatus = useAppStore((s) => s.setLanWebServerStatus);

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [quickCode, setQuickCode] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [shareCodeInput, setShareCodeInput] = useState('');
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showNetworkDrawer, setShowNetworkDrawer] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Create room dialog state
  const [newRoomName, setNewRoomName] = useState('');
  const [newArenaId, setNewArenaId] = useState<ArenaId>('rmuc2027_7v7');
  const [newVenueId, setNewVenueId] = useState<VenueId>('default_studio');
  const [newPassword, setNewPassword] = useState('');
  const [newRules, setNewRules] = useState<LobbyRules>({ ...DEFAULT_LOBBY_RULES });

  // Relay input
  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('nostr');
  const [newRelayUrl, setNewRelayUrl] = useState('');

  // Join password modal
  const [passwordTargetRoom, setPasswordTargetRoom] = useState<RoomDirectoryEntry | null>(null);
  const [passwordDraft, setPasswordDraft] = useState('');

  // Room state + QR
  const [selfReady, setSelfReady] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [lanToggleBusy, setLanToggleBusy] = useState(false);

  const primaryLanUrl =
    lanWebServerStatus.urls[0] ?? `http://127.0.0.1:${lanWebServerStatus.port || 18080}`;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (useAppStore.getState().openOverlays.settings) return;
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (passwordTargetRoom) {
        setPasswordTargetRoom(null);
      } else if (showCreateDialog) {
        setShowCreateDialog(false);
      } else if (showNetworkDrawer) {
        setShowNetworkDrawer(false);
      } else if (screen !== 'room') {
        setScreen('menu');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [passwordTargetRoom, showCreateDialog, showNetworkDrawer, screen, setScreen]);

  useEffect(() => {
    if (!lanWebServerStatus.enabled || !primaryLanUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(primaryLanUrl, {
      margin: 1,
      width: 176,
      color: { dark: '#0b121e', light: '#f8fafc' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [lanWebServerStatus.enabled, primaryLanUrl]);

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      pushToast('success', t('web.common.copied'));
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      pushToast('info', text);
    }
  };

  const sourceBadge = (source: RoomSourceKind) => {
    if (source === 'webrtc-public') {
      return (
        <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#00B4D8]/16 text-[#6CE4FC] border border-[#00B4D8]/45">
          {isEn ? 'Public WebRTC' : '公网 WebRTC'}
        </span>
      );
    }
    if (source === 'lan-ws') {
      return (
        <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#38BDF8]/16 text-[#BAE6FD] border border-[#38BDF8]/45">
          {isEn ? 'LAN Direct' : '局域网直连'}
        </span>
      );
    }
    return (
      <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#2ECC71]/16 text-[#7CF0A8] border border-[#2ECC71]/45">
        {isEn ? 'Offline LAN mDNS' : '离线局域网 mDNS'}
      </span>
    );
  };

  const transportBadge = (path: PeerConnectionPath) => {
    const map: Record<PeerConnectionPath, { zh: string; en: string; cls: string }> = {
      'local-host': { zh: '本机房主', en: 'Local Host', cls: 'bg-[#162030] text-[#F0F4F8] border-[#4A6A8F]' },
      'lan-direct': { zh: '局域网直连', en: 'LAN Direct', cls: 'bg-[#2ECC71]/16 text-[#7CF0A8] border-[#2ECC71]/45' },
      'ipv6-direct': { zh: 'IPv6', en: 'IPv6 Direct', cls: 'bg-[#00B4D8]/16 text-[#7CE7FC] border-[#00B4D8]/45' },
      'ipv4-stun': { zh: 'IPv4打洞', en: 'IPv4 STUN', cls: 'bg-[#38BDF8]/16 text-[#BAE6FD] border-[#38BDF8]/45' },
      'turn-relay': { zh: 'TURN', en: 'TURN Relay', cls: 'bg-[#F4A261]/16 text-[#FAD48E] border-[#F4A261]/45' },
      'offline-lan': { zh: '离线LAN', en: 'Offline LAN', cls: 'bg-[#2ECC71]/16 text-[#7CF0A8] border-[#2ECC71]/45' },
      connecting: { zh: '连接中', en: 'Connecting', cls: 'bg-[#131D2D] text-[#9BB0C9] border-[#334964]' },
    };
    const info = map[path] ?? map.connecting;
    return (
      <span className={`px-1.5 py-0.5 text-[10px] sm-mono border ${info.cls}`}>
        {isEn ? info.en : info.zh}
      </span>
    );
  };

  const filteredRooms = rooms.filter((r) => {
    if (sourceFilter === 'webrtc') return r.source === 'webrtc-public';
    if (sourceFilter === 'lan') return r.source === 'mdns-offline' || r.source === 'lan-ws';
    return true;
  });

  const lanRooms = filteredRooms.filter((r) => r.source !== 'webrtc-public');
  const publicRooms = filteredRooms.filter((r) => r.source === 'webrtc-public');

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await commands.refreshRooms?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleProbeRelay = async (id: string, url: string) => {
    updateRelayProbe(id, 'checking', null);
    const res = commands.probeRelay
      ? await commands.probeRelay(id, url)
      : await defaultProbeWebSocket(url);
    updateRelayProbe(id, res.ok ? 'online' : 'offline', res.latencyMs);
  };

  const handleProbeAllRelays = async () => {
    await Promise.all(relays.map((r) => handleProbeRelay(r.id, r.url)));
  };

  const handleAddRelay = () => {
    const trimmed = newRelayUrl.trim();
    if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
      pushToast('warning', 'WebSocket URL must start with wss:// or ws://');
      return;
    }
    const added = addRelay(newRelayKind, trimmed);
    setNewRelayUrl('');
    void handleProbeRelay(added.id, added.url);
  };

  const handleCreateRoom = async () => {
    try {
      await commands.createRoom?.({
        roomName: newRoomName.trim() || `${identity?.displayName ?? 'Host'}'s Room`,
        arenaId: newArenaId,
        venueId: newVenueId,
        password: newPassword.trim() || undefined,
        rules: newRules,
      });
      setShowCreateDialog(false);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleJoinEntry = async (entry: RoomDirectoryEntry) => {
    if (entry.hasPassword) {
      setPasswordTargetRoom(entry);
      setPasswordDraft('');
      return;
    }
    try {
      await commands.joinRoom?.(entry);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmPasswordJoin = async () => {
    if (!passwordTargetRoom) return;
    try {
      await commands.joinRoom?.(passwordTargetRoom, passwordDraft);
      setPasswordTargetRoom(null);
      setPasswordDraft('');
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRulePatch = (patch: Partial<LobbyRules>) => {
    const next = { ...lobbyRules, ...patch };
    patchLobbyRules(patch);
    void commands.updateLobbyRules?.(next);
  };

  const handleToggleLanWebServer = async () => {
    if (!capabilities.canHostLanWebServer) return;
    const nextEnabled = !lanWebServerStatus.enabled;
    setLanToggleBusy(true);
    try {
      if (commands.toggleLanWebServer) {
        await commands.toggleLanWebServer(nextEnabled);
      } else {
        setLanWebServerStatus({
          ...lanWebServerStatus,
          enabled: nextEnabled,
          urls: nextEnabled ? [primaryLanUrl] : [],
        });
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLanToggleBusy(false);
    }
  };

  const identityHeaderBadge = (
    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#0F1622]/85 border border-[#334964] text-xs">
      <Fingerprint className="w-3.5 h-3.5 text-[#00B4D8] shrink-0" />
      <button
        type="button"
        onClick={() => openOverlay('identityModal')}
        className="flex items-center gap-1.5 text-left hover:text-white transition-colors cursor-pointer"
        title={isEn ? 'Manage / Import Identity Code' : '点击管理或导入身份码'}
      >
        <span className="font-semibold text-[#F0F4F8] max-w-[110px] truncate">
          {identity?.displayName ?? (isEn ? 'No Identity' : '未设置身份')}
        </span>
        {identity && (
          <span className="sm-mono text-[10.5px] text-[#9BB0C9]">
            {identity.publicPlayerId.slice(0, 8)}
          </span>
        )}
      </button>
      {identity && (
        <button
          type="button"
          onClick={() => void copyText(identity.publicPlayerId, 'playerId')}
          className="p-0.5 text-[#9BB0C9] hover:text-[#00B4D8] cursor-pointer"
          title={isEn ? 'Copy Public ID' : '复制选手 ID'}
        >
          {copiedKey === 'playerId' ? <Check className="w-3 h-3 text-[#2ECC71]" /> : <Copy className="w-3 h-3" />}
        </button>
      )}
    </div>
  );

  const renderNetworkDrawer = () =>
    showNetworkDrawer && (
      <div className="fixed inset-0 z-50 flex justify-end bg-[#050912]/72 backdrop-blur-sm">
        <div className="w-full max-w-md h-full bg-[#0D1524] border-l border-[#334964] shadow-2xl flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 border-b border-[#24354B]">
            <div className="flex items-center gap-2 text-sm font-bold text-[#F0F4F8]">
              <Radio className="w-4 h-4 text-[#00B4D8]" />
              <span>{t('web.lobby.relayConfig')} / TURN</span>
            </div>
            <button
              type="button"
              onClick={() => setShowNetworkDrawer(false)}
              className="text-[#9BB0C9] hover:text-white cursor-pointer"
              aria-label={t('web.common.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto sm-scroll p-4 space-y-6">
            {/* Relay List & Probe */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#9BB0C9]">
                  {t('web.lobby.relayConfig')}
                </h3>
                <TacticalButton
                  variant="ghost"
                  size="xs"
                  leftIcon={<RefreshCw className="w-3 h-3" />}
                  onClick={() => void handleProbeAllRelays()}
                >
                  {t('web.lobby.relayProbe')}
                </TacticalButton>
              </div>

              <div className="space-y-2">
                {relays.map((relay) => (
                  <div
                    key={relay.id}
                    className="p-2.5 bg-[#131D2D]/85 border border-[#2C405B] flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={relay.enabled}
                          onChange={() => toggleRelay(relay.id)}
                          className="accent-[#00B4D8] cursor-pointer"
                        />
                        <span className="px-1.5 py-0.2 text-[10px] sm-mono uppercase bg-[#0F1622] border border-[#334964] text-[#9BB0C9]">
                          {relay.kind}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] sm-mono ${
                            relay.status === 'online'
                              ? 'text-[#2ECC71]'
                              : relay.status === 'offline'
                                ? 'text-[#E63946]'
                                : relay.status === 'checking'
                                  ? 'text-[#F4A261]'
                                  : 'text-[#627893]'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              relay.status === 'online'
                                ? 'bg-[#2ECC71]'
                                : relay.status === 'offline'
                                  ? 'bg-[#E63946]'
                                  : relay.status === 'checking'
                                    ? 'bg-[#F4A261] animate-pulse'
                                    : 'bg-[#627893]'
                            }`}
                          />
                          {relay.status === 'online' && relay.latencyMs !== null
                            ? t('web.lobby.relayLatency', relay.latencyMs)
                            : relay.status === 'offline'
                              ? t('web.lobby.relayUnreachable')
                              : relay.status === 'checking'
                                ? t('web.lobby.relayProbing')
                                : '--'}
                        </span>
                      </div>
                      <div className="text-[11px] sm-mono text-[#9BB0C9] truncate pl-5">
                        {relay.url}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleProbeRelay(relay.id, relay.url)}
                        className="p-1.5 hover:bg-[#1B283C] text-[#9BB0C9] hover:text-white cursor-pointer"
                        title={t('web.lobby.relayProbe')}
                      >
                        <Wifi className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeRelay(relay.id)}
                        className="p-1.5 hover:bg-[#E63946]/20 text-[#9BB0C9] hover:text-[#FF7883] cursor-pointer"
                        title={t('web.common.delete')}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex gap-2">
                <select
                  value={newRelayKind}
                  onChange={(e) => setNewRelayKind(e.target.value as 'mqtt' | 'nostr')}
                  className="sm-select text-xs"
                >
                  <option value="nostr">Nostr</option>
                  <option value="mqtt">MQTT</option>
                </select>
                <input
                  type="text"
                  value={newRelayUrl}
                  onChange={(e) => setNewRelayUrl(e.target.value)}
                  placeholder={t('web.lobby.relayUrlPlaceholder')}
                  className="sm-input flex-1 min-w-0 text-xs sm-mono"
                />
                <TacticalButton variant="primary" size="xs" onClick={handleAddRelay}>
                  {t('web.common.add')}
                </TacticalButton>
              </div>
            </section>

            {/* TURN Mode 1 / Mode 2 Configuration */}
            <section className="space-y-3 pt-4 border-t border-[#24354B]">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#9BB0C9]">
                {t('web.lobby.turnConfig')}
              </h3>

              <SegmentedControl<TurnConfig['mode']>
                fullWidth
                size="xs"
                value={turnConfig.mode}
                options={[
                  { value: 'none', label: t('web.lobby.turnModeNone') },
                  { value: 'cf-functions', label: t('web.lobby.turnModeCf') },
                  { value: 'host-local-secret', label: t('web.lobby.turnModeSecret') },
                ]}
                onChange={(mode) => patchTurnConfig({ mode })}
              />

              {turnConfig.mode === 'cf-functions' && (
                <div className="space-y-1.5">
                  <label className="text-[11px] text-[#9BB0C9]">{t('web.lobby.turnCfEndpoint')}</label>
                  <input
                    type="text"
                    value={turnConfig.cfEndpointUrl}
                    onChange={(e) => patchTurnConfig({ cfEndpointUrl: e.target.value })}
                    className="sm-input w-full text-xs sm-mono"
                  />
                </div>
              )}

              {turnConfig.mode === 'host-local-secret' && (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-[#9BB0C9]">{t('web.lobby.turnUrls')}</label>
                    <input
                      type="text"
                      value={turnConfig.turnUrls.join(', ')}
                      onChange={(e) =>
                        patchTurnConfig({
                          turnUrls: e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean),
                        })
                      }
                      placeholder="turn:coturn.example.com:3478?transport=udp"
                      className="sm-input w-full text-xs sm-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[#9BB0C9]">{t('web.lobby.turnSharedSecret')}</label>
                    <input
                      type="password"
                      value={turnConfig.sharedSecret}
                      onChange={(e) => patchTurnConfig({ sharedSecret: e.target.value })}
                      className="sm-input w-full text-xs sm-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-[#9BB0C9]">{t('web.lobby.turnTtl')}</label>
                    <input
                      type="number"
                      min={60}
                      max={86400}
                      value={turnConfig.ttlSeconds}
                      onChange={(e) => patchTurnConfig({ ttlSeconds: Number(e.target.value) || 3600 })}
                      className="sm-input w-32 text-xs sm-mono"
                    />
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] text-[#9BB0C9]">{t('web.lobby.stunUrls')}</label>
                <input
                  type="text"
                  value={turnConfig.stunUrls.join(', ')}
                  onChange={(e) =>
                    patchTurnConfig({
                      stunUrls: e.target.value
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  className="sm-input w-full text-xs sm-mono"
                />
              </div>
            </section>
          </div>
        </div>
      </div>
    );

  // ==================== INSIDE JOINED ROOM VIEW ====================
  if (screen === 'room' && currentRoom) {
    const arenaMeta = arenaCatalog.find((a) => a.id === currentRoom.arenaId) ?? arenaCatalog[0];
    const redSeats = arenaMeta?.redSeatIds ?? [1, 3, 7];
    const blueSeats = arenaMeta?.blueSeatIds ?? [101, 103, 107];
    const spectators = roomMembers.filter((m) => m.role === 1);

    const renderSeatCard = (seatId: number, team: 'red' | 'blue') => {
      const occupant = roomMembers.find((m) => m.role === 0 && m.robotId === seatId);
      const accentHex = team === 'red' ? '#E63946' : '#00B4D8';

      return (
        <div
          key={seatId}
          className="p-2.5 border flex items-center justify-between gap-2"
          style={{
            borderColor: occupant ? `${accentHex}70` : '#24354B',
            backgroundColor: occupant ? `${accentHex}14` : 'rgba(13, 21, 34, 0.65)',
          }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="sm-mono text-xs font-bold" style={{ color: accentHex }}>
                #{seatId}
              </span>
              {occupant ? (
                <span className="text-xs font-semibold text-white truncate">
                  {occupant.displayName}
                </span>
              ) : (
                <span className="text-[11px] text-[#627893]">{t('web.room.emptySeat')}</span>
              )}
              {occupant?.isVerifiedIdentity && (
                <span title={t('web.room.verifiedIdentity')}>
                  <ShieldCheck className="w-3.5 h-3.5 text-[#2ECC71] shrink-0" />
                </span>
              )}
            </div>
            {occupant && (
              <div className="flex items-center gap-1.5 mt-1">
                {transportBadge(occupant.connectionPath)}
                <span className="text-[10px] sm-mono text-[#9BB0C9]">{occupant.rttMs} ms</span>
              </div>
            )}
          </div>

          {!occupant ? (
            <TacticalButton
              variant="ghost"
              size="xs"
              onClick={() => void commands.selectSeat?.(seatId, 0)}
            >
              {t('web.room.takeSeat')}
            </TacticalButton>
          ) : (
            <span
              className={`px-1.5 py-0.5 text-[10px] sm-mono border ${
                occupant.isReady
                  ? 'bg-[#2ECC71]/18 text-[#7CF0A8] border-[#2ECC71]/45'
                  : 'bg-[#131D2D] text-[#9BB0C9] border-[#334964]'
              }`}
            >
              {occupant.isReady ? t('web.room.ready') : 'WAIT'}
            </span>
          )}
        </div>
      );
    };

    return (
      <div className="relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden">
        {/* Directional dark scrim: deeper left for readability, airy right for 3D arena */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'linear-gradient(90deg, rgba(6, 10, 17, 0.88) 0%, rgba(7, 12, 20, 0.74) 50%, rgba(7, 12, 20, 0.46) 100%)',
          }}
        />
        <GlobalTopChromeView showRobotPill={false} />
        <div className="relative z-10 flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-10 pb-3 max-w-[1240px] w-full mx-auto">
          <PageBreadcrumbBar
            breadcrumbTrail={
              isEn ? 'MAIN MENU  /  JOIN MATCH  /  ROOM' : '主菜单  /  加入比赛  /  联机房间'
            }
            pageTitle={currentRoom.roomName}
            backLabel={isEn ? 'Leave Room' : '离开房间'}
            onBack={() => {
              void commands.leaveRoom?.();
              setScreen('lobby');
            }}
            rightSlot={
              <div className="flex flex-wrap items-center gap-2">
                {sourceBadge(currentRoom.source)}
                <button
                  type="button"
                  onClick={() => void copyText(currentRoom.roomCode, 'roomCode')}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#0F1622]/90 border border-[#334964] hover:border-[#00B4D8] text-xs sm-mono cursor-pointer"
                  title={isEn ? 'Copy 6-digit Room Code' : '复制 6 位房间号'}
                >
                  <span className="text-[#9BB0C9]">#</span>
                  <strong className="text-[#00B4D8] tracking-widest">{currentRoom.roomCode}</strong>
                  {copiedKey === 'roomCode' ? (
                    <Check className="w-3 h-3 text-[#2ECC71]" />
                  ) : (
                    <Copy className="w-3 h-3 text-[#9BB0C9]" />
                  )}
                </button>
                <TacticalButton
                  variant="ghost"
                  size="xs"
                  leftIcon={<Link2 className="w-3.5 h-3.5" />}
                  onClick={async () => {
                    const code = (await commands.copyRoomShareCode?.()) ?? currentRoom.roomCode;
                    if (typeof code === 'string') {
                      void copyText(code, 'share');
                    }
                  }}
                >
                  {t('web.room.copyShareCode')}
                </TacticalButton>
                <TacticalButton
                  variant="ghost"
                  size="xs"
                  leftIcon={<Settings2 className="w-3.5 h-3.5" />}
                  onClick={() => setShowNetworkDrawer(true)}
                >
                  Relay / TURN
                </TacticalButton>
                <TacticalButton
                  variant={selfReady ? 'success' : 'secondary'}
                  size="sm"
                  onClick={() => {
                    const next = !selfReady;
                    setSelfReady(next);
                    void commands.setReady?.(next);
                  }}
                >
                  {selfReady ? t('web.room.ready') : t('web.room.notReady')}
                </TacticalButton>
                <TacticalButton
                  variant="amber"
                  size="sm"
                  onClick={() => void commands.startMatch?.()}
                >
                  {isEn ? 'Enter Arena' : '进入赛场'}
                </TacticalButton>
              </div>
            }
            className="mb-4 shrink-0"
          />

          <div className="flex-1 min-h-0 overflow-y-auto sm-scroll grid grid-cols-1 xl:grid-cols-3 gap-4 pr-1">
            {/* Seat Grid */}
            <ChamferPanel
              accent="cyan"
              accentEdge="top"
              cutSize={12}
              className="xl:col-span-2"
              header={
                <>
                  <Users className="w-4 h-4 text-[#00B4D8]" />
                  <span>{t('web.room.seatGrid')}</span>
                </>
              }
            >
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <div className="text-xs font-bold text-[#E63946] uppercase tracking-wider">
                    {t('web.solo.teamRed')}
                  </div>
                  {redSeats.map((id) => renderSeatCard(id, 'red'))}
                </div>
                <div className="space-y-2">
                  <div className="text-xs font-bold text-[#00B4D8] uppercase tracking-wider">
                    {t('web.solo.teamBlue')}
                  </div>
                  {blueSeats.map((id) => renderSeatCard(id, 'blue'))}
                </div>
              </div>

              {spectators.length > 0 && (
                <div className="mt-4 pt-3 border-t border-[#24354B] space-y-2">
                  <div className="text-xs font-semibold text-[#9BB0C9]">
                    {t('web.solo.teamSpectator')} ({spectators.length})
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {spectators.map((m) => (
                      <span
                        key={m.peerId}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#131D2D] border border-[#334964] text-xs"
                      >
                        {m.displayName}
                        {m.isVerifiedIdentity && <ShieldCheck className="w-3 h-3 text-[#2ECC71]" />}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </ChamferPanel>

            {/* Member Roster with Connection Path, RTT & Original/Acting Host Badge */}
            <ChamferPanel
              accent="amber"
              showBrackets
              cutSize={12}
              header={
                <>
                  <Wifi className="w-4 h-4 text-[#2ECC71]" />
                  <span>{t('web.room.membersTitle', roomMembers.length)}</span>
                </>
              }
              bodyClassName="p-3 space-y-2 max-h-[380px] overflow-y-auto sm-scroll"
            >
              {roomMembers.map((member) => (
                <div
                  key={member.peerId}
                  className="p-2.5 bg-[#101824]/85 border border-[#2C405B] space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {member.isOwner && <Crown className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />}
                      <span className="text-xs font-bold text-white truncate">
                        {member.displayName}
                      </span>
                      {member.isVerifiedIdentity && (
                        <span title={t('web.room.verifiedIdentity')}>
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#2ECC71] shrink-0" />
                        </span>
                      )}
                      {member.isOwner && (
                        <span className="px-1.5 py-[1px] text-[9.5px] bg-[#F4A261]/20 text-[#FAD48E] border border-[#F4A261]/45 shrink-0">
                          {isEn ? 'Original Host' : '原房主'}
                        </span>
                      )}
                      {member.isAdmin && !member.isOwner && (
                        <span className="px-1.5 py-[1px] text-[9.5px] bg-[#00B4D8]/20 text-[#7EE7FC] border border-[#00B4D8]/45 shrink-0">
                          {isEn ? 'Acting Host' : '代理房主'}
                        </span>
                      )}
                      {member.hasLocalEngine && (
                        <span className="px-1 py-[1px] text-[9.5px] bg-[#2ECC71]/16 text-[#7CF0A8] sm-mono shrink-0">
                          MCU
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] sm-mono text-[#9BB0C9] shrink-0">
                      {member.rttMs} ms
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {transportBadge(member.connectionPath)}
                      <span className="text-[10px] sm-mono text-[#627893] truncate">
                        {member.publicPlayerId}
                      </span>
                    </div>
                    {!member.isOwner && commands.kickMember && (
                      <button
                        type="button"
                        onClick={() => void commands.kickMember?.(member.peerId)}
                        className="text-[10.5px] text-[#E63946] hover:text-[#FF7883] cursor-pointer"
                      >
                        {isEn ? 'Kick' : '移出'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </ChamferPanel>

            {/* Room Rules Card A */}
            <ChamferPanel
              accent="slate"
              cutSize={10}
              header={
                <>
                  <Shield className="w-4 h-4 text-[#00B4D8]" />
                  <span>{t('web.room.rulesCardControls')}</span>
                </>
              }
              bodyClassName="px-3 py-2"
            >
              <TacticalToggleRow
                title={t('web.room.ruleAllowDirect')}
                checked={lobbyRules.allowDirectControl}
                onChange={(v) => handleRulePatch({ allowDirectControl: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleFollowHostParams')}
                checked={lobbyRules.followHostRobotParams}
                onChange={(v) => handleRulePatch({ followHostRobotParams: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleManualSentry')}
                checked={lobbyRules.allowManualSentryControl}
                onChange={(v) => handleRulePatch({ allowManualSentryControl: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleRobotUpright')}
                checked={lobbyRules.allowRobotUpright}
                onChange={(v) => handleRulePatch({ allowRobotUpright: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleReturnSpawn')}
                checked={lobbyRules.allowReturnToSpawn}
                onChange={(v) => handleRulePatch({ allowReturnToSpawn: v })}
                showBottomDivider={false}
              />
            </ChamferPanel>

            {/* Room Rules Card B */}
            <ChamferPanel
              accent="slate"
              cutSize={10}
              header={
                <>
                  <ShieldCheck className="w-4 h-4 text-[#2ECC71]" />
                  <span>{t('web.room.rulesCardFairness')}</span>
                </>
              }
              bodyClassName="px-3 py-2 space-y-1"
            >
              <div className="flex items-center justify-between gap-2 px-1.5 py-1.5 border-b border-[#1C2A3D]">
                <span className="text-[12px] text-[#B4C6DA]">{t('web.room.ruleMinimap')}</span>
                <SegmentedControl<number>
                  size="xs"
                  value={lobbyRules.minimapVisibility}
                  options={[
                    { value: 0, label: t('web.room.minimapOfficial') },
                    { value: 1, label: t('web.room.minimapTeam') },
                    { value: 2, label: t('web.room.minimapAll') },
                  ]}
                  onChange={(val) => handleRulePatch({ minimapVisibility: val })}
                />
              </div>
              <TacticalToggleRow
                title={t('web.room.ruleExtraCameras')}
                checked={lobbyRules.allowExtraCameras}
                onChange={(v) => handleRulePatch({ allowExtraCameras: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleOverheadHp')}
                checked={lobbyRules.allowOverheadHealthBars}
                onChange={(v) => handleRulePatch({ allowOverheadHealthBars: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleEnemyInfo')}
                checked={lobbyRules.showEnemyInfo}
                onChange={(v) => handleRulePatch({ showEnemyInfo: v })}
              />
              <TacticalToggleRow
                title={t('web.room.ruleDebugMode')}
                checked={lobbyRules.allowDebugMode}
                onChange={(v) => handleRulePatch({ allowDebugMode: v })}
                showBottomDivider={false}
              />
            </ChamferPanel>

            {/* LAN Web Server Sharing Card */}
            <ChamferPanel
              accent={lanWebServerStatus.enabled ? 'emerald' : 'slate'}
              cutSize={10}
              header={
                <>
                  <Server className="w-4 h-4 text-[#2ECC71]" />
                  <span>{t('web.room.lanWebServerTitle')}</span>
                </>
              }
              headerRight={
                <CapabilityGateBadge
                  requiredCapability="canHostLanWebServer"
                  labelReady={
                    lanWebServerStatus.enabled ? t('web.common.enabled') : t('web.common.disabled')
                  }
                  compact
                />
              }
              bodyClassName="p-4 space-y-3"
            >
              <p className="text-xs text-[#9BB0C9] leading-relaxed">{t('web.room.lanWebServerDesc')}</p>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[11px] sm-mono text-[#627893]">
                  {t('web.room.lanWebServerDefaultOff')}
                </span>
                <TacticalButton
                  variant={lanWebServerStatus.enabled ? 'danger' : 'success'}
                  size="xs"
                  loading={lanToggleBusy}
                  disabled={!capabilities.canHostLanWebServer}
                  leftIcon={<QrCode className="w-3.5 h-3.5" />}
                  onClick={() => void handleToggleLanWebServer()}
                >
                  {lanWebServerStatus.enabled ? t('web.common.disabled') : t('web.common.enabled')}
                </TacticalButton>
              </div>

              {lanWebServerStatus.enabled && capabilities.canHostLanWebServer ? (
                <div className="flex flex-col sm:flex-row items-center gap-3 pt-2 border-t border-[#24354B]">
                  {qrDataUrl && (
                    <img
                      src={qrDataUrl}
                      alt="LAN Web Server QR"
                      className="w-28 h-28 bg-white p-1 shrink-0"
                    />
                  )}
                  <div className="space-y-2 min-w-0 flex-1 w-full">
                    <div className="text-[11px] text-[#7CF0A8]">{t('web.room.lanWebServerScanQr')}</div>
                    {(lanWebServerStatus.urls.length ? lanWebServerStatus.urls : [primaryLanUrl]).map(
                      (url) => (
                        <div key={url} className="flex items-center gap-1.5">
                          <code className="flex-1 px-2 py-1 bg-[#070B12] border border-[#334964] text-[11px] sm-mono text-[#38BDF8] truncate">
                            {url}
                          </code>
                          <button
                            type="button"
                            onClick={() => void copyText(url, url)}
                            className="p-1.5 bg-[#131D2D] hover:bg-[#1B283C] text-[#F0F4F8] cursor-pointer"
                            title={t('web.common.copy')}
                          >
                            {copiedKey === url ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                          </button>
                        </div>
                      ),
                    )}
                    <div className="text-[11px] sm-mono text-[#9BB0C9]">
                      {t('web.room.lanWebServerClients', lanWebServerStatus.connectedClients)}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-[11px] text-[#627893] pt-1">
                  {t('web.room.lanWebServerDisabledHint')}
                </div>
              )}
            </ChamferPanel>
          </div>
        </div>

        <ControlHintStrip context="join-match" />
        {renderNetworkDrawer()}
      </div>
    );
  }

  // ==================== UNIFIED JOIN MATCH DIRECTORY VIEW (03-native-join-match.png) ====================
  const renderRoomRow = (room: RoomDirectoryEntry) => {
    const isLan = room.source !== 'webrtc-public';
    const rttColor =
      typeof room.rttMs !== 'number'
        ? '#7A94B2'
        : room.rttMs < 60
          ? '#2ECC71'
          : room.rttMs < 150
            ? '#F4A261'
            : '#E63946';

    return (
      <ChamferPanel
        key={`${room.source}:${room.roomId}`}
        accent={isLan ? 'emerald' : 'cyan'}
        accentEdge="left"
        accentColor={isLan ? '#2ECC71' : '#00B4D8'}
        borderColor={isLan ? '#365A52' : '#304662'}
        surfaceColor="rgba(17, 27, 42, 0.80)"
        cutSize={8}
        bodyClassName="px-4 py-2.5 flex items-center justify-between gap-3"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-bold text-[#F1F6FC] truncate">{room.roomName}</span>
            {sourceBadge(room.source)}
            <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#0F1622] border border-[#334964] text-[#D2E2F2]">
              {formatArenaBadge(room.format, isEn)}
            </span>
            {room.hasPassword && <Lock className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] sm-mono text-[#9BB0C9]">
            <span className="text-[#38BDF8]">#{room.roomCode}</span>
            <span className="truncate max-w-[130px]">{room.hostName}</span>
            <span>{t('web.lobby.membersRatio', room.memberCount, room.maxMembers)}</span>
            <span className={room.allowDirectControl ? 'text-[#2ECC71]' : 'text-[#F4A261]'}>
              {room.allowDirectControl ? t('web.lobby.directAllowed') : t('web.lobby.directLocked')}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="text-[11.5px] sm-mono font-semibold" style={{ color: rttColor }}>
            {typeof room.rttMs === 'number' ? `${room.rttMs} ms` : '--'}
          </span>
          <TacticalButton
            variant="primary"
            size="sm"
            className="min-w-[74px]"
            onClick={() => void handleJoinEntry(room)}
          >
            {isEn ? 'Join' : '加入'}
          </TacticalButton>
        </div>
      </ChamferPanel>
    );
  };

  const onlineRelayCount = relays.filter((r) => r.enabled && r.status === 'online').length;

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden">
      {/* Directional dark scrim: deeper left for crisp typography, translucent right for 3D arena */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'linear-gradient(90deg, rgba(6, 10, 17, 0.88) 0%, rgba(7, 12, 20, 0.72) 50%, rgba(7, 12, 20, 0.42) 100%)',
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[96px]"
        style={{
          background: 'linear-gradient(180deg, rgba(6, 10, 17, 0.58) 0%, rgba(6, 10, 17, 0) 100%)',
        }}
      />

      {/* Top-Right Persistent Graphics / FPS / Audio Chrome */}
      <GlobalTopChromeView showRobotPill={false} />

      <div className="relative z-10 flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-10 pb-4 max-w-[1200px] w-full mx-auto">
        {/* Clean Native-Style Clickable Breadcrumb Header (Zero duplicate Back buttons) */}
        <header className="flex flex-wrap items-end justify-between gap-4 pb-3 mb-3.5 border-b border-[#2A3D57]/80 shrink-0">
          <div className="min-w-0">
            <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[11.5px] font-semibold tracking-[0.12em]">
              <button
                type="button"
                onClick={() => setScreen('menu')}
                className="text-[#00C4EA] hover:text-[#8CE9FC] transition-colors cursor-pointer"
              >
                {isEn ? 'MAIN MENU' : '主菜单'}
              </button>
              <span className="text-[#4E6987]">/</span>
              <span className="text-[#8DA8C6]">{isEn ? 'JOIN MATCH' : '加入比赛'}</span>
            </nav>
            <h1 className="text-[24px] font-bold leading-tight text-[#F3F7FC] tracking-wide truncate mt-1">
              {isEn ? 'Join Match' : '加入比赛'}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {identityHeaderBadge}
            <TacticalButton
              variant="ghost"
              size="sm"
              leftIcon={<Settings2 className="w-3.5 h-3.5 text-[#00B4D8]" />}
              onClick={() => setShowNetworkDrawer(true)}
            >
              Relay / TURN
            </TacticalButton>
            <TacticalButton
              variant="amber"
              size="sm"
              leftIcon={<Plus className="w-3.5 h-3.5" />}
              onClick={() => setShowCreateDialog(true)}
            >
              {isEn ? 'Create Room' : '创建房间'}
            </TacticalButton>
          </div>
        </header>

        {/* Single Clean Filter & Refresh Bar */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 mb-3">
          <SegmentedControl<SourceFilter>
            size="xs"
            value={sourceFilter}
            options={[
              { value: 'all', label: t('web.lobby.filterAll'), badge: String(rooms.length) },
              {
                value: 'webrtc',
                label: isEn ? 'WebRTC' : '公网 WebRTC',
                badge: String(rooms.filter((r) => r.source === 'webrtc-public').length),
              },
              {
                value: 'lan',
                label: isEn ? 'LAN / mDNS' : '局域网',
                badge: String(rooms.filter((r) => r.source !== 'webrtc-public').length),
              },
            ]}
            onChange={setSourceFilter}
          />
          <TacticalButton
            variant="ghost"
            size="xs"
            loading={refreshing}
            leftIcon={<RefreshCw className="w-3 h-3" />}
            onClick={() => void handleRefresh()}
          >
            {isEn ? 'Refresh' : '刷新列表'}
          </TacticalButton>
        </div>

        {/* 2-Column Directory + Single Direct-Connect Layout */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.52fr_1fr] gap-4 overflow-hidden">
          {/* LEFT: Unified Room Browser */}
          <ChamferPanel
            accent="amber"
            accentEdge="top"
            accentColor="#F4A261"
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.80)"
            className="min-h-0 flex flex-col"
            bodyClassName="flex-1 min-h-0 overflow-y-auto sm-scroll p-5 space-y-4"
          >
            {/* Section 1: Offline LAN / mDNS / LAN-WS */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-bold text-[#00B4D8]">
                  {isEn ? 'LAN Discovery' : '局域网发现'}
                </span>
                <span className="text-[11px] sm-mono text-[#627893]">{lanRooms.length}</span>
              </div>

              {lanRooms.length === 0 ? (
                <p className="text-[12px] text-[#738CA8] pl-0.5">
                  {isEn ? 'No LAN rooms discovered yet.' : '暂未发现局域网房间。'}
                </p>
              ) : (
                <div className="space-y-2">{lanRooms.map(renderRoomRow)}</div>
              )}
            </section>

            <div className="h-[1px] bg-[#283C55]/80" />

            {/* Section 2: Public WebRTC Rooms */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-bold text-[#F4A261]">
                  {isEn ? 'Public Rooms' : '公网房间'}
                </span>
                <span className="text-[11px] sm-mono text-[#627893]">{publicRooms.length}</span>
              </div>

              {publicRooms.length === 0 ? (
                <div className="py-10 px-4 text-center space-y-2 rounded-[3px] bg-[#0B121F]/55 border border-[#223348]/85">
                  <Users className="w-7 h-7 text-[#456284] mx-auto" />
                  <p className="text-[12.5px] text-[#9BB0C9]">
                    {isEn ? 'No public rooms online' : '暂无可用公网房间'}
                  </p>
                  <p className="text-[11px] text-[#667F9B]">
                    {isEn
                      ? 'Use room code on the right to connect directly'
                      : '可在右侧输入 6 位房间号或分享码直连'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">{publicRooms.map(renderRoomRow)}</div>
              )}
            </section>
          </ChamferPanel>

          {/* RIGHT: Single Clean Direct Connect + Share Code Card */}
          <ChamferPanel
            accent="cyan"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.80)"
            className="min-h-0 flex flex-col self-start w-full"
            bodyClassName="p-5 space-y-3.5"
          >
            <div className="space-y-0.5">
              <div className="sm-eyebrow">{isEn ? 'DIRECT CONNECT' : '直连入口'}</div>
              <div className="text-[15px] font-bold text-[#F1F6FC]">
                {isEn ? 'Room Code / Share Link' : '房间号 / 分享码直连'}
              </div>
            </div>

            {/* Room Code */}
            <div className="space-y-1">
              <label className="block text-[11.5px] text-[#9BB0C9]">
                {isEn ? '6-Digit Room Code' : '6 位房间号'}
              </label>
              <input
                type="text"
                maxLength={6}
                value={quickCode}
                onChange={(e) => setQuickCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder={isEn ? 'e.g. 482916' : '如 482916'}
                className="sm-input w-full sm-mono tracking-[0.22em]"
              />
            </div>

            {/* Optional Password */}
            <div className="space-y-1">
              <label className="block text-[11.5px] text-[#9BB0C9]">
                {isEn ? 'Room Password (Optional)' : '房间密码（可选）'}
              </label>
              <input
                type="password"
                value={quickPassword}
                onChange={(e) => setQuickPassword(e.target.value)}
                placeholder={isEn ? 'Leave blank if open' : '公开房间留空即可'}
                className="sm-input w-full"
              />
            </div>

            <TacticalButton
              variant="primary"
              size="md"
              className="w-full"
              disabled={quickCode.length !== 6}
              onClick={() => void commands.joinRoomByCode?.(quickCode, quickPassword || undefined)}
            >
              {isEn ? 'Connect & Enter Match' : '连接并进入赛场'}
            </TacticalButton>

            <div className="h-[1px] bg-[#253952]/80" />

            {/* Share code import */}
            <div className="space-y-2">
              <div className="text-[12px] font-semibold text-[#DCE8F5]">
                {t('web.lobby.importShareCode')}
              </div>
              <input
                type="text"
                value={shareCodeInput}
                onChange={(e) => setShareCodeInput(e.target.value)}
                placeholder={t('web.lobby.shareCodePlaceholder')}
                className="sm-input w-full sm-mono text-xs"
              />
              <TacticalButton
                variant="ghost"
                size="sm"
                className="w-full"
                leftIcon={<Link2 className="w-3.5 h-3.5" />}
                disabled={!shareCodeInput.trim()}
                onClick={() => {
                  if (!shareCodeInput.trim()) return;
                  void commands.importRoomShareCode?.(shareCodeInput.trim());
                  setShareCodeInput('');
                }}
              >
                {t('web.lobby.importShareCode')}
              </TacticalButton>
            </div>

            <div className="h-[1px] bg-[#253952]/80" />

            {/* Relay / TURN Quick Status */}
            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8DA6C2]">
              <span className="sm-mono">
                {isEn
                  ? `Relays: ${relays.filter((r) => r.enabled).length} enabled${onlineRelayCount > 0 ? ` (${onlineRelayCount} online)` : ''}`
                  : `中继节点: ${relays.filter((r) => r.enabled).length} 已启用${onlineRelayCount > 0 ? ` · ${onlineRelayCount} 在线` : ''}`}
              </span>
              <button
                type="button"
                onClick={() => setShowNetworkDrawer(true)}
                className="text-[#00B4D8] hover:text-[#7CE6FC] transition-colors cursor-pointer"
              >
                {isEn ? 'Configure' : '配置节点'}
              </button>
            </div>
          </ChamferPanel>
        </div>
      </div>

      {/* Password prompt modal (exact native JoinOverlay style) */}
      {passwordTargetRoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050912]/72 backdrop-blur-sm">
          <ChamferPanel
            accent="cyan"
            accentEdge="top"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(13, 23, 38, 0.98)"
            borderColor="#466383"
            className="w-full max-w-[420px]"
            bodyClassName="p-6 space-y-4"
          >
            <div className="space-y-1">
              <div className="text-lg font-bold text-[#F1F6FC]">{t('web.lobby.roomPassword')}</div>
              <div className="text-xs text-[#9BB0C9]">{passwordTargetRoom.roomName}</div>
            </div>
            <input
              type="password"
              value={passwordDraft}
              onChange={(e) => setPasswordDraft(e.target.value)}
              placeholder={t('web.lobby.roomPassword')}
              className="sm-input w-full"
            />
            <div className="flex justify-end gap-2 pt-1">
              <TacticalButton variant="ghost" size="sm" onClick={() => setPasswordTargetRoom(null)}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton
                variant="primary"
                size="sm"
                onClick={() => void handleConfirmPasswordJoin()}
              >
                {t('web.lobby.joinRoom')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>
      )}

      {/* Create Room Dialog */}
      {showCreateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050912]/72 backdrop-blur-sm">
          <ChamferPanel
            accent="amber"
            accentEdge="top"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(13, 21, 36, 0.96)"
            borderColor="#4E6F96"
            className="w-full max-w-lg"
            header={
              <>
                <Plus className="w-4 h-4 text-[#F4A261]" />
                <span>{t('web.lobby.createRoom')}</span>
              </>
            }
            headerRight={
              <button
                type="button"
                onClick={() => setShowCreateDialog(false)}
                className="text-[#9BB0C9] hover:text-white cursor-pointer"
                aria-label={t('web.common.close')}
              >
                <X className="w-4 h-4" />
              </button>
            }
            bodyClassName="p-5 space-y-4 max-h-[82vh] overflow-y-auto sm-scroll"
          >
            <div className="space-y-1">
              <label className="text-xs text-[#9BB0C9]">{t('web.lobby.roomName')}</label>
              <input
                type="text"
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
                placeholder={t('web.lobby.roomNamePlaceholder')}
                className="sm-input w-full"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-[#9BB0C9]">{t('web.solo.arena')}</label>
                <select
                  value={newArenaId}
                  onChange={(e) => setNewArenaId(e.target.value as ArenaId)}
                  className="sm-select w-full"
                >
                  {arenaCatalog.map((a) => (
                    <option key={a.id} value={a.id}>
                      {t(a.labelKey)} ({a.format})
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-[#9BB0C9]">{t('web.solo.venue')}</label>
                <select
                  value={newVenueId}
                  onChange={(e) => setNewVenueId(e.target.value as VenueId)}
                  className="sm-select w-full"
                >
                  {venueCatalog.map((v) => (
                    <option key={v.id} value={v.id}>
                      {t(v.labelKey)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-[#9BB0C9]">{t('web.lobby.passwordOptional')}</label>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="sm-input w-full"
              />
            </div>

            <div className="rounded-[4px] bg-[#101824]/80 border border-[#283C54] px-3 py-1.5">
              <TacticalToggleRow
                title={t('web.room.ruleAllowDirect')}
                checked={newRules.allowDirectControl}
                onChange={(v) => setNewRules((p) => ({ ...p, allowDirectControl: v }))}
              />
              <TacticalToggleRow
                title={t('web.room.ruleFollowHostParams')}
                checked={newRules.followHostRobotParams}
                onChange={(v) => setNewRules((p) => ({ ...p, followHostRobotParams: v }))}
              />
              <TacticalToggleRow
                title={t('web.room.ruleManualSentry')}
                checked={newRules.allowManualSentryControl}
                onChange={(v) => setNewRules((p) => ({ ...p, allowManualSentryControl: v }))}
              />
              <TacticalToggleRow
                title={t('web.room.ruleRobotUpright')}
                checked={newRules.allowRobotUpright}
                onChange={(v) => setNewRules((p) => ({ ...p, allowRobotUpright: v }))}
              />
              <TacticalToggleRow
                title={t('web.room.ruleOverheadHp')}
                checked={newRules.allowOverheadHealthBars}
                onChange={(v) => setNewRules((p) => ({ ...p, allowOverheadHealthBars: v }))}
              />
              <TacticalToggleRow
                title={t('web.room.ruleExtraCameras')}
                checked={newRules.allowExtraCameras}
                onChange={(v) => setNewRules((p) => ({ ...p, allowExtraCameras: v }))}
                showBottomDivider={false}
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <TacticalButton variant="ghost" size="sm" onClick={() => setShowCreateDialog(false)}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton variant="amber" size="sm" onClick={() => void handleCreateRoom()}>
                {t('web.lobby.createAndEnter')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>
      )}

      <ControlHintStrip context="join-match" />
      {renderNetworkDrawer()}
    </div>
  );
}

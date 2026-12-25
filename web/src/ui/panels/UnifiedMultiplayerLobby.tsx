import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Crown,
  Link2,
  Lock,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Server,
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
import { CapabilityGateBadge, ChamferPanel, SegmentedControl, TacticalButton } from '@/ui/common';

type SourceFilter = 'all' | 'webrtc' | 'lan';

function defaultProbeWebSocket(url: string, timeoutMs = 4000): Promise<{ ok: boolean; latencyMs: number | null }> {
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

export function UnifiedMultiplayerLobby() {
  const { t } = useI18n();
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
  const [showShareImport, setShowShareImport] = useState(false);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showNetworkDrawer, setShowNetworkDrawer] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  // Create room dialog state
  const [newRoomName, setNewRoomName] = useState('');
  const [newArenaId, setNewArenaId] = useState<ArenaId>('rmul2027_3v3');
  const [newVenueId, setNewVenueId] = useState<VenueId>('default_studio');
  const [newPassword, setNewPassword] = useState('');
  const [newRules, setNewRules] = useState<LobbyRules>({ ...DEFAULT_LOBBY_RULES });

  // Relay input
  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('nostr');
  const [newRelayUrl, setNewRelayUrl] = useState('');

  // Join password modal for password-protected room
  const [passwordTargetRoom, setPasswordTargetRoom] = useState<RoomDirectoryEntry | null>(null);
  const [passwordDraft, setPasswordDraft] = useState('');

  // Room ready local state + QR data URL
  const [selfReady, setSelfReady] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [lanToggleBusy, setLanToggleBusy] = useState(false);

  const primaryLanUrl =
    lanWebServerStatus.urls[0] ?? `http://127.0.0.1:${lanWebServerStatus.port || 18080}`;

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
        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-sky-500/18 text-sky-300 border border-sky-400/35">
          {t('web.lobby.sourceWebRtc')}
        </span>
      );
    }
    if (source === 'lan-ws') {
      return (
        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-indigo-500/18 text-indigo-300 border border-indigo-400/35">
          {t('web.lobby.sourceLanWs')}
        </span>
      );
    }
    return (
      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-emerald-500/18 text-emerald-300 border border-emerald-400/35">
        {t('web.lobby.sourceMdns')}
      </span>
    );
  };

  const transportBadge = (path: PeerConnectionPath) => {
    const map: Record<PeerConnectionPath, { label: string; cls: string }> = {
      'local-host': { label: t('web.room.pathLocalHost'), cls: 'bg-slate-700/60 text-slate-200 border-slate-500/40' },
      'lan-direct': { label: t('web.room.pathLanDirect'), cls: 'bg-emerald-500/18 text-emerald-300 border-emerald-400/40' },
      'ipv6-direct': { label: t('web.room.pathIpv6Direct'), cls: 'bg-sky-500/18 text-sky-300 border-sky-400/40' },
      'ipv4-stun': { label: t('web.room.pathIpv4Stun'), cls: 'bg-cyan-500/18 text-cyan-300 border-cyan-400/40' },
      'turn-relay': { label: t('web.room.pathTurnRelay'), cls: 'bg-amber-500/18 text-amber-300 border-amber-400/40' },
      'offline-lan': { label: t('web.room.pathOfflineLan'), cls: 'bg-emerald-500/18 text-emerald-200 border-emerald-400/40' },
      connecting: { label: t('web.room.pathConnecting'), cls: 'bg-slate-800 text-slate-400 border-slate-600/40' },
    };
    const info = map[path] ?? map.connecting;
    return (
      <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${info.cls}`}>
        {info.label}
      </span>
    );
  };

  const filteredRooms = rooms.filter((r) => {
    if (sourceFilter === 'webrtc') return r.source === 'webrtc-public';
    if (sourceFilter === 'lan') return r.source === 'mdns-offline' || r.source === 'lan-ws';
    return true;
  });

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

  const renderNetworkDrawer = () =>
    showNetworkDrawer && (
      <div className="fixed inset-0 z-40 flex justify-end bg-slate-950/60 backdrop-blur-sm">
        <div className="w-full max-w-md h-full bg-[#0b121e] border-l border-slate-700/70 shadow-2xl flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Radio className="w-4 h-4 text-sky-400" />
              <span>{t('web.lobby.relayConfig')}</span>
            </div>
            <button
              type="button"
              onClick={() => setShowNetworkDrawer(false)}
              className="text-slate-400 hover:text-white cursor-pointer"
              aria-label={t('web.common.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-6">
            {/* Relay List & Probe */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {t('web.lobby.relayConfig')}
                </h3>
                <TacticalButton
                  variant="secondary"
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
                    className="p-2.5 rounded bg-slate-900/80 border border-slate-700/60 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={relay.enabled}
                          onChange={() => toggleRelay(relay.id)}
                          className="accent-sky-400 cursor-pointer"
                        />
                        <span className="px-1.5 py-0.2 rounded text-[10px] font-mono uppercase bg-slate-800 text-slate-300">
                          {relay.kind}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-mono ${
                            relay.status === 'online'
                              ? 'text-emerald-400'
                              : relay.status === 'offline'
                                ? 'text-red-400'
                                : relay.status === 'checking'
                                  ? 'text-amber-300'
                                  : 'text-slate-400'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              relay.status === 'online'
                                ? 'bg-emerald-400'
                                : relay.status === 'offline'
                                  ? 'bg-red-400'
                                  : relay.status === 'checking'
                                    ? 'bg-amber-300 animate-pulse'
                                    : 'bg-slate-500'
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
                      <div className="text-[11px] font-mono text-slate-400 truncate pl-5">
                        {relay.url}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleProbeRelay(relay.id, relay.url)}
                        className="p-1.5 rounded hover:bg-slate-800 text-slate-300 cursor-pointer"
                        title={t('web.lobby.relayProbe')}
                      >
                        <Wifi className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeRelay(relay.id)}
                        className="p-1.5 rounded hover:bg-red-500/20 text-slate-400 hover:text-red-300 cursor-pointer"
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
                  className="px-2 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs text-slate-200"
                >
                  <option value="nostr">Nostr</option>
                  <option value="mqtt">MQTT</option>
                </select>
                <input
                  type="text"
                  value={newRelayUrl}
                  onChange={(e) => setNewRelayUrl(e.target.value)}
                  placeholder={t('web.lobby.relayUrlPlaceholder')}
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                />
                <TacticalButton variant="primary" size="xs" onClick={handleAddRelay}>
                  {t('web.common.add')}
                </TacticalButton>
              </div>
            </section>

            {/* TURN Mode 1 / Mode 2 Configuration */}
            <section className="space-y-3 pt-4 border-t border-slate-800">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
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
                  <label className="text-[11px] text-slate-400">{t('web.lobby.turnCfEndpoint')}</label>
                  <input
                    type="text"
                    value={turnConfig.cfEndpointUrl}
                    onChange={(e) => patchTurnConfig({ cfEndpointUrl: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                  />
                </div>
              )}

              {turnConfig.mode === 'host-local-secret' && (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400">{t('web.lobby.turnUrls')}</label>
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
                      className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400">{t('web.lobby.turnSharedSecret')}</label>
                    <input
                      type="password"
                      value={turnConfig.sharedSecret}
                      onChange={(e) => patchTurnConfig({ sharedSecret: e.target.value })}
                      className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] text-slate-400">{t('web.lobby.turnTtl')}</label>
                    <input
                      type="number"
                      min={60}
                      max={86400}
                      value={turnConfig.ttlSeconds}
                      onChange={(e) => patchTurnConfig({ ttlSeconds: Number(e.target.value) || 3600 })}
                      className="w-32 px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                    />
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] text-slate-400">{t('web.lobby.stunUrls')}</label>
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
                  className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
                />
              </div>
            </section>
          </div>
        </div>
      </div>
    );

  // ==================== INSIDE ROOM VIEW ====================
  if (screen === 'room' && currentRoom) {
    const arenaMeta = arenaCatalog.find((a) => a.id === currentRoom.arenaId) ?? arenaCatalog[0];
    const redSeats = arenaMeta?.redSeatIds ?? [1, 3, 7];
    const blueSeats = arenaMeta?.blueSeatIds ?? [101, 103, 107];
    const spectators = roomMembers.filter((m) => m.role === 1);

    const renderSeatCard = (seatId: number, team: 'red' | 'blue') => {
      const occupant = roomMembers.find((m) => m.role === 0 && m.robotId === seatId);
      const teamCls =
        team === 'red'
          ? 'border-red-500/35 bg-red-950/20'
          : 'border-blue-500/35 bg-blue-950/20';

      return (
        <div
          key={seatId}
          className={`p-2.5 rounded border ${teamCls} flex items-center justify-between gap-2`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs font-semibold text-slate-200">#{seatId}</span>
              {occupant ? (
                <span className="text-xs text-white truncate">{occupant.displayName}</span>
              ) : (
                <span className="text-[11px] text-slate-500">{t('web.room.emptySeat')}</span>
              )}
              {occupant?.isVerifiedIdentity && (
                <span title={t('web.room.verifiedIdentity')}>
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                </span>
              )}
            </div>
            {occupant && (
              <div className="flex items-center gap-1.5 mt-1">
                {transportBadge(occupant.connectionPath)}
                <span className="text-[10px] font-mono text-slate-400">{occupant.rttMs} ms</span>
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
              className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                occupant.isReady ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-400'
              }`}
            >
              {occupant.isReady ? t('web.room.ready') : 'WAIT'}
            </span>
          )}
        </div>
      );
    };

    return (
      <div className="w-full h-full flex flex-col bg-[#070b12] sm-tactical-grid text-slate-100 overflow-y-auto">
        <header className="flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 border-b border-slate-800 bg-slate-950/65 backdrop-blur-sm">
          <div className="flex items-center gap-3 min-w-0">
            <TacticalButton
              variant="ghost"
              size="sm"
              leftIcon={<ArrowLeft className="w-4 h-4" />}
              onClick={() => {
                void commands.leaveRoom?.();
                setScreen('lobby');
              }}
            >
              {t('web.room.leaveRoom')}
            </TacticalButton>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold truncate">{currentRoom.roomName}</h1>
                {sourceBadge(currentRoom.source)}
              </div>
              <div className="flex items-center gap-3 text-[11px] font-mono text-slate-400">
                <span>
                  {t('web.room.codeLabel')}:{' '}
                  <strong className="text-sky-300">{currentRoom.roomCode}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => void copyText(currentRoom.roomCode, 'roomCode')}
                  className="hover:text-white inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'roomCode' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <TacticalButton
              variant="secondary"
              size="sm"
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
              variant="secondary"
              size="sm"
              leftIcon={<Radio className="w-3.5 h-3.5" />}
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
              variant="primary"
              size="sm"
              onClick={() => void commands.startMatch?.()}
            >
              {t('web.room.startMatch')}
            </TacticalButton>
          </div>
        </header>

        <main className="max-w-7xl w-full mx-auto p-6 grid grid-cols-1 xl:grid-cols-3 gap-5 flex-1">
          {/* Seat Grid */}
          <ChamferPanel
            accent="sky"
            className="xl:col-span-2"
            header={
              <>
                <Users className="w-4 h-4 text-sky-400" />
                <span>{t('web.room.seatGrid')}</span>
              </>
            }
          >
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="text-xs font-bold text-red-400 uppercase tracking-wider">
                  {t('web.solo.teamRed')}
                </div>
                {redSeats.map((id) => renderSeatCard(id, 'red'))}
              </div>
              <div className="space-y-2">
                <div className="text-xs font-bold text-blue-400 uppercase tracking-wider">
                  {t('web.solo.teamBlue')}
                </div>
                {blueSeats.map((id) => renderSeatCard(id, 'blue'))}
              </div>
            </div>

            {spectators.length > 0 && (
              <div className="mt-4 pt-3 border-t border-slate-800 space-y-2">
                <div className="text-xs font-semibold text-slate-400">
                  {t('web.solo.teamSpectator')} ({spectators.length})
                </div>
                <div className="flex flex-wrap gap-2">
                  {spectators.map((m) => (
                    <span
                      key={m.peerId}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-slate-900 border border-slate-700 text-xs"
                    >
                      {m.displayName}
                      {m.isVerifiedIdentity && <ShieldCheck className="w-3 h-3 text-emerald-400" />}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </ChamferPanel>

          {/* Member List with live transport path + verified checkmark */}
          <ChamferPanel
            accent="slate"
            header={
              <>
                <Wifi className="w-4 h-4 text-emerald-400" />
                <span>{t('web.room.membersTitle', roomMembers.length)}</span>
              </>
            }
            bodyClassName="p-3 space-y-2 max-h-[380px] overflow-y-auto"
          >
            {roomMembers.map((member) => (
              <div
                key={member.peerId}
                className="p-2.5 rounded bg-slate-900/80 border border-slate-700/60 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {member.isOwner && <Crown className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                    <span className="text-xs font-semibold text-white truncate">{member.displayName}</span>
                    {member.isVerifiedIdentity && (
                      <span title={t('web.room.verifiedIdentity')}>
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      </span>
                    )}
                    {member.isAdmin && !member.isOwner && (
                      <span className="px-1 py-0.2 rounded text-[10px] bg-sky-500/20 text-sky-300">
                        {t('web.room.adminBadge')}
                      </span>
                    )}
                    {member.hasLocalEngine && (
                      <span className="px-1 py-0.2 rounded text-[10px] bg-amber-500/15 text-amber-300 font-mono">
                        MCU
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-mono text-slate-400 shrink-0">
                    {member.rttMs} ms
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    {transportBadge(member.connectionPath)}
                    <span className="text-[10px] font-mono text-slate-500 truncate">
                      {member.publicPlayerId}
                    </span>
                  </div>
                  {!member.isOwner && commands.kickMember && (
                    <button
                      type="button"
                      onClick={() => void commands.kickMember?.(member.peerId)}
                      className="text-[10px] text-red-400 hover:text-red-300 cursor-pointer"
                    >
                      Kick
                    </button>
                  )}
                </div>
              </div>
            ))}
          </ChamferPanel>

          {/* Room Rules Two-Card Editor */}
          <ChamferPanel
            accent="slate"
            header={
              <>
                <Shield className="w-4 h-4 text-sky-400" />
                <span>{t('web.room.rulesCardControls')}</span>
              </>
            }
            bodyClassName="p-4 space-y-2.5 text-xs"
          >
            {(
              [
                ['allowDirectControl', 'web.room.ruleAllowDirect'],
                ['followHostRobotParams', 'web.room.ruleFollowHostParams'],
                ['allowManualSentryControl', 'web.room.ruleManualSentry'],
                ['allowRobotUpright', 'web.room.ruleRobotUpright'],
                ['allowReturnToSpawn', 'web.room.ruleReturnSpawn'],
              ] as const
            ).map(([key, labelKey]) => (
              <label key={key} className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-slate-300">{t(labelKey)}</span>
                <input
                  type="checkbox"
                  checked={lobbyRules[key]}
                  onChange={(e) => handleRulePatch({ [key]: e.target.checked })}
                  className="accent-sky-400 w-4 h-4 cursor-pointer"
                />
              </label>
            ))}
          </ChamferPanel>

          <ChamferPanel
            accent="slate"
            header={
              <>
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <span>{t('web.room.rulesCardFairness')}</span>
              </>
            }
            bodyClassName="p-4 space-y-2.5 text-xs"
          >
            {(
              [
                ['allowExtraCameras', 'web.room.ruleExtraCameras'],
                ['allowOverheadHealthBars', 'web.room.ruleOverheadHp'],
                ['showEnemyInfo', 'web.room.ruleEnemyInfo'],
                ['allowDebugMode', 'web.room.ruleDebugMode'],
              ] as const
            ).map(([key, labelKey]) => (
              <label key={key} className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-slate-300">{t(labelKey)}</span>
                <input
                  type="checkbox"
                  checked={lobbyRules[key]}
                  onChange={(e) => handleRulePatch({ [key]: e.target.checked })}
                  className="accent-sky-400 w-4 h-4 cursor-pointer"
                />
              </label>
            ))}

            <div className="pt-2 border-t border-slate-800 space-y-1.5">
              <div className="text-slate-400">{t('web.room.ruleMinimap')}</div>
              <SegmentedControl<number>
                fullWidth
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
          </ChamferPanel>

          {/* Desktop Manual-Toggle LAN Web Server Sharing Card with QR Code */}
          <ChamferPanel
            accent={lanWebServerStatus.enabled ? 'emerald' : 'slate'}
            header={
              <>
                <Server className="w-4 h-4 text-emerald-400" />
                <span>{t('web.room.lanWebServerTitle')}</span>
              </>
            }
            headerRight={
              <CapabilityGateBadge
                requiredCapability="canHostLanWebServer"
                labelReady={lanWebServerStatus.enabled ? t('web.common.enabled') : t('web.common.disabled')}
                compact
              />
            }
            bodyClassName="p-4 space-y-3"
          >
            <p className="text-xs text-slate-400 leading-relaxed">{t('web.room.lanWebServerDesc')}</p>

            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] font-mono text-slate-400">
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
              <div className="flex flex-col sm:flex-row items-center gap-3 pt-2 border-t border-slate-800">
                {qrDataUrl && (
                  <img
                    src={qrDataUrl}
                    alt="LAN Web Server QR"
                    className="w-28 h-28 rounded bg-white p-1 shrink-0"
                  />
                )}
                <div className="space-y-2 min-w-0 flex-1 w-full">
                  <div className="text-[11px] text-emerald-300">{t('web.room.lanWebServerScanQr')}</div>
                  {(lanWebServerStatus.urls.length ? lanWebServerStatus.urls : [primaryLanUrl]).map((url) => (
                    <div key={url} className="flex items-center gap-1.5">
                      <code className="flex-1 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-[11px] font-mono text-sky-300 truncate">
                        {url}
                      </code>
                      <button
                        type="button"
                        onClick={() => void copyText(url, url)}
                        className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        title={t('web.common.copy')}
                      >
                        {copiedKey === url ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      </button>
                    </div>
                  ))}
                  <div className="text-[11px] font-mono text-slate-400">
                    {t('web.room.lanWebServerClients', lanWebServerStatus.connectedClients)}
                  </div>
                </div>
              </div>
            ) : (
              <div className="text-[11px] text-slate-500 pt-1">
                {t('web.room.lanWebServerDisabledHint')}
              </div>
            )}
          </ChamferPanel>
        </main>

        {renderNetworkDrawer()}
      </div>
    );
  }

  // ==================== UNIFIED LOBBY DIRECTORY VIEW ====================
  return (
    <div className="w-full h-full flex flex-col bg-[#070b12] sm-tactical-grid text-slate-100 overflow-y-auto">
      <header className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-slate-800 bg-slate-950/65 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <TacticalButton
            variant="ghost"
            size="sm"
            leftIcon={<ArrowLeft className="w-4 h-4" />}
            onClick={() => setScreen('menu')}
          >
            {t('web.common.back')}
          </TacticalButton>
          <div>
            <h1 className="text-lg font-bold tracking-wider">{t('web.lobby.title')}</h1>
            <p className="text-[11px] text-slate-400">{t('web.lobby.unifiedDesc')}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <TacticalButton
            variant="secondary"
            size="sm"
            loading={refreshing}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={() => void handleRefresh()}
          >
            {t('web.common.refresh')}
          </TacticalButton>
          <TacticalButton
            variant="secondary"
            size="sm"
            leftIcon={<Link2 className="w-3.5 h-3.5" />}
            onClick={() => setShowShareImport((v) => !v)}
          >
            {t('web.lobby.importShareCode')}
          </TacticalButton>
          <TacticalButton
            variant="secondary"
            size="sm"
            leftIcon={<Radio className="w-3.5 h-3.5" />}
            onClick={() => setShowNetworkDrawer(true)}
          >
            Relay / TURN
          </TacticalButton>
          <TacticalButton
            variant="primary"
            size="sm"
            leftIcon={<Plus className="w-4 h-4" />}
            onClick={() => setShowCreateDialog(true)}
          >
            {t('web.lobby.createRoom')}
          </TacticalButton>
        </div>
      </header>

      <main className="max-w-6xl w-full mx-auto p-6 space-y-5 flex-1">
        {/* Top controls: filter + 6-digit quick join */}
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
          <SegmentedControl<SourceFilter>
            value={sourceFilter}
            options={[
              { value: 'all', label: t('web.lobby.filterAll'), badge: String(rooms.length) },
              {
                value: 'webrtc',
                label: t('web.lobby.filterWebRtc'),
                badge: String(rooms.filter((r) => r.source === 'webrtc-public').length),
              },
              {
                value: 'lan',
                label: t('web.lobby.filterLan'),
                badge: String(rooms.filter((r) => r.source !== 'webrtc-public').length),
              },
            ]}
            onChange={setSourceFilter}
          />

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              maxLength={6}
              value={quickCode}
              onChange={(e) => setQuickCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder={t('web.lobby.quickJoinPlaceholder')}
              className="w-36 px-3 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100 tracking-widest"
            />
            <input
              type="password"
              value={quickPassword}
              onChange={(e) => setQuickPassword(e.target.value)}
              placeholder={t('web.lobby.passwordOptional')}
              className="w-36 px-3 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100"
            />
            <TacticalButton
              variant="primary"
              size="sm"
              disabled={quickCode.length !== 6}
              onClick={() => void commands.joinRoomByCode?.(quickCode, quickPassword || undefined)}
            >
              {t('web.lobby.joinByCode')}
            </TacticalButton>
          </div>
        </div>

        {/* Share code import strip */}
        {showShareImport && (
          <ChamferPanel accent="sky" bodyClassName="p-3 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={shareCodeInput}
              onChange={(e) => setShareCodeInput(e.target.value)}
              placeholder={t('web.lobby.shareCodePlaceholder')}
              className="flex-1 min-w-[220px] px-3 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs font-mono text-slate-100"
            />
            <TacticalButton
              variant="primary"
              size="sm"
              onClick={() => {
                if (!shareCodeInput.trim()) return;
                void commands.importRoomShareCode?.(shareCodeInput.trim());
                setShareCodeInput('');
                setShowShareImport(false);
              }}
            >
              {t('web.lobby.importShareCode')}
            </TacticalButton>
          </ChamferPanel>
        )}

        {/* Merged Unified Room List */}
        {filteredRooms.length === 0 ? (
          <ChamferPanel accent="slate" bodyClassName="p-12 text-center space-y-3">
            <Users className="w-10 h-10 text-slate-600 mx-auto" />
            <p className="text-sm text-slate-400">{t('web.lobby.emptyRooms')}</p>
            <TacticalButton
              variant="primary"
              size="sm"
              leftIcon={<Plus className="w-4 h-4" />}
              onClick={() => setShowCreateDialog(true)}
            >
              {t('web.lobby.createRoom')}
            </TacticalButton>
          </ChamferPanel>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {filteredRooms.map((room) => (
              <ChamferPanel
                key={`${room.source}:${room.roomId}`}
                accent={room.source === 'webrtc-public' ? 'sky' : 'emerald'}
                cutSize={10}
                bodyClassName="p-4 flex items-center justify-between gap-4"
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-sm text-white truncate">{room.roomName}</span>
                    {sourceBadge(room.source)}
                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-slate-300">
                      {room.format}
                    </span>
                    {room.hasPassword && <Lock className="w-3.5 h-3.5 text-amber-400" />}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-400">
                    <span>#{room.roomCode}</span>
                    <span>{room.hostName}</span>
                    <span>{t('web.lobby.membersRatio', room.memberCount, room.maxMembers)}</span>
                    {typeof room.rttMs === 'number' && <span>{room.rttMs} ms</span>}
                    <span className={room.allowDirectControl ? 'text-emerald-400' : 'text-amber-400'}>
                      {room.allowDirectControl ? t('web.lobby.directAllowed') : t('web.lobby.directLocked')}
                    </span>
                  </div>
                </div>
                <TacticalButton
                  variant="primary"
                  size="sm"
                  onClick={() => void handleJoinEntry(room)}
                >
                  {t('web.lobby.joinRoom')}
                </TacticalButton>
              </ChamferPanel>
            ))}
          </div>
        )}
      </main>

      {/* Password prompt modal */}
      {passwordTargetRoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm">
          <ChamferPanel
            accent="amber"
            className="w-full max-w-sm"
            header={
              <>
                <Lock className="w-4 h-4 text-amber-400" />
                <span>{t('web.lobby.roomPassword')}</span>
              </>
            }
            bodyClassName="p-4 space-y-3"
          >
            <div className="text-xs text-slate-300">{passwordTargetRoom.roomName}</div>
            <input
              type="password"
              value={passwordDraft}
              onChange={(e) => setPasswordDraft(e.target.value)}
              placeholder={t('web.lobby.roomPassword')}
              className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-sm text-slate-100"
            />
            <div className="flex justify-end gap-2">
              <TacticalButton variant="ghost" size="sm" onClick={() => setPasswordTargetRoom(null)}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton variant="primary" size="sm" onClick={() => void handleConfirmPasswordJoin()}>
                {t('web.lobby.joinRoom')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>
      )}

      {/* Create Room Dialog */}
      {showCreateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-sm">
          <ChamferPanel
            accent="sky"
            cutSize={14}
            className="w-full max-w-lg"
            header={
              <>
                <Plus className="w-4 h-4 text-sky-400" />
                <span>{t('web.lobby.createRoom')}</span>
              </>
            }
            headerRight={
              <button
                type="button"
                onClick={() => setShowCreateDialog(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
                aria-label={t('web.common.close')}
              >
                <X className="w-4 h-4" />
              </button>
            }
            bodyClassName="p-5 space-y-4 max-h-[85vh] overflow-y-auto"
          >
            <div className="space-y-1.5">
              <label className="text-xs text-slate-300">{t('web.lobby.roomName')}</label>
              <input
                type="text"
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
                placeholder={t('web.lobby.roomNamePlaceholder')}
                className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-sm text-slate-100"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs text-slate-300">{t('web.solo.arena')}</label>
                <select
                  value={newArenaId}
                  onChange={(e) => setNewArenaId(e.target.value as ArenaId)}
                  className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100"
                >
                  {arenaCatalog.map((a) => (
                    <option key={a.id} value={a.id}>
                      {t(a.labelKey)} ({a.format})
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs text-slate-300">{t('web.solo.venue')}</label>
                <select
                  value={newVenueId}
                  onChange={(e) => setNewVenueId(e.target.value as VenueId)}
                  className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-xs text-slate-100"
                >
                  {venueCatalog.map((v) => (
                    <option key={v.id} value={v.id}>
                      {t(v.labelKey)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs text-slate-300">{t('web.lobby.passwordOptional')}</label>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full px-3 py-2 rounded bg-slate-950 border border-slate-700 text-sm text-slate-100"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800 text-xs">
              {(
                [
                  ['allowDirectControl', 'web.room.ruleAllowDirect'],
                  ['followHostRobotParams', 'web.room.ruleFollowHostParams'],
                  ['allowManualSentryControl', 'web.room.ruleManualSentry'],
                  ['allowRobotUpright', 'web.room.ruleRobotUpright'],
                  ['allowOverheadHealthBars', 'web.room.ruleOverheadHp'],
                  ['allowExtraCameras', 'web.room.ruleExtraCameras'],
                ] as const
              ).map(([key, labelKey]) => (
                <label key={key} className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-slate-300">{t(labelKey)}</span>
                  <input
                    type="checkbox"
                    checked={newRules[key]}
                    onChange={(e) => setNewRules((prev) => ({ ...prev, [key]: e.target.checked }))}
                    className="accent-sky-400 w-4 h-4 cursor-pointer"
                  />
                </label>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <TacticalButton variant="ghost" size="sm" onClick={() => setShowCreateDialog(false)}>
                {t('web.common.cancel')}
              </TacticalButton>
              <TacticalButton variant="primary" size="sm" onClick={() => void handleCreateRoom()}>
                {t('web.lobby.createAndEnter')}
              </TacticalButton>
            </div>
          </ChamferPanel>
        </div>
      )}

      {renderNetworkDrawer()}
    </div>
  );
}

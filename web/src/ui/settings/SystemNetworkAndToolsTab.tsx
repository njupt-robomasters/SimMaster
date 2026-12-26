import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Trash2,
  Wifi,
} from 'lucide-react';
import type { TurnConfig } from '@/contracts';
import { useI18n } from '@/i18n';
import { DEFAULT_RELAY_ENDPOINTS } from '@/net/RelayPool';
import { isValidRelayWebSocketUrl, probeRelayWebSocket } from '@/net/relayProbe';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena/arenaTheme';
import { DesktopClientActions, isRunningInsideDesktopApp } from '@/ui/common/DesktopClientActions';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

export interface SystemNetworkAndToolsTabProps {
  onCopyText: (text: string, toastMsg: string) => void;
}

/**
 * Tab 3 (`工具与网络`): Signaling servers (MQTT / Nostr), collapsible TURN relay configuration,
 * and Desktop LAN Web sharing (compact single-line Desktop action bar in pure Web mode).
 */
export function SystemNetworkAndToolsTab({ onCopyText }: SystemNetworkAndToolsTabProps) {
  const { t } = useI18n();

  const relays = useAppStore((s) => s.relays);
  const turnConfig = useAppStore((s) => s.turnConfig);
  const capabilities = useAppStore((s) => s.capabilities);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const setRelays = useAppStore((s) => s.setRelays);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const updateRelayProbe = useAppStore((s) => s.updateRelayProbe);
  const patchTurnConfig = useAppStore((s) => s.patchTurnConfig);

  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('mqtt');
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [probingAll, setProbingAll] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [turnExpanded, setTurnExpanded] = useState(() => turnConfig.mode !== 'none');

  const isDesktopApp = isRunningInsideDesktopApp(capabilities.isElectronShell);
  const primaryLanUrl =
    lanWebServerStatus.urls[0] ??
    (lanWebServerStatus.port > 0 ? `http://127.0.0.1:${lanWebServerStatus.port}` : '');

  useEffect(() => {
    if (!lanWebServerStatus.enabled || !primaryLanUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(primaryLanUrl, {
      margin: 1,
      width: 120,
      color: { dark: '#0B121F', light: '#F8FAFC' },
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

  const handleProbeRelay = async (id: string, url: string) => {
    updateRelayProbe(id, 'checking', null);
    const res = commands.probeRelay
      ? await commands.probeRelay(id, url)
      : await probeRelayWebSocket(url);
    updateRelayProbe(id, res.ok ? 'online' : 'offline', res.latencyMs);
  };

  const handleProbeAllRelays = async () => {
    setProbingAll(true);
    try {
      await Promise.all(relays.map((r) => handleProbeRelay(r.id, r.url)));
    } finally {
      setProbingAll(false);
    }
  };

  const handleAddRelay = () => {
    const trimmed = newRelayUrl.trim();
    if (!isValidRelayWebSocketUrl(trimmed)) {
      pushToast('warning', t('web.network.invalidUrlToast'));
      return;
    }
    const added = addRelay(newRelayKind, trimmed);
    setNewRelayUrl('');
    pushToast('success', t('web.network.addedToast', added.url));
    void handleProbeRelay(added.id, added.url);
  };

  const handleResetDefaultRelays = () => {
    const defaults = DEFAULT_RELAY_ENDPOINTS.map((ep) => ({ ...ep }));
    setRelays(defaults);
    pushToast('info', t('web.network.resetToast'));
  };

  const handleSaveRelaysExplicit = () => {
    setRelays(relays.map((r) => ({ ...r })));
    pushToast('success', t('web.network.savedToast'));
  };

  const handleCopyLanUrl = (url: string) => {
    onCopyText(url, t('web.network.lanShareCopiedToast'));
    setCopiedUrl(url);
    window.setTimeout(() => setCopiedUrl((cur) => (cur === url ? null : cur)), 1500);
  };

  const handleTurnModeChange = (mode: TurnConfig['mode']) => {
    patchTurnConfig({ mode });
    if (mode !== 'none') {
      setTurnExpanded(true);
    }
  };

  const turnModeLabel =
    turnConfig.mode === 'cf-functions'
      ? 'CF Functions'
      : turnConfig.mode === 'host-local-secret'
        ? t('web.network.turnModeHostSecret')
        : t('web.network.turnModeStunOnly');

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.15fr_0.85fr] gap-5 overflow-hidden"
      data-system-tab-panel="network"
    >
      {/* Left column: Signaling Server List (MQTT / Nostr) */}
      <div className="min-h-0 flex flex-col overflow-hidden">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={SM_THEME.blue}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 flex flex-col gap-3 flex-1 min-h-0"
          data-system-relays-section
        >
          <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <Radio className="w-4 h-4 text-[#00B4D8]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                {t('web.network.signalingTitle')}
              </h2>
              <span className="font-mono text-[10.5px] text-[#7D95B2]">MQTT / Nostr</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <TacticalActionBtn
                variant="ghost"
                className="py-1 px-2 text-[11px]"
                disabled={probingAll}
                onClick={() => void handleProbeAllRelays()}
                data-probe-all-relays-btn
              >
                <RefreshCw className={`w-3 h-3 ${probingAll ? 'animate-spin' : ''}`} />
                <span>{t('web.lobby.relayProbe')}</span>
              </TacticalActionBtn>
              <TacticalActionBtn
                variant="ghost"
                className="py-1 px-2 text-[11px]"
                onClick={handleResetDefaultRelays}
                data-reset-relays-btn
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t('web.network.resetDefault')}</span>
              </TacticalActionBtn>
              <TacticalActionBtn
                variant="primary"
                className="py-1 px-2.5 text-[11px]"
                onClick={handleSaveRelaysExplicit}
                data-save-relays-btn
              >
                <Save className="w-3 h-3" />
                <span>{t('web.network.saveConfig')}</span>
              </TacticalActionBtn>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto sm-scroll pr-0.5 space-y-1.5">
            {relays.map((relay) => (
              <div
                key={relay.id}
                data-relay-row={relay.id}
                className="px-2.5 py-2 rounded-[3px] bg-[#070C15]/85 border border-[#243850] flex items-center justify-between gap-2"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={relay.enabled}
                      onChange={() => toggleRelay(relay.id)}
                      className="accent-[#00B4D8] cursor-pointer"
                      aria-label={t('web.network.enableAria', relay.url)}
                    />
                    <span className="px-1.5 py-[1px] rounded-[2px] text-[10px] font-mono uppercase bg-[#0F1B2C] border border-[#334964] text-[#9BB0C9]">
                      {relay.kind}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 text-[10px] font-mono ${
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
                        ? `${relay.latencyMs} ms`
                        : relay.status === 'offline'
                          ? t('web.network.statusOffline')
                          : relay.status === 'checking'
                            ? t('web.network.statusChecking')
                            : '--'}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[#B4C6DA] truncate pl-5">
                    {relay.url}
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleProbeRelay(relay.id, relay.url)}
                    className="p-1.5 rounded hover:bg-[#17283D] text-[#9BB0C9] hover:text-[#38C8E8] cursor-pointer"
                    title={t('web.lobby.relayProbe')}
                    aria-label={t('web.network.probeAria', relay.url)}
                  >
                    <Wifi className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeRelay(relay.id)}
                    className="p-1.5 rounded hover:bg-[#E63946]/20 text-[#9BB0C9] hover:text-[#FF7883] cursor-pointer"
                    title={t('web.network.deleteNodeTitle')}
                    aria-label={t('web.network.deleteAria', relay.url)}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* Add New Signaling Server Row */}
          <div className="shrink-0 flex flex-wrap sm:flex-nowrap items-center gap-2 pt-1">
            <select
              value={newRelayKind}
              onChange={(e) => setNewRelayKind(e.target.value as 'mqtt' | 'nostr')}
              aria-label={t('web.network.protocolAria')}
              className="sm-select text-xs h-[32px]"
            >
              <option value="mqtt">MQTT</option>
              <option value="nostr">Nostr</option>
            </select>
            <input
              type="text"
              data-relay-url-input
              value={newRelayUrl}
              onChange={(e) => setNewRelayUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddRelay();
                }
              }}
              placeholder="wss://broker.example.com:8084/mqtt"
              className="flex-1 min-w-[160px] h-[32px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
            />
            <TacticalActionBtn
              variant="primary"
              className="py-1.5 px-3 text-[11.5px] shrink-0"
              onClick={handleAddRelay}
              data-add-relay-btn
            >
              {t('web.network.addBtn')}
            </TacticalActionBtn>
          </div>
        </ArenaChamferFrame>
      </div>

      {/* Right column: Compact Collapsible TURN Relay Config + LAN Web Sharing */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#38C8E8"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-turn-section
        >
          <button
            type="button"
            onClick={() => setTurnExpanded((v) => !v)}
            aria-expanded={turnExpanded}
            data-turn-collapse-btn
            className="w-full flex items-center justify-between gap-2 text-left cursor-pointer group"
          >
            <div className="flex items-center gap-2">
              <Network className="w-4 h-4 text-[#38C8E8]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                {t('web.network.turnTitle')}
              </h2>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[10.5px] text-[#7CE6FC]">{turnModeLabel}</span>
              {turnExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-[#8AA5C2] group-hover:text-white" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-[#8AA5C2] group-hover:text-white" />
              )}
            </div>
          </button>

          <NativeSegmentedSelector<TurnConfig['mode']>
            height={28}
            value={turnConfig.mode}
            options={[
              { value: 'none', label: t('web.network.turnModeStunOnly') },
              { value: 'cf-functions', label: 'CF Functions' },
              { value: 'host-local-secret', label: t('web.network.turnModeHostSecret') },
            ]}
            onChange={handleTurnModeChange}
          />

          {turnExpanded && (
            <div className="space-y-2.5 pt-1 border-t border-[#22354D]/80" data-turn-details>
              {turnConfig.mode === 'cf-functions' && (
                <div className="space-y-1">
                  <label className="text-[11px] text-[#95ABC6]">
                    {t('web.network.turnCfUrl')}
                  </label>
                  <input
                    type="text"
                    value={turnConfig.cfEndpointUrl}
                    onChange={(e) => patchTurnConfig({ cfEndpointUrl: e.target.value })}
                    className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                  />
                </div>
              )}

              {turnConfig.mode === 'host-local-secret' && (
                <div className="space-y-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] text-[#95ABC6]">
                      {t('web.network.turnUrlsLabel')}
                    </label>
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
                      className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_112px] gap-2">
                    <div className="space-y-1">
                      <label className="text-[11px] text-[#95ABC6]">
                        {t('web.network.turnSecretLabel')}
                      </label>
                      <input
                        type="password"
                        value={turnConfig.sharedSecret}
                        onChange={(e) => patchTurnConfig({ sharedSecret: e.target.value })}
                        className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] text-[#95ABC6]">
                        {t('web.network.turnTtlLabel')}
                      </label>
                      <input
                        type="number"
                        min={60}
                        max={86400}
                        value={turnConfig.ttlSeconds}
                        onChange={(e) =>
                          patchTurnConfig({ ttlSeconds: Number(e.target.value) || 3600 })
                        }
                        className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[11px] text-[#95ABC6]">
                  {t('web.network.stunUrlsLabel')}
                </label>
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
                  className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>
            </div>
          )}
        </ArenaChamferFrame>

        {/* LAN Web Sharing: toggle + QR in Desktop app; compact single-line Desktop action bar in pure Web */}
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={capabilities.canHostLanWebServer ? SM_THEME.greenBright : '#4A6584'}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className={capabilities.canHostLanWebServer ? 'p-4 space-y-3' : 'px-4 py-3'}
          data-system-lan-share-section
        >
          {capabilities.canHostLanWebServer ? (
            <>
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-[#36D97C]" />
                <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                  {t('web.network.lanShareTitle')}
                </h2>
              </div>

              <TacticalToggleSwitch
                compact
                title={t('web.network.lanShareToggle', lanWebServerStatus.port)}
                description={t('web.network.lanShareDesc')}
                disabled={!capabilities.canHostLanWebServer}
                checked={lanWebServerStatus.enabled}
                onChange={(enabled) => void commands.toggleLanWebServer?.(enabled)}
              />

              {lanWebServerStatus.enabled ? (
                <div className="pt-2 border-t border-[#22354D] space-y-2.5">
                  <div className="flex items-start gap-3">
                    {qrDataUrl && (
                      <img
                        src={qrDataUrl}
                        alt="LAN Web Share QR"
                        className="w-[88px] h-[88px] rounded-[2px] bg-white p-1 shrink-0"
                      />
                    )}
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="text-[11px] text-[#7FE8AE]">
                        {t('web.network.lanShareClients', lanWebServerStatus.connectedClients)}
                      </div>
                      {(lanWebServerStatus.urls.length > 0
                        ? lanWebServerStatus.urls
                        : [primaryLanUrl]
                      )
                        .filter(Boolean)
                        .map((url) => (
                          <div key={url} className="flex items-center gap-1.5">
                            <code className="flex-1 px-2 py-1 rounded-[2px] bg-[#070C15] border border-[#263C56] font-mono text-[11px] text-[#38C8E8] truncate">
                              {url}
                            </code>
                            <button
                              type="button"
                              onClick={() => handleCopyLanUrl(url)}
                              className="p-1.5 rounded bg-[#142538] hover:bg-[#1C334D] border border-[#334964] text-[#DCE8F5] cursor-pointer shrink-0"
                              title={t('web.network.lanShareCopyTitle')}
                            >
                              {copiedUrl === url ? (
                                <Check className="w-3 h-3 text-[#36D97C]" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </button>
                          </div>
                        ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-[11.5px] text-[#8DA6C2]">
                  {t('web.network.lanShareOffHint')}
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <Server className="w-4 h-4 text-[#6F8AA8] shrink-0" />
                <span className="text-[13px] font-semibold text-[#E5F0FB] whitespace-nowrap">
                  {t('web.network.lanShareTitle')}
                </span>
                <span className="px-1.5 py-0.5 rounded-[2px] bg-[#132033] border border-[#2A405C] text-[10px] text-[#8FA8C4] whitespace-nowrap">
                  {isDesktopApp
                    ? t('web.network.lanShareEnginePending')
                    : t('web.capability.requiresLocalEngine')}
                </span>
              </div>
              {!isDesktopApp && <DesktopClientActions size="sm" />}
            </div>
          )}
        </ArenaChamferFrame>
      </div>
    </div>
  );
}

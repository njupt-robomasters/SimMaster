import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Download,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Trash2,
  Wifi,
  Zap,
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
import {
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from './graphicsPresetUtils';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

export interface SystemNetworkAndToolsTabProps {
  onCopyText: (text: string, toastMsg: string) => void;
}

/**
 * Tab 3 (`工具与网络`): Relay server list configuration & probing, STUN/TURN traversal settings,
 * desktop LAN Web sharing switch/URLs/QR, and local multiplayer network status summary.
 */
export function SystemNetworkAndToolsTab({ onCopyText }: SystemNetworkAndToolsTabProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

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

  const enabledRelaysCount = relays.filter((r) => r.enabled).length;
  const onlineRelaysCount = relays.filter((r) => r.enabled && r.status === 'online').length;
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
      pushToast('warning', '中继地址必须以 wss:// 或 ws:// 开头');
      return;
    }
    const added = addRelay(newRelayKind, trimmed);
    setNewRelayUrl('');
    pushToast('success', `已添加中继节点：${added.url}`);
    void handleProbeRelay(added.id, added.url);
  };

  const handleResetDefaultRelays = () => {
    const defaults = DEFAULT_RELAY_ENDPOINTS.map((ep) => ({ ...ep }));
    setRelays(defaults);
    pushToast('info', '已恢复默认中继服务器列表');
  };

  const handleSaveRelaysExplicit = () => {
    setRelays(relays.map((r) => ({ ...r })));
    pushToast('success', '已保存中继服务器配置');
  };

  const handleCopyLanUrl = (url: string) => {
    onCopyText(url, '已复制局域网访问地址');
    setCopiedUrl(url);
    window.setTimeout(() => setCopiedUrl((cur) => (cur === url ? null : cur)), 1500);
  };

  const turnModeLabel =
    turnConfig.mode === 'cf-functions'
      ? 'CF Functions'
      : turnConfig.mode === 'host-local-secret'
        ? '房主本机密钥'
        : '仅 STUN';

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.15fr_0.85fr] gap-5 overflow-hidden"
      data-system-tab-panel="network"
    >
      {/* Left column: Relay Server List + STUN/TURN Configuration */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={SM_THEME.blue}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-relays-section
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio className="w-4 h-4 text-[#00B4D8]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                中继服务器列表 (MQTT / Nostr)
              </h2>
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
                <span>恢复默认</span>
              </TacticalActionBtn>
              <TacticalActionBtn
                variant="primary"
                className="py-1 px-2.5 text-[11px]"
                onClick={handleSaveRelaysExplicit}
                data-save-relays-btn
              >
                <Save className="w-3 h-3" />
                <span>保存配置</span>
              </TacticalActionBtn>
            </div>
          </div>

          <div className="space-y-1.5 max-h-[248px] overflow-y-auto sm-scroll pr-0.5">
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
                      aria-label={`启用 ${relay.url}`}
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
                          ? '不可达'
                          : relay.status === 'checking'
                            ? '探测中…'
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
                    title="测速探测"
                    aria-label={`探测 ${relay.url}`}
                  >
                    <Wifi className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeRelay(relay.id)}
                    className="p-1.5 rounded hover:bg-[#E63946]/20 text-[#9BB0C9] hover:text-[#FF7883] cursor-pointer"
                    title="删除节点"
                    aria-label={`删除 ${relay.url}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* Add New Relay Row */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 pt-1">
            <select
              value={newRelayKind}
              onChange={(e) => setNewRelayKind(e.target.value as 'mqtt' | 'nostr')}
              aria-label="中继协议"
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
              添加
            </TacticalActionBtn>
          </div>
        </ArenaChamferFrame>

        {/* STUN / TURN Traversal Config */}
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#38C8E8"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-turn-section
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">STUN / TURN 穿透配置</h2>
            <span className="font-mono text-[10.5px] text-[#7CE6FC]">{turnModeLabel}</span>
          </div>

          <NativeSegmentedSelector<TurnConfig['mode']>
            height={28}
            value={turnConfig.mode}
            options={[
              { value: 'none', label: '仅 STUN' },
              { value: 'cf-functions', label: 'CF Functions' },
              { value: 'host-local-secret', label: '房主本机密钥' },
            ]}
            onChange={(mode) => patchTurnConfig({ mode })}
          />

          {turnConfig.mode === 'cf-functions' && (
            <div className="space-y-1">
              <label className="text-[11px] text-[#95ABC6]">Cloudflare Functions 端点 URL</label>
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
                <label className="text-[11px] text-[#95ABC6]">Coturn TURN 地址（逗号分隔）</label>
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
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_120px] gap-2">
                <div className="space-y-1">
                  <label className="text-[11px] text-[#95ABC6]">静态共享密钥</label>
                  <input
                    type="password"
                    value={turnConfig.sharedSecret}
                    onChange={(e) => patchTurnConfig({ sharedSecret: e.target.value })}
                    className="w-full h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-[#95ABC6]">有效期（秒）</label>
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
            <label className="text-[11px] text-[#95ABC6]">STUN 服务器（逗号分隔）</label>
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
        </ArenaChamferFrame>
      </div>

      {/* Right column: Desktop LAN Web Share + Local Multiplayer Network Status */}
      <div className="min-h-0 overflow-y-auto sm-scroll pr-1 space-y-4">
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor={capabilities.canHostLanWebServer ? SM_THEME.greenBright : '#4A6584'}
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-lan-share-section
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-[#36D97C]" />
              <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">桌面端局域网网页共享</h2>
            </div>
          </div>

          {capabilities.canHostLanWebServer ? (
            <>
              <TacticalToggleSwitch
                compact
                title={`开启局域网网页共享 (端口 ${lanWebServerStatus.port})`}
                description="同局域网电脑或移动设备可直接通过浏览器访问并免安装联机"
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
                        局域网访问地址 · 已接入 {lanWebServerStatus.connectedClients} 台客户端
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
                              title="复制局域网地址"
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
                  开启后将生成局域网访问地址与二维码，支持纯内网环境零依赖联机。
                </div>
              )}
            </>
          ) : (
            <div className="space-y-2.5">
              <p className="text-[11.5px] text-[#95ABC6] leading-relaxed">
                启动桌面端后可开启局域网网页共享与 mDNS 局域网房间自动发现，供同局域网设备直接通过浏览器访问。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => invokeLocalClientWakeup(commands, pushToast, isEn)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#14273C] hover:bg-[#1B3450] border border-[#325275] text-[11.5px] font-semibold text-[#7CE6FC] cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5" />
                  <span>启动桌面端</span>
                </button>
                <button
                  type="button"
                  onClick={() => notifyDesktopClientDownload(pushToast, isEn)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#101A2A] hover:bg-[#18283E] border border-[#2B405A] text-[11.5px] font-semibold text-[#B5CBE0] cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>下载桌面端</span>
                </button>
              </div>
            </div>
          )}
        </ArenaChamferFrame>

        {/* Local Multiplayer Network Status & Connection Guide */}
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="left"
          accentColor="#38C8E8"
          surfaceColor={CARD_SURFACE}
          borderColor={CARD_BORDER}
          className="p-4 space-y-3"
          data-system-network-status-section
        >
          <div className="flex items-center gap-2">
            <Network className="w-4 h-4 text-[#38C8E8]" />
            <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">本机联机网络状态</h2>
          </div>

          <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
            <div className="px-2.5 py-2 rounded bg-[#070C15]/85 border border-[#22354D]">
              <div className="text-[#7A93B0]">已启用中继</div>
              <div className="text-[#DCE8F5] font-semibold mt-0.5">
                {enabledRelaysCount} 个
                {onlineRelaysCount > 0 ? (
                  <span className="text-[#36D97C] ml-1">({onlineRelaysCount} 在线)</span>
                ) : null}
              </div>
            </div>
            <div className="px-2.5 py-2 rounded bg-[#070C15]/85 border border-[#22354D]">
              <div className="text-[#7A93B0]">NAT 穿透模式</div>
              <div className="text-[#7CE6FC] font-semibold mt-0.5">{turnModeLabel}</div>
            </div>
            <div className="px-2.5 py-2 rounded bg-[#070C15]/85 border border-[#22354D]">
              <div className="text-[#7A93B0]">安全上下文</div>
              <div
                className={`font-semibold mt-0.5 ${
                  capabilities.isSecureContext ? 'text-[#36D97C]' : 'text-[#F4A261]'
                }`}
              >
                {capabilities.isSecureContext ? 'HTTPS / 本地安全域' : 'HTTP 局域网模式'}
              </div>
            </div>
            <div className="px-2.5 py-2 rounded bg-[#070C15]/85 border border-[#22354D]">
              <div className="text-[#7A93B0]">局域网 mDNS 发现</div>
              <div
                className={`font-semibold mt-0.5 ${
                  capabilities.canOfflineLanMdns ? 'text-[#36D97C]' : 'text-[#8DA6C2]'
                }`}
              >
                {capabilities.canOfflineLanMdns ? '可用' : '需启动桌面端'}
              </div>
            </div>
          </div>

          <div className="space-y-1.5 text-[11.5px] text-[#95ABC6] leading-relaxed pt-1 border-t border-[#22354D]">
            <div>
              • <strong className="text-[#DCE8F5]">公网直连与穿透</strong>：通过已启用的
              MQTT/Nostr 中继完成信令交换，优先使用 IPv6 / 局域网直连，必要时回退至
              STUN/TURN。
            </div>
            <div>
              • <strong className="text-[#DCE8F5]">局域网免安装联机</strong>：开启桌面端局域网网页共享后，同局域网设备可直接通过浏览器扫码接入，无需访问公网。
            </div>
            <div>
              • <strong className="text-[#DCE8F5]">6 位房间号直连</strong>：在主菜单进入「加入比赛」输入
              6 位房间号即可跨端直连进场。
            </div>
          </div>
        </ArenaChamferFrame>
      </div>
    </div>
  );
}

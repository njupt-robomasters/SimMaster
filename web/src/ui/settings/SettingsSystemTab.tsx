import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Gamepad2,
  KeyRound,
  Plus,
  RotateCcw,
  Trash2,
  Wifi,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_KEY_BINDINGS,
  DEFAULT_RENDER_QUALITY,
  type KeyBindingsConfig,
  type LogLevel,
  type TurnConfig,
} from '@/contracts';
import type { LanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';
import { CapabilityGateBadge, triggerDesktopDownload, triggerLocalEngineWakeup } from '@/ui/common';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena/arenaTheme';
import { AssetCacheInspector } from '@/ui/panels/AssetCacheInspector';
import { formatByteSize } from './graphicsPresetUtils';

export const KEYBIND_LABELS: Record<string, string> = {
  moveForward: '前进',
  moveBackward: '后退',
  moveLeft: '左移',
  moveRight: '右移',
  spinTop: '小陀螺',
  jump: '跳跃',
  crouchFold: '折叠 / 下蹲',
  superCap: '超级电容',
  powerRuneInteract: '能量机关交互',
  quickBuyAmmo: '补给弹丸',
  quickBuyHp: '远程回血',
  quickRespawn: '快速复活',
  uprightRobot: '一键扶正',
  toggleCursor: '切换光标',
  openSettings: '菜单 / 设置',
  openOscilloscope: '示波器',
  openVt13: 'VT13 遥控器',
};

const KEYBIND_ACTIONS = Object.keys(DEFAULT_KEY_BINDINGS) as Array<keyof KeyBindingsConfig>;

const LANGUAGE_OPTIONS: Array<{ value: LanguagePreference; label: string }> = [
  { value: 'auto', label: '跟随系统' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' },
];

const LOG_LEVEL_OPTIONS: Array<{ value: LogLevel; label: string }> = [
  { value: 'Error', label: '错误' },
  { value: 'Warn', label: '警告' },
  { value: 'Info', label: '信息' },
  { value: 'Debug', label: '调试' },
];

const TURN_MODE_OPTIONS: Array<{ value: TurnConfig['mode']; label: string }> = [
  { value: 'cf-functions', label: '托管接口' },
  { value: 'host-local-secret', label: '自建共享密钥' },
  { value: 'none', label: '仅直连' },
];

export interface SettingsSystemTabProps {
  capturingKey: keyof KeyBindingsConfig | null;
  onToggleCaptureKey: (action: keyof KeyBindingsConfig) => void;
  onCloseSettings: () => void;
}

/**
 * Stage 2 System Tab: language, key bindings & touch layout, player identity key,
 * local engine & LAN sharing (+ collapsible advanced network drawer), offline logs,
 * and directory-tree `AssetCacheInspector`.
 */
export function SettingsSystemTab({
  capturingKey,
  onToggleCaptureKey,
  onCloseSettings,
}: SettingsSystemTabProps) {
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const capabilities = useAppStore((s) => s.capabilities);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const logLevel = useAppStore((s) => s.logLevel);
  const logStats = useAppStore((s) => s.logStats);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);
  const identity = useAppStore((s) => s.identity);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const relays = useAppStore((s) => s.relays);
  const turnConfig = useAppStore((s) => s.turnConfig);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const openOverlay = useAppStore((s) => s.openOverlay);
  const setRenderQuality = useAppStore((s) => s.setRenderQuality);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const setLogLevel = useAppStore((s) => s.setLogLevel);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const patchTurnConfig = useAppStore((s) => s.patchTurnConfig);

  const [exportingLogs, setExportingLogs] = useState(false);
  const [clearingAllCaches, setClearingAllCaches] = useState(false);
  const [advancedNetOpen, setAdvancedNetOpen] = useState(false);
  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('nostr');
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [copiedId, setCopiedId] = useState(false);

  const handleCopyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(true);
      pushToast('success', msg);
      window.setTimeout(() => setCopiedId(false), 1500);
    } catch {
      pushToast('info', text);
    }
  };

  const handleExportZip = async () => {
    setExportingLogs(true);
    try {
      await commands.exportDiagnosticLogsZip?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setExportingLogs(false);
    }
  };

  const handleClearAllWebCachesAndReload = async () => {
    setClearingAllCaches(true);
    try {
      await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: true,
      });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
      setClearingAllCaches(false);
    }
  };

  const logCards = logStats
    ? [
        { label: '本地日志条数', value: String(logStats.totalRecords), cls: 'text-[#DCE8F5]' },
        {
          label: '存储占用',
          value: `${formatByteSize(logStats.estimatedBytes)} / ${formatByteSize(logStats.maxBytes)}`,
          cls: 'text-[#7CE6FC]',
        },
        { label: '保留天数', value: `${logStats.retentionDays} 天`, cls: 'text-[#DCE8F5]' },
      ]
    : [];

  return (
    <>
      {/* Language */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5">
        <div className="grid grid-cols-[108px_minmax(280px,340px)] items-center gap-2">
          <span className="text-[13px] font-bold text-[#F1F6FC]">界面语言</span>
          <NativeSegmentedSelector<LanguagePreference> height={28} value={language} options={LANGUAGE_OPTIONS} onChange={setLanguage} />
        </div>
      </ArenaChamferFrame>

      {/* Keybinds & Touch Layout */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.greenBright} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Gamepad2 className="w-4 h-4 text-[#36D97C]" />
            <span className="text-[13px] font-bold text-[#F1F6FC]">键位绑定与触控布局</span>
          </div>
          <div className="flex items-center gap-2">
            <TacticalActionBtn
              variant="primary"
              className="py-1 px-2.5 text-[11px]"
              onClick={() => {
                onCloseSettings();
                openOverlay('touchEditor');
              }}
            >
              触控布局编辑器
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="ghost"
              className="py-1 px-2.5 text-[11px]"
              onClick={() => {
                resetKeyBindings();
                pushToast('info', '已恢复默认键位');
              }}
            >
              <RotateCcw className="w-3 h-3" />
              恢复默认
            </TacticalActionBtn>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-1.5">
          {KEYBIND_ACTIONS.map((action) => {
            const listening = capturingKey === action;
            return (
              <div key={action} className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-[3px] bg-[#070B12]/80 border border-[#283C54]">
                <span className="text-[11px] text-[#C2D4E8] truncate">{KEYBIND_LABELS[action] ?? action}</span>
                <button
                  type="button"
                  onClick={() => onToggleCaptureKey(action)}
                  className={`min-w-[68px] px-1.5 py-0.5 rounded-[2px] font-mono text-[10.5px] cursor-pointer ${
                    listening
                      ? 'bg-[#3B2814] border border-[#F4A261] text-[#FFE0B5] animate-pulse'
                      : 'bg-[#121F30] border border-[#385575] text-[#7CE6FC] hover:border-[#00D4FF]'
                  }`}
                >
                  {listening ? '请按键…' : keyBindings[action]}
                </button>
              </div>
            );
          })}
        </div>
      </ArenaChamferFrame>

      {/* Player Identity Key */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.amber} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#F4C461]" />
            <span className="text-[13px] font-bold text-[#F1F6FC]">选手身份密钥</span>
          </div>
          <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" onClick={() => openOverlay('identityModal')}>
            {identity ? '管理身份密钥' : '创建 / 导入密钥'}
          </TacticalActionBtn>
        </div>
        {identity ? (
          <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-[4px] bg-[#070B12]/85 border border-[#2C425E]">
            <div className="space-y-0.5">
              <div className="text-[12px] font-semibold text-white">
                {identity.displayName}{' '}
                <span className="font-mono text-[10px] text-[#7CE6FC]">({identity.algorithm})</span>
              </div>
              <div className="font-mono text-[11px] text-[#36D97C]">{identity.publicPlayerId}</div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyText(identity.publicPlayerId, '已复制公开选手 UID')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#18293E] border border-[#355478] text-[10.5px] text-[#DCE8F5] cursor-pointer"
              >
                {copiedId ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                复制 UID
              </button>
              <button
                type="button"
                onClick={() => void handleCopyText(identity.identityCode, '已复制身份私钥')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#2B2214] border border-[#8F6A2E] text-[10.5px] text-[#F4C461] cursor-pointer"
              >
                <Copy className="w-3 h-3" />
                复制私钥
              </button>
            </div>
          </div>
        ) : (
          <div className="text-[11px] text-[#95ABC6]">尚未设置选手身份密钥，点击上方按钮创建或导入。</div>
        )}
      </ArenaChamferFrame>

      {/* Local Engine, LAN Sharing & Collapsible Advanced Network Drawer */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wifi className="w-4 h-4 text-[#7CE6FC]" />
            <span className="text-[13px] font-bold text-[#F1F6FC]">本地引擎与网络</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <CapabilityGateBadge requiredCapability="localEngineConnected" labelReady="本地引擎已连接" labelLocked="未连接本地引擎" showActions={false} />
            {!capabilities.localEngineConnected && (
              <>
                <TacticalActionBtn variant="amber" className="py-1 px-2.5 text-[11px]" onClick={() => triggerLocalEngineWakeup(commands.wakeupLocalEngine)}>
                  <Zap className="w-3 h-3" />
                  <span>启动本地引擎</span>
                </TacticalActionBtn>
                <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" onClick={() => triggerDesktopDownload(commands.openDesktopDownload)}>
                  <Download className="w-3 h-3" />
                  <span>获取桌面端</span>
                </TacticalActionBtn>
              </>
            )}
          </div>
        </div>

        <TacticalToggleSwitch
          title={`局域网网页共享 (端口 ${lanWebServerStatus.port})`}
          description={lanWebServerStatus.urls.length > 0 ? lanWebServerStatus.urls.join(' · ') : '需连接本地桌面端后启用'}
          disabled={!capabilities.canHostLanWebServer}
          checked={lanWebServerStatus.enabled}
          onChange={(enabled) => void commands.toggleLanWebServer?.(enabled)}
        />

        <div className="pt-1 border-t border-[#22354D]">
          <button
            type="button"
            onClick={() => setAdvancedNetOpen((v) => !v)}
            className="text-[11.2px] font-semibold text-[#7CE6FC] hover:underline cursor-pointer"
          >
            {advancedNetOpen ? '▾ 收起高级网络设置' : '▸ 高级网络设置（自定义中继 / 穿透）'}
          </button>
          {advancedNetOpen && (
            <div className="mt-2.5 space-y-3 p-2.5 rounded-[4px] bg-[#070B12]/85 border border-[#283C54]">
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-[#C2D4E8]">自定义信令节点</div>
                {relays.map((r) => (
                  <div key={r.id} className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#0E1624] border border-[#243850] text-[10.8px]">
                    <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                      <input type="checkbox" checked={r.enabled} onChange={() => toggleRelay(r.id)} className="accent-[#00B4D8]" />
                      <span className="uppercase font-mono text-[#7CE6FC] text-[9.5px]">{r.kind}</span>
                      <span className="font-mono text-[#DCE8F5] truncate">{r.url}</span>
                    </label>
                    <button type="button" onClick={() => removeRelay(r.id)} className="text-[#95ABC6] hover:text-[#E63946] cursor-pointer" title="移除节点">
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
                <div className="flex gap-1.5">
                  <select value={newRelayKind} onChange={(e) => setNewRelayKind(e.target.value as 'mqtt' | 'nostr')} className="h-[26px] px-1.5 rounded bg-[#0E1624] border border-[#304663] text-[11px] text-[#DCE8F5]">
                    <option value="nostr">Nostr</option>
                    <option value="mqtt">MQTT</option>
                  </select>
                  <input type="text" value={newRelayUrl} onChange={(e) => setNewRelayUrl(e.target.value)} placeholder="wss://relay.example.com" className="flex-1 h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]" />
                  <button
                    type="button"
                    onClick={() => {
                      if (!newRelayUrl.trim()) return;
                      addRelay(newRelayKind, newRelayUrl);
                      setNewRelayUrl('');
                    }}
                    className="inline-flex items-center gap-1 px-2.5 h-[26px] rounded bg-[#182F46] border border-[#3888C5] text-[11px] text-[#7CE6FC] cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    添加
                  </button>
                </div>
              </div>
              <div className="space-y-1.5 pt-2 border-t border-[#1D2F45]">
                <div className="text-[11px] font-semibold text-[#C2D4E8]">中继加速凭据</div>
                <NativeSegmentedSelector<TurnConfig['mode']> height={26} value={turnConfig.mode} options={TURN_MODE_OPTIONS} onChange={(mode) => patchTurnConfig({ mode })} />
                {turnConfig.mode === 'cf-functions' && (
                  <input type="text" value={turnConfig.cfEndpointUrl} onChange={(e) => patchTurnConfig({ cfEndpointUrl: e.target.value })} placeholder="/api/turn-credentials" className="w-full h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]" />
                )}
                {turnConfig.mode === 'host-local-secret' && (
                  <input type="password" value={turnConfig.sharedSecret} onChange={(e) => patchTurnConfig({ sharedSecret: e.target.value })} placeholder="自建中继共享密钥" className="w-full h-[26px] px-2 rounded bg-[#0E1624] border border-[#304663] font-mono text-[11px] text-[#F1F6FC]" />
                )}
              </div>
            </div>
          )}
        </div>
      </ArenaChamferFrame>

      {/* Offline Logs & Diagnostics Export */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor="#38C8E8" surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-bold text-[#F1F6FC]">离线日志管理</span>
          <div className="flex items-center gap-2">
            <TacticalActionBtn variant="primary" className="py-1 px-2.5 text-[11px]" disabled={exportingLogs} onClick={() => void handleExportZip()}>
              <Download className="w-3.5 h-3.5" />
              <span>{exportingLogs ? '打包中…' : '导出诊断包 (ZIP)'}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="danger"
              className="py-1 px-2.5 text-[11px]"
              onClick={() => {
                setRenderQuality({
                  ...DEFAULT_RENDER_QUALITY,
                  mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
                  aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
                });
                resetKeyBindings();
                pushToast('info', '已恢复默认画质与键位配置');
              }}
            >
              重置配置
            </TacticalActionBtn>
          </div>
        </div>
        <div className="grid grid-cols-[76px_312px] items-center gap-2">
          <span className="text-[11.5px] text-[#7A93B0]">日志等级</span>
          <NativeSegmentedSelector<LogLevel> height={28} value={logLevel} options={LOG_LEVEL_OPTIONS} onChange={setLogLevel} />
        </div>
        {logCards.length > 0 && (
          <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
            {logCards.map((c) => (
              <div key={c.label} className="p-2 rounded bg-[#070B12]/85 border border-[#283C54]">
                <div className="text-[#7A93B0]">{c.label}</div>
                <div className={`${c.cls} font-semibold`}>{c.value}</div>
              </div>
            ))}
          </div>
        )}
      </ArenaChamferFrame>

      {/* Asset Cache Inspector (intact with hard identity exemption) */}
      <AssetCacheInspector
        assetCacheSummary={assetCacheSummary}
        clearingAllCaches={clearingAllCaches}
        onRefreshManifest={() => void commands.refreshAssetManifest?.()}
        onClearAssetCache={() => void commands.clearAssetCache?.()}
        onClearAllWebCaches={() => void handleClearAllWebCachesAndReload()}
        onCopyUrl={(url) => void handleCopyText(url, '已复制资产下载地址')}
      />
    </>
  );
}

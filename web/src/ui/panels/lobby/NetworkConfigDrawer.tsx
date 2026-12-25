import React, { useState } from 'react';
import { Radio, RefreshCw, Trash2, Wifi, X } from 'lucide-react';
import type { TurnConfig } from '@/contracts';
import { useI18n } from '@/i18n';
import { isValidRelayWebSocketUrl, probeRelayWebSocket } from '@/net/relayProbe';
import { useAppStore } from '@/store';
import { SegmentedControl, TacticalButton } from '@/ui/common';

export interface NetworkConfigDrawerProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Advanced network & relay configuration drawer.
 * Technical STUN/TURN/Coturn and MQTT/Nostr relay controls live here rather than
 * cluttering the primary player-facing multiplayer lobby.
 */
export function NetworkConfigDrawer({ open, onClose }: NetworkConfigDrawerProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const relays = useAppStore((s) => s.relays);
  const turnConfig = useAppStore((s) => s.turnConfig);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const updateRelayProbe = useAppStore((s) => s.updateRelayProbe);
  const patchTurnConfig = useAppStore((s) => s.patchTurnConfig);

  const [newRelayKind, setNewRelayKind] = useState<'mqtt' | 'nostr'>('nostr');
  const [newRelayUrl, setNewRelayUrl] = useState('');

  if (!open) return null;

  const handleProbeRelay = async (id: string, url: string) => {
    updateRelayProbe(id, 'checking', null);
    const res = commands.probeRelay
      ? await commands.probeRelay(id, url)
      : await probeRelayWebSocket(url);
    updateRelayProbe(id, res.ok ? 'online' : 'offline', res.latencyMs);
  };

  const handleProbeAllRelays = async () => {
    await Promise.all(relays.map((r) => handleProbeRelay(r.id, r.url)));
  };

  const handleAddRelay = () => {
    const trimmed = newRelayUrl.trim();
    if (!isValidRelayWebSocketUrl(trimmed)) {
      pushToast(
        'warning',
        isEn
          ? 'Relay URL must start with wss:// or ws://'
          : '中继地址必须以 wss:// 或 ws:// 开头',
      );
      return;
    }
    const added = addRelay(newRelayKind, trimmed);
    setNewRelayUrl('');
    void handleProbeRelay(added.id, added.url);
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-[#050912]/72 backdrop-blur-sm">
      <div className="w-full max-w-md h-full bg-[#0D1524] border-l border-[#334964] shadow-2xl flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#24354B]">
          <div className="flex items-center gap-2 text-sm font-bold text-[#F0F4F8]">
            <Radio className="w-4 h-4 text-[#00B4D8]" />
            <span>{isEn ? 'Network & Relays' : '中继与网络'}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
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

          {/* STUN / TURN / Coturn Configuration */}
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
                <label className="text-[11px] text-[#9BB0C9]">
                  {t('web.lobby.turnCfEndpoint')}
                </label>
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
                  <label className="text-[11px] text-[#9BB0C9]">
                    {t('web.lobby.turnSharedSecret')}
                  </label>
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
                    onChange={(e) =>
                      patchTurnConfig({ ttlSeconds: Number(e.target.value) || 3600 })
                    }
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
}

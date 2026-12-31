import React, { useState } from 'react';
import { Radio, RotateCcw, Save, Trash2 } from 'lucide-react';
import { DEFAULT_RELAY_ENDPOINTS } from '@/contracts';
import { useI18n } from '@/i18n';
import { isValidRelayWebSocketUrl } from '@/net/RelayPool';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  SM_THEME,
  TacticalActionBtn,
} from '@/ui/arena/arenaTheme';
import { EngineNetworkPanel } from './EngineNetworkPanel';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

export function SystemNetworkAndToolsTab() {
  const { t } = useI18n();

  const relays = useAppStore((s) => s.relays);
  const pushToast = useAppStore((s) => s.pushToast);
  const setRelays = useAppStore((s) => s.setRelays);
  const addRelay = useAppStore((s) => s.addRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const [newRelayUrl, setNewRelayUrl] = useState('');

  const handleAddRelay = () => {
    const trimmed = newRelayUrl.trim();
    if (!isValidRelayWebSocketUrl(trimmed)) {
      pushToast('warning', t('web.network.invalidUrlToast'));
      return;
    }
    const added = addRelay('mqtt', trimmed);
    setNewRelayUrl('');
    pushToast('success', t('web.network.addedToast', added.url));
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

  return (
    <div
      className="flex-1 min-h-0 grid grid-cols-1 grid-rows-[minmax(220px,40%)_auto] lg:grid-rows-1 lg:grid-cols-[1.15fr_0.85fr] gap-5 overflow-y-auto lg:overflow-hidden sm-scroll"
      data-system-tab-panel="network"
    >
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
              <span className="font-mono text-[10.5px] text-[#7D95B2]">MQTT</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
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

          {/* Add New Signaling Server Row */}
          <div className="shrink-0 flex flex-wrap sm:flex-nowrap items-center gap-2 pt-1">
            <input
              type="text"
              aria-label={t('web.network.signalingTitle')}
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

          <div className="flex-1 min-h-0 overflow-y-auto sm-scroll pr-0.5 space-y-1.5">
            {relays.map((relay) => (
              <div
                key={relay.id}
                data-relay-row={relay.id}
                className="px-2.5 py-2 rounded-[3px] bg-[#070C15]/85 border border-[#243850] flex items-center justify-between gap-2"
              >
                <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={relay.enabled}
                    onChange={() => toggleRelay(relay.id)}
                    className="accent-[#00B4D8] cursor-pointer"
                    aria-label={t('web.network.enableAria', relay.url)}
                  />
                  <span className="text-[11px] font-mono text-[#B4C6DA] truncate" title={relay.url}>
                    {relay.url}
                  </span>
                </label>
                <div className="flex items-center gap-1 shrink-0">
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
        </ArenaChamferFrame>
      </div>

      <div className="min-w-0 min-h-0 lg:overflow-y-auto sm-scroll pr-1 space-y-4 [scrollbar-gutter:stable]">
        <EngineNetworkPanel />
      </div>
    </div>
  );
}

import { useState } from 'react';
import { Activity, Loader2, Radio, RotateCcw, Save, Trash2 } from 'lucide-react';
import { DEFAULT_RELAY_ENDPOINTS, type RelayEndpointConfig } from '@/contracts';
import { useI18n } from '@/i18n';
import { isValidRelayWebSocketUrl } from '@/net/RelayPool';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { StunServers } from './StunServers';
import { useRelayProbes, type RelayReading } from './useRelayProbes';

const statusLabels = {
  idle: 'web.network.untested',
  testing: 'web.network.testing',
  unreachable: 'web.network.unreachable',
  timeout: 'web.network.timedOut',
  mqtt: 'web.network.mqttRejected',
  subscription: 'web.network.subscriptionRejected',
};

function RelayStatus({ reading }: { reading?: RelayReading }) {
  const { t } = useI18n();
  const status = reading?.status ?? 'idle';
  const latency = reading?.status === 'reachable' ? reading.latencyMs : undefined;
  const color = status === 'reachable' ? 'text-[#36D97C]'
    : status === 'testing' ? 'text-[#7CE6FC]'
    : status === 'idle' ? 'text-[#8298B0]' : 'text-[#FF947B]';
  return (
    <span
      role="status"
      data-relay-test-status={status}
      data-relay-latency-ms={latency}
      className={`inline-flex items-center gap-1.5 text-[11px] tabular-nums whitespace-nowrap ${color}`}
    >
      {status === 'testing'
        ? <Loader2 aria-hidden className="size-3 animate-spin" />
        : <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {status === 'reachable' ? t('web.network.reachable', latency) : t(statusLabels[status])}
    </span>
  );
}

function RelayRow({ relay, reading, test }: {
  relay: RelayEndpointConfig;
  reading?: RelayReading;
  test: (url: string) => void;
}) {
  const { t } = useI18n();
  const toggleRelay = useAppStore((s) => s.toggleRelay);
  const removeRelay = useAppStore((s) => s.removeRelay);
  return (
    <div
      data-relay-row={relay.id}
      className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto] px-2.5 py-2 rounded-[3px] bg-[#070C15]/85 border border-[#243850]"
    >
      <label className="flex items-center gap-2 min-w-0 cursor-pointer">
        <input
          type="checkbox"
          checked={relay.enabled}
          onChange={() => toggleRelay(relay.id)}
          className="accent-[#00B4D8] cursor-pointer"
          aria-label={t('web.network.enableAria', relay.url)}
        />
        <span className="text-[11.5px] font-mono text-[#B4C6DA] truncate" title={relay.url}>
          {relay.url}
        </span>
      </label>
      <div className="flex items-center justify-end gap-2.5">
        <RelayStatus reading={reading} />
        <TacticalActionBtn
          variant="ghost"
          className="py-1 px-2 text-[11px]"
          aria-label={t('web.network.testAria', relay.url)}
          disabled={reading?.status === 'testing'}
          onClick={() => test(relay.url)}
          data-test-relay-btn
        >
          {t('web.network.test')}
        </TacticalActionBtn>
        <button
          type="button"
          onClick={() => removeRelay(relay.id)}
          className="p-1.5 rounded hover:bg-[#E63946]/20 text-[#9BB0C9] hover:text-[#FF7883] cursor-pointer"
          title={t('web.network.deleteNodeTitle')}
          aria-label={t('web.network.deleteAria', relay.url)}
          data-remove-relay-btn
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

export function SystemNetworkAndToolsTab() {
  const { t } = useI18n();
  const relays = useAppStore((s) => s.relays);
  const pushToast = useAppStore((s) => s.pushToast);
  const setRelays = useAppStore((s) => s.setRelays);
  const addRelay = useAppStore((s) => s.addRelay);
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const { readings, test, testAll } = useRelayProbes(relays);
  const allTesting = relays.every(({ url }) => readings.get(url)?.status === 'testing');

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
    <div className="flex-1 min-h-0 overflow-y-auto sm-scroll" data-system-tab-panel="network">
      <ArenaChamferFrame
        cutSize={10}
        accentEdge="left"
        accentColor={SM_THEME.blue}
        surfaceColor="rgba(11, 18, 31, 0.86)"
        borderColor={SM_THEME.border}
        className="p-4 flex flex-col gap-3 mb-3"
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
          <div className="flex flex-wrap items-center justify-end gap-1.5 ml-auto">
            <TacticalActionBtn
              variant="secondary"
              className="py-1 px-2 text-[11px]"
              disabled={allTesting}
              onClick={testAll}
              data-test-all-relays-btn
            >
              <Activity className="w-3 h-3" />
              <span>{t('web.network.testAll')}</span>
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

        <form className="shrink-0 flex items-center gap-2 pt-1" onSubmit={(e) => {
          e.preventDefault();
          handleAddRelay();
        }}>
          <input
            type="text"
            aria-label={t('web.network.signalingTitle')}
            data-relay-url-input
            value={newRelayUrl}
            onChange={(e) => setNewRelayUrl(e.target.value)}
            placeholder="wss://broker.example.com:8084/mqtt"
            className="flex-1 min-w-0 h-[32px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
          />
          <TacticalActionBtn type="submit" variant="primary" className="py-1.5 px-3 text-[11.5px] shrink-0" data-add-relay-btn>
            {t('web.network.addBtn')}
          </TacticalActionBtn>
        </form>

        <div className="flex-1 min-h-0 overflow-y-auto sm-scroll pr-0.5 space-y-1.5">
          {relays.map(relay => (
            <RelayRow key={relay.id} relay={relay} reading={readings.get(relay.url)} test={test} />
          ))}
        </div>
      </ArenaChamferFrame>
      <StunServers />
    </div>
  );
}

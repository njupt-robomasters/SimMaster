import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, Globe, RotateCcw, Save, Trash2 } from 'lucide-react';
import { NAT_LABELS } from '@/i18n/networkLabels';
import { useI18n } from '@/i18n';
import { natDetector } from '@/net/NatTypeDetector';
import { DEFAULT_STUN_SERVERS, isStunUrl, probeStun, type ProbeResult } from '@/net/StunProbe';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';

function StunResult({ result }: { result?: ProbeResult | null }) {
  const { t } = useI18n();
  const ipv4 = result?.mappings.find(m => !m.address.includes(':'));
  const ipv6 = result?.mappings.find(m => m.address.includes(':'));
  if (result?.latencyMs === undefined) {
    const status = result === undefined ? 'untested' : result === null ? 'testing' : result.timedOut ? 'timedOut' : 'unreachable';
    return <span className="text-[11px] text-[#9BB0C9]" role="status">{t(`web.network.${status}`)}</span>;
  }
  return (
    <div role="status" className="min-w-0 break-all font-mono text-[11px] text-[#B4C6DA]">
      <div className="text-[#36D97C]">{t('web.network.reachable', result.latencyMs)}</div>
      <div>IPv4 {ipv4 ? `${ipv4.address}:${ipv4.port}` : '—'}</div>
      <div>IPv6 {ipv6 ? `[${ipv6.address}]:${ipv6.port}` : '—'}</div>
    </div>
  );
}

export function StunServers() {
  const { t } = useI18n();
  const toast = useAppStore(s => s.pushToast);
  const [servers, setServers] = useState(natDetector.configuration);
  const [input, setInput] = useState('');
  const [results, setResults] = useState<Record<string, ProbeResult | null>>({});
  const active = useRef<AbortController | null>(null);
  const nat = useSyncExternalStore(natDetector.subscribe, natDetector.snapshot, natDetector.snapshot);
  const enabled = servers.filter(s => s.enabled).map(s => s.url);
  const busy = nat.testing || Object.values(results).includes(null);
  useEffect(() => () => active.current?.abort(), []);

  function add() {
    const url = input.trim().toLowerCase();
    if (!isStunUrl(url) || servers.some(s => s.url === url)) return toast('warning', t('web.network.invalidStun'));
    setServers([...servers, { url, enabled: true }]);
    setInput('');
  }
  function save() {
    try {
      natDetector.save(servers);
      toast('success', t('web.network.stunSaved'));
    } catch { toast('error', t('web.network.stunError')); }
  }
  async function test(single?: string) {
    const controller = active.current = new AbortController();
    const urls = single ? [single] : enabled;
    setResults(old => ({ ...old, ...Object.fromEntries(urls.map(url => [url, null])) }));
    const report = (url: string, result: ProbeResult) => {
      if (!controller.signal.aborted) setResults(old => ({ ...old, [url]: result }));
    };
    if (single) report(single, await probeStun(urls, controller.signal));
    else await natDetector.measure(urls, report);
    if (!controller.signal.aborted) setResults(old => Object.fromEntries(Object.entries(old).filter(([, r]) => r !== null)));
  }

  return (
    <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue}
      surfaceColor="rgba(11, 18, 31, 0.86)" borderColor={SM_THEME.border}
      className="p-4 flex flex-col gap-3" data-system-stun-section>
      <div className="flex flex-wrap items-center gap-2">
        <Globe className="w-4 h-4 text-[#00B4D8]" />
        <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">{t('web.network.stunTitle')}</h2>
        <span className="text-[11px] text-[#9BB0C9]" data-stun-summary>
          {t(NAT_LABELS[nat.testing ? 'testing' : nat.natType])}
          {!nat.testing && nat.measured && ' · ' + t(nat.ipv6 ? 'web.network.hasIPv6' : 'web.network.noIPv6')}
        </span>
        <div className="flex flex-wrap gap-1.5 ml-auto">
          <TacticalActionBtn variant="secondary" className="py-1 px-2 text-[11px]" disabled={busy || !enabled.length}
            onClick={() => void test()} data-test-all-stun-btn><Activity size={12} />{t('web.network.testAll')}</TacticalActionBtn>
          <TacticalActionBtn variant="ghost" className="py-1 px-2 text-[11px]" disabled={busy}
            onClick={() => { setServers(DEFAULT_STUN_SERVERS); setResults({}); }} data-reset-stun-btn>
            <RotateCcw size={12} />{t('web.network.resetDefault')}
          </TacticalActionBtn>
          <TacticalActionBtn variant="primary" className="py-1 px-2 text-[11px]" disabled={busy} onClick={save} data-save-stun-btn>
            <Save size={12} />{t('web.network.saveConfig')}
          </TacticalActionBtn>
        </div>
      </div>
      <form className="flex items-center gap-2" onSubmit={e => { e.preventDefault(); add(); }}>
        <input data-stun-url-input aria-label={t('web.network.stunTitle')} placeholder="stun:example.com:3478"
          className="flex-1 min-w-0 h-[32px] px-2.5 bg-[#070C15] border border-[#2D425C] text-xs font-mono text-white focus:border-[#00B4D8]"
          value={input} onChange={e => setInput(e.target.value)} />
        <TacticalActionBtn type="submit" variant="primary" className="py-1.5 px-3 text-[11.5px]" disabled={busy} data-add-stun-btn>
          {t('web.network.addBtn')}
        </TacticalActionBtn>
      </form>
      <div className="space-y-1.5">
        {servers.map(({ url, enabled }) => (
          <div key={url} data-stun-row={url} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] px-2.5 py-2 rounded-[3px] bg-[#070C15]/85 border border-[#243850]">
            <label className="flex items-center gap-2 min-w-0 cursor-pointer">
              <input type="checkbox" checked={enabled} disabled={busy} className="accent-[#00B4D8]"
                aria-label={t('web.network.enableAria', url)} onChange={() => setServers(servers.map(s => s.url === url ? { url, enabled: !enabled } : s))} />
              <span className="text-[11.5px] font-mono text-[#B4C6DA] truncate" title={url}>{url}</span>
            </label>
            <StunResult result={results[url]} />
            <div className="flex items-center justify-end gap-2.5">
              <TacticalActionBtn variant="ghost" className="py-1 px-2 text-[11px]" disabled={busy}
                aria-label={t('web.network.testAria', url)} onClick={() => void test(url)} data-test-stun-btn>
                {t('web.network.test')}
              </TacticalActionBtn>
              <button className="p-1.5 text-[#9BB0C9] hover:text-[#FF7883]" type="button" disabled={busy} data-remove-stun-btn
                aria-label={t('web.network.deleteAria', url)} onClick={() => setServers(servers.filter(s => s.url !== url))}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </ArenaChamferFrame>
  );
}

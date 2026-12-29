import { useEffect, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useI18n } from '@/i18n';
import type { EngineLanStatus } from '@/net/EngineHttpClient';
import { useAppStore } from '@/store';

const field = 'min-w-0 bg-[#070C15] rounded-sm border border-[#2D425C] h-8 px-2 font-mono text-xs';
const action = 'px-3 py-1.5 text-[#67def7] bg-[#0d2d41] hover:bg-[#164868] disabled:opacity-50 rounded-sm';

export function EngineNetworkPanel() {
  const english = useI18n().language === 'en-US';
  const { localEngineConnected: connected, isElectronShell } = useAppStore(s => s.capabilities);
  const client = simMasterRuntime.localEngine;
  const [status, setStatus] = useState<EngineLanStatus>();
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const paired = connected && client.isPaired();
  const http = connected && !paired && !isElectronShell ? client.getHttpClient() : null;

  useEffect(() => {
    let mounted = true;
    setStatus(undefined);
    setError(false);
    if (http) void http.lan().then(s => { if (mounted) setStatus(s); })
      .catch(() => { if (mounted) setError(true); });
    return () => { mounted = false; };
  }, [http]);
  if (isElectronShell) return null;

  async function update() {
    setBusy(true);
    setError(false);
    try {
      if (paired) client.disconnect();
      else if (http) setStatus(await http.lan(!status?.enabled));
      else {
        await client.connectPaired(address, code);
        setCode('');
      }
    } catch { setError(true); }
    finally { setBusy(false); }
  }

  return (
    <section className="p-4 flex flex-col gap-2 border border-[#334964] bg-[#0b121f] text-xs text-[#F1F6FC]" data-engine-lan>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13.5px] font-bold">{english ? 'Engine · LAN debugging' : '引擎 · 局域网调试'}</h2>
        {connected && (
          <button className={action} disabled={busy || (!paired && !status)} onClick={() => void update()}>
            {paired ? (english ? 'Disconnect' : '断开') : status?.enabled
              ? (english ? 'Disable' : '关闭') : (english ? 'Enable' : '开启')}
          </button>
        )}
      </div>
      {!connected && (
        <form className="flex gap-2 flex-wrap" onSubmit={e => { e.preventDefault(); void update(); }}>
          <input className={field + ' flex-[2_1_132px]'} placeholder="IP:port" aria-label={english ? 'Engine address' : '引擎地址'}
            value={address} onChange={e => setAddress(e.target.value)} autoComplete="off" required />
          <input className={field + ' flex-[1_1_78px]'} type="password" autoComplete="off" required
            placeholder={english ? 'Pairing code' : '配对口令'} aria-label={english ? 'Pairing code' : '配对口令'}
            value={code} onChange={e => setCode(e.target.value)} />
          <button className={action} disabled={busy}>{english ? 'Connect' : '连接'}</button>
        </form>
      )}
      {status?.enabled && (
        <div className="text-[#BCD1E9] space-y-1">
          <p className="font-mono select-text break-words">{status.addresses.join(' · ')}</p>
          <label className="flex items-center gap-2">
            {english ? 'Pairing code' : '配对口令'}
            <input className={field + ' flex-1'} value={status.pairingCode ?? ''} readOnly onFocus={e => e.target.select()} />
          </label>
        </div>
      )}
      <p className="text-[11px] text-[#9BB0C9]">{english ? 'Use only on a trusted network.' : '仅在可信网络中使用。'}</p>
      {error && <p role="alert" className="text-[#ff947b]">{english ? 'Check the engine and pairing settings.' : '请检查引擎与配对设置。'}</p>}
    </section>
  );
}

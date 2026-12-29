import { useEffect, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { EngineLanStatus } from '@/net/EngineHttpClient';
import { useAppStore } from '@/store';

/** Bind LAN management to the current local controller, keeping emergency shutoff available. */
export function useEngineNetwork() {
  const { localEngineConnected: connected, isElectronShell } = useAppStore(s => s.capabilities);
  const controller = useAppStore(s => s.lease.isSelfActiveController);
  const lease = useAppStore(s => s.lease.leaseEpoch);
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
  }, [http, lease, controller]);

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

  return {
    connected, isElectronShell, paired, controller, status, busy, error,
    address, code, setAddress, setCode, update,
  };
}

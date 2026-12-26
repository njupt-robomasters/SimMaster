import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { natTypeDetector } from '@/net/NatTypeDetector';
import { resolveIceServers } from '@/net/TurnCredentialResolver';
import { useAppStore } from '@/store';

const subscribe = (update: () => void) => natTypeDetector.subscribe(update);
const readReport = () => natTypeDetector.getSnapshot();

export function useNatReport() {
  return useSyncExternalStore(subscribe, readReport, () => null);
}

export function useNatProbe(autoStart = false) {
  const config = useAppStore((s) => s.turnConfig);
  const report = useNatReport();
  const [testedConfig, setTestedConfig] = useState(config);
  const [status, setStatus] = useState<'idle' | 'testing' | 'failed'>('idle');
  const [turnError, setTurnError] = useState<string>();

  const run = useCallback(async (force = true) => {
    const { turnConfig, identity } = useAppStore.getState();
    setStatus('testing');
    setTurnError(undefined);
    try {
      const ice = await resolveIceServers(turnConfig, { peerId: identity?.publicPlayerId ?? 'lobby' });
      if (useAppStore.getState().turnConfig === turnConfig) {
        await natTypeDetector.detect(ice.iceServers, force);
        setTestedConfig(turnConfig);
        setTurnError(ice.error && ice.mode === 'host-local-secret' ? ice.mode : ice.error);
      }
      setStatus('idle');
    } catch {
      setStatus('failed');
    }
  }, []);

  useEffect(() => {
    if (autoStart) void run(false);
  }, [autoStart, run]);

  return { report: testedConfig === config ? report : null, status, run, turnError };
}

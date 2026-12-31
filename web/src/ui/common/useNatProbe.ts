import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { natTypeDetector } from '@/net/NatTypeDetector';
import { availableTurnMode, resolveCfTurnEndpointUrl, resolveIceServers } from '@/net/TurnCredentialResolver';
import { useAppStore } from '@/store';

const subscribe = (update: () => void) => natTypeDetector.subscribeLive(update);
const readReport = () => natTypeDetector.getSnapshot('live');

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
      const resolving = resolveIceServers(turnConfig, { peerId: identity?.publicPlayerId ?? 'lobby' });
      setTestedConfig(turnConfig);
      if (availableTurnMode(turnConfig.mode) === 'cf-functions') {
        // Credential HTTP and TURN allocation are independent from the STUN result.
        const stun = turnConfig.stunUrls.map(urls => ({ urls }));
        const servers = resolving.then(ice => {
          if (useAppStore.getState().turnConfig === turnConfig) setTurnError(ice.error);
          return ice.iceServers;
        });
        await natTypeDetector.detect(stun, force, { endpoint: resolveCfTurnEndpointUrl(turnConfig.cfEndpointUrl), servers });
      } else {
        const ice = await resolving;
        if (useAppStore.getState().turnConfig === turnConfig) {
          setTurnError(ice.error && ice.mode === 'host-local-secret' ? ice.mode : ice.error);
          await natTypeDetector.detect(ice.iceServers, force);
        }
      }
      setStatus('idle');
    } catch {
      setStatus('failed');
    }
  }, []);

  useEffect(() => {
    if (autoStart) void run(false);
  }, [autoStart, run]);

  const currentReport = testedConfig === config ? report : null;
  return { report: currentReport, status: currentReport?.probing ? 'testing' : status, run, turnError };
}

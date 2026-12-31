import { useCallback, useEffect, useRef, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { EngineLanStatus } from '@/net/EngineHttpClient';
import { useAppStore } from '@/store';

/** Credentials live only in the expanded manual connection form. */
export function useEnginePairing() {
  const client = simMasterRuntime.localEngine;
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'failed'>('idle');
  const pending = useRef(false);

  useEffect(() => () => {
    if (!pending.current) return;
    pending.current = false;
    if (client.isPaired() && !client.isConnected()) client.disconnect();
  }, [client]);

  async function connect() {
    if (pending.current || !address.trim() || !code.trim()) return;
    pending.current = true;
    setPhase('connecting');
    try {
      await client.connectPaired(address.trim(), code.trim());
      if (!pending.current) return;
      setCode('');
      setPhase('idle');
    } catch {
      if (pending.current) setPhase('failed');
    } finally {
      pending.current = false;
    }
  }

  function clear() {
    setAddress('');
    setCode('');
    setPhase('idle');
  }

  return { address, code, setAddress, setCode, phase, connect, clear };
}

type Operation = { type: 'loading' } | { type: 'toggle'; enabled: boolean } | { type: 'shutdown' };

/** Only a local standalone controller may expose a pairing code or shut down the engine. */
export function useEngineNetwork(open: boolean) {
  const { localEngineConnected, isElectronShell } = useAppStore(s => s.capabilities);
  const connected = open && localEngineConnected && !isElectronShell;
  const controller = useAppStore(s => s.lease.isSelfActiveController);
  const leaseEpoch = useAppStore(s => s.lease.leaseEpoch);
  const client = simMasterRuntime.localEngine;
  const paired = connected && client.isPaired();
  const local = connected && !paired && client.getSnapshot().hostMode === 'standalone';
  const http = local ? client.getHttpClient() : null;

  const [status, setStatus] = useState<EngineLanStatus>();
  const [action, setAction] = useState<Operation['type'] | null>(null);
  const [error, setError] = useState<'lan' | 'shutdown' | null>(null);
  const pending = useRef<AbortController | null>(null);

  const run = useCallback(async (operation: Operation) => {
    if (!http || pending.current) return;
    if (operation.type !== 'loading') {
      const lease = useAppStore.getState().lease;
      if (client.getHttpClient() !== http || client.isPaired() || lease.leaseEpoch !== leaseEpoch) return;
      // A local follower can close LAN access in an emergency, but cannot open it.
      const needsControl = operation.type === 'shutdown' || operation.enabled;
      if (needsControl && (!controller || !lease.isSelfActiveController)) return;
    }
    const request = new AbortController();
    pending.current = request;
    setAction(operation.type);
    setError(null);
    try {
      if (operation.type === 'shutdown') {
        await http.shutdown();
        if (client.getHttpClient() === http) client.disconnect();
      } else {
        const next = await http.lan(operation.type === 'toggle' ? operation.enabled : undefined, request.signal);
        if (!request.signal.aborted) setStatus(next);
      }
    } catch {
      if (!request.signal.aborted) setError(operation.type === 'shutdown' ? 'shutdown' : 'lan');
    } finally {
      if (!request.signal.aborted) {
        pending.current = null;
        setAction(null);
      }
    }
  }, [http, client, controller, leaseEpoch]);

  useEffect(() => {
    setStatus(undefined);
    setAction(null);
    setError(null);
    void run({ type: 'loading' });
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [run]);

  function disconnect() {
    if (connected) client.disconnect();
  }

  function toggleLan() {
    if (status) void run({ type: 'toggle', enabled: !status.enabled });
  }

  return {
    connected, paired, controller, leaseEpoch, status, action, error, disconnect, toggleLan,
    canShutdown: Boolean(http && controller),
    canManageLan: Boolean(http && (controller || status?.enabled)),
    retryLan: () => void run({ type: 'loading' }),
    shutdown: () => void run({ type: 'shutdown' }),
  };
}

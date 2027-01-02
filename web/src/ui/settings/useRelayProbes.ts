import { useEffect, useRef, useState } from 'react';
import type { RelayEndpointConfig } from '@/contracts';
import { probeMqttRelay, type MqttProbeResult } from '@/net/MqttProbe';

export type RelayReading = MqttProbeResult | { status: 'testing' };

/** Probes are scoped to this tab. Toggling a server does not change its test or its latency. */
export function useRelayProbes(relays: readonly RelayEndpointConfig[]) {
  const pending = useRef(new Map<string, AbortController>());
  const [readings, setReadings] = useState<ReadonlyMap<string, RelayReading>>(new Map());

  useEffect(() => {
    const running = pending.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
    };
  }, []);

  useEffect(() => {
    const retained = new Set(relays.map(relay => relay.url));
    for (const [url, controller] of pending.current) {
      if (retained.has(url)) continue;
      controller.abort();
      pending.current.delete(url);
    }
    setReadings(previous => {
      const next = new Map([...previous].filter(([url]) => retained.has(url)));
      return previous.size === next.size ? previous : next;
    });
  }, [relays]);

  function test(url: string) {
    if (pending.current.has(url)) return;
    const controller = new AbortController();
    pending.current.set(url, controller);
    setReadings(previous => new Map(previous).set(url, { status: 'testing' }));
    void probeMqttRelay(url, controller.signal)
      .catch((): MqttProbeResult => ({ status: 'unreachable' }))
      .then(result => {
        if (controller.signal.aborted) return;
        const next: MqttProbeResult = result ?? { status: 'unreachable' };
        setReadings(previous => new Map(previous).set(url, next));
      })
      .finally(() => {
        if (pending.current.get(url) === controller) {
          pending.current.delete(url);
        }
      });
  }

  // Explicit diagnostics include disabled servers without enabling them for game traffic.
  function testAll() {
    for (const { url } of relays) test(url);
  }

  return { readings, test, testAll };
}

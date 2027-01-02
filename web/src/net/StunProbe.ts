import type { NatType, StunServer } from '@/contracts/NatTypes';
import { SIGNAL_OFFLINE_MS } from './netConstants';

const domestic = ['stun:stun.miwifi.com:3478', 'stun:stun.hitv.com:3478', 'stun:stun.chat.bilibili.com:3478'];
export const DEFAULT_STUN_SERVERS: StunServer[] = [
  ...domestic, 'stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun.nextcloud.com:443',
].map(url => ({ url, enabled: true }));

export function isStunUrl(value: string): boolean {
  const match = /^stun:(\[[\da-f:]+\]|[\w.-]+)(?::(\d{1,5}))?$/i.exec(value);
  if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535))) return false;
  try { return !!new URL('https://' + match[1]).hostname; } catch { return false; }
}

interface Mapping { address: string; port: number; url?: string }
export interface ProbeResult {
  mappings: Mapping[];
  latencyMs?: number;
  timedOut: boolean;
}

/** Only server-reflexive addresses are relevant. Never log or persist the readings. */
export async function probeStun(urls: string[], signal: AbortSignal): Promise<ProbeResult> {
  const result: ProbeResult = { mappings: [], timedOut: false };
  if (!urls.length || signal.aborted || typeof RTCPeerConnection === 'undefined') return result;
  const start = performance.now();
  function record(address?: string | null, port?: number | null, url?: string) {
    if (!address || !port) return;
    result.latencyMs ??= Math.round(performance.now() - start);
    const prior = result.mappings.find(m => m.address === address && m.port === port && (!m.url || m.url === url));
    if (prior) prior.url ??= url;
    else result.mappings.push({ address, port, url });
  }
  let pc: RTCPeerConnection | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let finish!: () => void;
  const promise = new Promise<void>(resolve => { finish = resolve; });
  try {
    pc = new RTCPeerConnection({ iceServers: [{ urls }], iceTransportPolicy: 'all' });
    pc.createDataChannel('stun-probe');
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return finish();
      if (candidate.type === 'srflx') record(candidate.address, candidate.port);
    };
    // A first IPv4 mapping must not end the slower IPv6 gathering phase.
    signal.addEventListener('abort', finish);
    timeout = setTimeout(() => { result.timedOut = true; finish(); }, SIGNAL_OFFLINE_MS);
    void pc.setLocalDescription().catch(finish);
    await promise;
    if (!signal.aborted) {
      const reports = await pc.getStats();
      reports.forEach(report => {
        if (report.type === 'local-candidate' && report.candidateType === 'srflx') {
          record(report.address ?? report.ip, report.port, report.url);
        }
      });
    }
  } catch { /* intentionally ignored: the browser may disable WebRTC or omit getStats. Keep any ICE readings already received */ } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', finish);
    pc?.close();
  }
  return result;
}

/** Compare ports only on the same PC and public IPv4. Neither foundation nor redacted raddr identifies a socket. */
export function classifyNat(shared: Mapping[], singles: ReadonlyMap<string, ProbeResult>): NatType {
  const groups = new Map<string, { ports: Set<number>; servers: Set<string> }>();
  for (const { address, port, url } of shared) {
    if (address.includes(':')) continue;
    let group = groups.get(address);
    if (!group) groups.set(address, group = { ports: new Set(), servers: new Set() });
    group.ports.add(port);
    if (url) group.servers.add(url);
  }
  // Chromium may collapse identical srflx mappings. Individual checks establish reachability,
  // never compare their ports: each of those checks has its own local socket.
  for (const [server, result] of singles) {
    for (const mapping of result.mappings) groups.get(mapping.address)?.servers.add(server);
  }
  const usable = [...groups.values()].filter(g => g.servers.size > 1 || g.ports.size > 1);
  const preferred = usable.find(g => domestic.filter(url => g.servers.has(url)).length >= 2);
  const group = preferred ?? usable.sort((a, b) => b.servers.size - a.servers.size)[0];
  if (!group) return 'unknown';
  return group.ports.size > 1 ? 'symmetric' : 'cone';
}

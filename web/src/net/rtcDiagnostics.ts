import type { PeerLink } from './IRoomTransport';

export interface SampledLinkInfo {
  path: PeerLink['path'];
  rttMs: number;
  local: string;
  remote: string;
  localCandidateType: string;
  remoteCandidateType: string;
}

interface CandidateStats {
  candidateType?: string;
  protocol?: string;
  address?: string;
  ip?: string;
}

function ipFamily(addr?: string): 'v6' | 'v4' | '?' {
  if (!addr) return '?';
  if (addr.includes(':')) return 'v6';
  return /^\d+\.\d+\.\d+\.\d+$/.test(addr) ? 'v4' : '?';
}

export function describeCandidate(cand?: CandidateStats): string {
  if (!cand) return 'unknown';
  const type = candidateType(cand.candidateType);
  const proto = cand.protocol === 'udp' || cand.protocol === 'tcp' ? cand.protocol : '?';
  return `${type}/${proto}/${ipFamily(cand.address || cand.ip)}`;
}

function candidateType(value?: string): string {
  return value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay' ? value : 'unknown';
}

/** Privacy-safe summary of gathered or received ICE candidates (counts by type and IP family, no raw IPs). */
export function summarizeCandidates(cands: readonly RTCIceCandidateInit[]): string {
  if (!cands.length) return 'none';
  const types: Record<string, number> = {};
  let v4 = 0, v6 = 0, mdns = 0;
  for (const item of cands) {
    const line = item?.candidate;
    if (typeof line !== 'string' || !line) continue;
    const parts = line.trim().split(/\s+/);
    const addr = parts[4] ?? '';
    const tIdx = parts.indexOf('typ');
    const typ = candidateType(tIdx >= 0 ? parts[tIdx + 1] : undefined);
    types[typ] = (types[typ] ?? 0) + 1;
    if (addr.endsWith('.local')) mdns++;
    else if (addr.includes(':')) v6++;
    else if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) v4++;
  }
  const summary = Object.entries(types).map(([k, v]) => `${k}:${v}`).join(',');
  return summary ? `${summary}(v4:${v4},v6:${v6}${mdns ? `,mdns:${mdns}` : ''})` : 'none';
}

export function connectionSummary(peer: {
  epoch: number; startedAt: number;
  gathered: readonly RTCIceCandidateInit[]; remoteCands: readonly RTCIceCandidateInit[];
}) {
  return {
    epoch: peer.epoch, ms: Math.round(performance.now() - peer.startedAt),
    localCands: summarizeCandidates(peer.gathered), remoteCands: summarizeCandidates(peer.remoteCands),
  };
}

function isLanAddress(address: string): boolean {
  return /^(?:127\.|::1$|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|fe[89ab][\da-f]:|f[cd][\da-f]{2}:)|\.local\.?$/i.test(address);
}

export function candidatePath(local?: CandidateStats, remote?: CandidateStats): PeerLink['path'] {
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay';
  const addresses = [local?.address || local?.ip || '', remote?.address || remote?.ip || ''];
  if (local?.candidateType === 'host' && remote?.candidateType === 'host' && addresses.every(isLanAddress)) return 'lan';
  const families = addresses.map(ipFamily);
  if (families.includes('v6')) return 'ipv6';
  return families.includes('v4') ? 'ipv4' : 'connecting';
}

export async function samplePeerLink(pc: RTCPeerConnection): Promise<SampledLinkInfo | null> {
  const stats = await pc.getStats().catch(() => null);
  let info: SampledLinkInfo | null = null;
  stats?.forEach(report => {
    if (report.type !== 'transport' || !report.selectedCandidatePairId) return;
    const pair = stats.get(report.selectedCandidatePairId);
    if (!pair) return;
    const localCand = stats.get(pair.localCandidateId) as CandidateStats | undefined;
    const remoteCand = stats.get(pair.remoteCandidateId) as CandidateStats | undefined;
    const localType = candidateType(localCand?.candidateType);
    const remoteType = candidateType(remoteCand?.candidateType);
    const path = candidatePath(localCand, remoteCand);
    const rttMs = typeof pair.currentRoundTripTime === 'number' ? pair.currentRoundTripTime * 1000 : -1;
    info = { path, rttMs, local: describeCandidate(localCand), remote: describeCandidate(remoteCand),
      localCandidateType: localType, remoteCandidateType: remoteType };
  });
  return info;
}

import type { PeerConnectionPath } from '@/contracts';
import type { NatType } from '@/contracts/NatTypes';

export const NAT_LABELS: Record<NatType | 'testing', string> = {
  cone: 'web.network.nat.cone',
  symmetric: 'web.network.nat.symmetric',
  unknown: 'web.network.nat.unknown',
  testing: 'web.network.nat.testing',
};

export const PATH_LABELS: Record<PeerConnectionPath | 'offline', string> = {
  'local-host': 'web.network.path.local-host',
  lan: 'web.network.path.lan',
  ipv4: 'web.network.path.ipv4',
  ipv6: 'web.network.path.ipv6',
  relay: 'web.network.path.relay',
  'steam-sdr': 'web.network.path.steam-sdr',
  connecting: 'web.network.path.connecting',
  offline: 'web.network.path.offline',
};

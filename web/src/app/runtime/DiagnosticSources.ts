import type { AssetManager } from '@/assets';
import { offlineLogger } from '@/logging';
import type { UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';

export function bindDiagnosticSources(
  assets: AssetManager,
  multiplayer: UnifiedMultiplayerManager,
  lifetime: AbortSignal,
): void {
  offlineLogger.setAssetCacheSummaryProvider(() => assets.getCacheSummary());
  offlineLogger.getPrivateLabels = () => {
    const { identity, roomMembers } = useAppStore.getState();
    return [
      ...(identity ? [{ displayName: identity.displayName }] : []),
      ...roomMembers.map(({ displayName, peerId }) => ({ displayName, peerId })),
    ];
  };
  offlineLogger.samples.getLinkSample = () => {
    const { currentRoom, roomMembers } = useAppStore.getState();
    if (!currentRoom) return null;
    const diag = multiplayer.getSignalingDiagnostics();
    const stats = multiplayer.getOverlayForwardStats();
    return {
      transport: currentRoom.source,
      signaling: (diag?.readyBrokers ?? 0) + (diag?.connectedNostrRelays ?? 0),
      peers: (diag?.peers ?? []).map(peer => {
        const member = roomMembers.find(m => m.peerId === peer.peerId);
        return {
          localCandidates: peer.localCandidates,
          remoteCandidates: peer.remoteCandidates,
          channelsOpen: peer.channels.filter(channel => channel === 'open').length,
          route: member?.connectionPath ?? 'connecting',
          rttMs: member?.rttMs ?? -1,
          relayOnly: peer.relayOnly,
        };
      }),
      forwarded: stats?.forwarded ?? 0,
      droppedNoRoute: stats?.droppedNoRoute ?? 0,
    };
  };
  lifetime.addEventListener('abort', () => {
    offlineLogger.getPrivateLabels = undefined;
    offlineLogger.samples.getLinkSample = undefined;
    offlineLogger.setAssetCacheSummaryProvider();
    offlineLogger.setRuntimeStateProvider();
  }, { once: true });
}

import type { AssetManager } from '@/assets';
import { offlineLogger } from '@/logging';
import type { UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';

export function bindDiagnosticSources(
  assets: AssetManager,
  multiplayer: UnifiedMultiplayerManager,
  lifetime: AbortSignal,
): void {
  offlineLogger.setAssetCacheSummaryProvider(() => assets.getCacheSummary({ snapshot: true }));
  offlineLogger.getPrivateLabels = () => {
    const { identity, roomMembers } = useAppStore.getState();
    return [
      ...(identity ? [{ displayName: identity.displayName }] : []),
      ...roomMembers.map(({ displayName, uid }) => ({ displayName, uid })),
    ];
  };
  offlineLogger.samples.getLinkSample = () => {
    const { currentRoom, roomMembers, hostUid, roomConnectionNotice } = useAppStore.getState();
    if (!currentRoom) return null;
    const self = multiplayer.getSelfPeerId();
    return {
      connection: roomConnectionNotice?.reason ?? 'online',
      peers: roomMembers
        .filter(m => m.uid !== self && (hostUid === self || m.uid === hostUid))
        .map(m => ({ online: m.isOnline, path: m.connectionPath, rttMs: m.rttMs })),
    };
  };
  lifetime.addEventListener('abort', () => {
    offlineLogger.getPrivateLabels = undefined;
    offlineLogger.samples.getLinkSample = undefined;
    offlineLogger.setAssetCacheSummaryProvider();
    offlineLogger.setRuntimeStateProvider();
  }, { once: true });
}

import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import type { PlayerIdentityRecord } from '@/contracts';
import { identityService, parseIdentityBackup } from '@/identity';
import { useAppStore, type AppCommandBus, type AppStoreState } from '@/store';
import { downloadPemBackup } from './IdentityBackup';

export function useIdentityPlatformUsername() {
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  return getPlatformSystemUsername(localEngineConnected ? desktopSystemUsername : null);
}

export function createIdentityFromName(commands: AppCommandBus, displayName: string) {
  const cleanName = displayName.trim() || `Pilot-${Math.floor(1000 + Math.random() * 9000)}`;
  return commands.createIdentity
    ? commands.createIdentity(cleanName)
    : identityService.createIdentity(cleanName);
}

export function restoreIdentityFromBackup(commands: AppCommandBus, text: string, name: string) {
  parseIdentityBackup(text);
  const overrideName = name.trim() || undefined;
  return commands.importIdentity
    ? commands.importIdentity(text, overrideName)
    : identityService.importIdentityPem(text, overrideName);
}

export function downloadIdentityBackup(
  identity: PlayerIdentityRecord | null,
  pushToast: AppStoreState['pushToast'],
) {
  if (!identity?.identityCode) return;
  downloadPemBackup(identity.identityCode, identity.publicPlayerId);
  pushToast('success', `已下载私钥备份：simmaster-identity-${identity.publicPlayerId}.pem`);
}

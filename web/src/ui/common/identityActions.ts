import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import type { PlayerIdentityRecord } from '@/contracts';
import { identityService, parseIdentityBackup } from '@/identity';
import { createLanguageTranslator, resolveLanguagePreference } from '@/i18n';
import { useAppStore, type AppCommandBus, type AppStoreState } from '@/store';
import { downloadPemBackup } from './IdentityBackup';

export function useIdentityPlatformUsername() {
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  return getPlatformSystemUsername(localEngineConnected ? desktopSystemUsername : null);
}

// Keep the same suggestion across the room form and the subsequent identity prompt.
const suggestedNumber = Math.floor(1000 + Math.random() * 9000);

function suggestedNickname(language: AppStoreState['language']) {
  return (resolveLanguagePreference(language) === 'en-US' ? 'Pilot-' : '操作手-') + suggestedNumber;
}

export function useDefaultNickname() {
  const language = useAppStore((s) => s.language);
  return useIdentityPlatformUsername() ?? suggestedNickname(language);
}

export function createIdentityFromName(commands: AppCommandBus, displayName: string) {
  const cleanName = displayName.trim() || getPlatformSystemUsername() || suggestedNickname(useAppStore.getState().language);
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
  const t = createLanguageTranslator(useAppStore.getState().language);
  pushToast('success', t('web.identity.keyDownloaded'));
}

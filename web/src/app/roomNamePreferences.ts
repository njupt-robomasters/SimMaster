import { normalizeRoomName, resolveRoomName } from '@/contracts';
import { patchUserPreferences, readUserPreferences, type StorageLike } from './UserPreferencesStore';

/** Only a hand-entered name is a preference. The default always follows the current nickname. */
export function savedRoomName(storage?: StorageLike | null): string {
  return readUserPreferences(storage).roomName ?? '';
}

export function preferredRoomName(displayName: string, draft = savedRoomName()): string {
  return resolveRoomName(draft, displayName);
}

export function rememberRoomName(draft: string, storage?: StorageLike | null): string {
  const roomName = normalizeRoomName(draft);
  if (savedRoomName(storage) !== roomName) patchUserPreferences({ roomName }, storage);
  return roomName;
}

import type { RoomDirectoryEntry } from '@/contracts';

export interface ILobbyDirectory {
  startDiscovery(onRooms: (rooms: RoomDirectoryEntry[]) => void): void;
  refreshNow(): void;
  publishRoom(entry: RoomDirectoryEntry | null): void;
  stop(): void;
}

import type { RoomDirectoryEntry } from '@/contracts';

export interface ILobbyDirectory {
  startDiscovery(onRooms: (rooms: RoomDirectoryEntry[]) => void): void;
  refreshNow(): void;
  publishRoom(entry: RoomDirectoryEntry | null, announceClear?: boolean): void;
  stop(): void;
}

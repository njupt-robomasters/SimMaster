import { normalizeRoomName, type RoomDirectoryEntry } from '@/contracts';
import { DumbMqttBus, messageId, readUnique } from './DumbMqttBus';
import type { ILobbyDirectory } from './ILobbyDirectory';
import { APP_VERSION, VERSION_TOPIC } from './ProtoCodec';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS } from './netConstants';

const lobby = 'simmaster/v1/lobby';
const query = lobby + '/query';
const topic = (roomCode: string) => `${lobby}/${VERSION_TOPIC}/${roomCode}`;

function entryFor(path: RegExpMatchArray, bytes: Uint8Array): RoomDirectoryEntry | null {
  const [, protocolVersion, roomCode] = path;
  if (protocolVersion !== APP_VERSION) {
    return { protocolVersion, roomCode, roomName: '', format: '', memberCount: 0, hasPassword: false };
  }
  try {
    const { roomName, format, hasPassword, memberCount } = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof roomName !== 'string' || !roomName || roomName !== normalizeRoomName(roomName) ||
      !['7V7', '3V3', '1V1', 'LAB'].includes(format) ||
      typeof hasPassword !== 'boolean' || !Number.isSafeInteger(memberCount) || memberCount < 0) return null;
    return { protocolVersion, roomCode, roomName, format, hasPassword, memberCount };
  } catch { return null; }
}

export class MqttLobbyDirectory implements ILobbyDirectory {
  private readonly bus: DumbMqttBus;
  private readonly queries = new Set<string>();
  private readonly rooms = new Map<string, { entry: RoomDirectoryEntry; seen: number }>();
  private readonly pulse: ReturnType<typeof setInterval>;
  private onRooms?: (rooms: RoomDirectoryEntry[]) => void;
  private hosting: RoomDirectoryEntry | null = null;

  constructor(urls: readonly string[]) {
    this.bus = new DumbMqttBus(urls, [query, lobby + '/+/+'], this.receive, ready => {
      if (!ready) return;
      if (this.onRooms) this.refreshNow();
      this.publishRoom();
    });
    this.pulse = setInterval(() => {
      this.publishRoom();
      const count = this.rooms.size;
      for (const [path, room] of this.rooms) {
        if (performance.now() - room.seen >= CONNECT_TIMEOUT_MS) this.rooms.delete(path);
      }
      if (count !== this.rooms.size) this.notify();
    }, HOST_LOST_MS);
  }

  startDiscovery(onRooms: (rooms: RoomDirectoryEntry[]) => void): void {
    this.onRooms = onRooms;
    this.notify();
    this.refreshNow();
  }

  refreshNow(): void { this.bus.publish(query, JSON.stringify({ id: messageId() })); }

  publishRoom(entry = this.hosting, announceClear = true): void {
    if (announceClear && this.hosting && entry?.roomCode !== this.hosting.roomCode) {
      this.bus.publish(topic(this.hosting.roomCode), '');
    }
    this.hosting = entry;
    if (!entry) return;
    const { roomCode, roomName, format, hasPassword, memberCount } = entry;
    this.bus.publish(topic(roomCode), JSON.stringify({ roomName, format, hasPassword, memberCount }));
  }

  stop(): void {
    clearInterval(this.pulse);
    this.onRooms = undefined;
    this.publishRoom(null);
    this.bus.close();
    this.rooms.clear();
  }

  private readonly receive = (name: string, bytes: Uint8Array) => {
    if (name === query) {
      if (this.hosting && readUnique(bytes, this.queries)) this.publishRoom();
      return;
    }
    if (!this.onRooms) return;
    const path = name.match(/^simmaster\/v1\/lobby\/((?:[\w.+-]|%2[Bb])+)\/(\d{6})$/);
    if (!path) return;
    path[1] = decodeURIComponent(path[1]);
    const key = `${path[1]}/${path[2]}`;
    if (!bytes.length) {
      if (this.rooms.delete(key)) this.notify();
      return;
    }
    const entry = entryFor(path, bytes);
    if (!entry) return;
    const previous = this.rooms.get(key)?.entry;
    this.rooms.set(key, { entry, seen: performance.now() });
    if (!previous || previous.roomName !== entry.roomName || previous.memberCount !== entry.memberCount ||
      previous.format !== entry.format || previous.hasPassword !== entry.hasPassword) this.notify();
  };

  private notify(): void {
    this.onRooms?.(Array.from(this.rooms.values(), room => room.entry));
  }
}

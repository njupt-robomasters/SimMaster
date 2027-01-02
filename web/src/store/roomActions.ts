import type {
  LobbyRules,
  PlayerIdentityRecord,
  RelayEndpointConfig,
  RoomDirectoryEntry,
  RoomMemberView,
} from '@/contracts';
import type { CreateActions } from './appState';

function normalizeRelayWebSocketUrl(input: string): string {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (!trimmed) {
    throw new Error('Invalid relay URL: empty URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid relay URL: ${trimmed}`);
  }
  if ((parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || !parsed.hostname) {
    throw new Error(`Invalid relay WebSocket protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

export interface RoomActions {
  setIdentity: (identity: PlayerIdentityRecord | null) => void;
  setRooms: (rooms: RoomDirectoryEntry[]) => void;
  setCurrentRoom: (room: RoomDirectoryEntry | null) => void;
  setRoomMembers: (members: RoomMemberView[]) => void;
  setLobbyRules: (rules: LobbyRules) => void;
  patchLobbyRules: (patch: Partial<LobbyRules>) => void;
  setRelays: (relays: RelayEndpointConfig[]) => void;
  addRelay: (kind: 'mqtt', url: string) => RelayEndpointConfig;
  removeRelay: (id: string) => void;
  toggleRelay: (id: string) => void;
}

export const createRoomActions: CreateActions<RoomActions> = (set, get) => ({
  setIdentity: (identity) => set({ identity }),

  setRooms: (rooms) => set({
    rooms: [...rooms].sort((a, b) => b.memberCount - a.memberCount || a.roomCode.localeCompare(b.roomCode)),
  }),
  setCurrentRoom: (currentRoom) => set(currentRoom
    ? { currentRoom }
    : { currentRoom: null, hostUid: null, ownerUid: null, roomMembers: [] }),
  setRoomMembers: (roomMembers) => set({ roomMembers }),
  setLobbyRules: (lobbyRules) => set({ lobbyRules }),
  patchLobbyRules: (patch) => set((s) => ({ lobbyRules: { ...s.lobbyRules, ...patch } })),

  setRelays: (relays) => {
    set({ relays });
    get().commands.saveRelays?.(relays);
  },

  addRelay: (kind, input) => {
    const url = normalizeRelayWebSocketUrl(input);
    const existing = get().relays.find((r) => {
      try {
        return new URL(r.url).href === url;
      } catch {
        return r.url === url;
      }
    });
    if (existing) return existing;
    const entry: RelayEndpointConfig = {
      id: `${kind}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      kind,
      url,
      enabled: true,
    };
    get().setRelays([...get().relays, entry]);
    return entry;
  },
  removeRelay: (id) => get().setRelays(get().relays.filter(r => r.id !== id)),
  toggleRelay: (id) => get().setRelays(get().relays.map(r => r.id === id ? { ...r, enabled: !r.enabled } : r)),
});

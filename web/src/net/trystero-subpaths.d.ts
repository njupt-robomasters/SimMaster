declare module 'trystero/mqtt' {
  import type { BaseRoomConfig, RelayConfig, Room, TurnConfig } from 'trystero';
  export function joinRoom(
    config: BaseRoomConfig & RelayConfig & TurnConfig,
    roomId: string,
    onJoinError?: (details: {
      error: string;
      appId: string;
      roomId: string;
      peerId: string;
    }) => void
  ): Room;
  export function getRelaySockets(): Record<string, WebSocket>;
  export const selfId: string;
  export const defaultRelayUrls: string[];
}

declare module 'trystero/nostr' {
  import type { BaseRoomConfig, RelayConfig, Room, TurnConfig } from 'trystero';
  export function createEvent(topic: string, content: string): Promise<string>;
  export function joinRoom(
    config: BaseRoomConfig & RelayConfig & TurnConfig,
    roomId: string,
    onJoinError?: (details: {
      error: string;
      appId: string;
      roomId: string;
      peerId: string;
    }) => void
  ): Room;
  export function getRelaySockets(): Record<string, WebSocket>;
  export const selfId: string;
  export const defaultRelayUrls: string[];
}

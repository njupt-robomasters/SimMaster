import { MqttLobbyDirectory } from './MqttLobbyDirectory';
import { WebRtcMqttTransport } from './StarRtcTransport';
import { turnCredentialResolver } from './TurnCredentialResolver';
import type { NetworkProvider } from './multiplayer/roomShareAndDirectory';

export const webNetwork: NetworkProvider = {
  directory: urls => new MqttLobbyDirectory(urls),
  room: options => new WebRtcMqttTransport(options),
  prefetch: () => { void turnCredentialResolver.prefetch(); },
};

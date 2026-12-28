import { mqttSignalTopic } from '../../transport/MqttSignalingAdapter';
import { SignalingEnvelope, deriveDirectMqttRoomHash } from '../../transport/SignalingEnvelope';
import type { SignalingTopic } from '../../transport/SignalingTransportAdapter';
import type { RoomSignal } from '../../transport/RoomSignaling';

/** Application-side fixture for selectively losing, delaying or replaying encrypted packets in tests. */
export function encryptedSignals(roomCode: string, password = '', now = Date.now) {
  const codec = new SignalingEnvelope(roomCode, password, now);
  const roomHash = deriveDirectMqttRoomHash(roomCode, password);

  function logicalTopic(route: string): SignalingTopic {
    const topic = route.split('/').slice(4).join('/') as SignalingTopic;
    if (mqttSignalTopic(roomHash, topic) !== route) throw new Error('Unexpected room route');
    return topic;
  }

  return {
    route: (topic: SignalingTopic) => mqttSignalTopic(roomHash, topic),
    seal: (topic: SignalingTopic, message: RoomSignal) => codec.seal(topic, JSON.stringify(message)),
    read(route: string, payload: string): RoomSignal {
      const json = codec.open(logicalTopic(route), payload);
      if (!json) throw new Error('Invalid encrypted signaling payload');
      return JSON.parse(json);
    },
  };
}

import type {
  RelayEndpointConfig,
  SensorsBridgeStatus,
} from '@/contracts';
import { getRosterForArena } from '@/sim/referee/RuleSet2027';
import type {
  ArenaCatalogEntry,
  AudioConfig,
  RobotCatalogEntry,
  VenueCatalogEntry,
  Vt13ControlState,
} from './types';

function arenaEntry(arena: Omit<ArenaCatalogEntry, 'redSeatIds' | 'blueSeatIds'>): ArenaCatalogEntry {
  const roster = getRosterForArena(arena.id);
  return {
    ...arena,
    redSeatIds: roster.filter((seat) => seat.team === 'red').map((seat) => seat.robotId),
    blueSeatIds: roster.filter((seat) => seat.team === 'blue').map((seat) => seat.robotId),
  };
}

export const DEFAULT_ARENAS: ArenaCatalogEntry[] = [
  arenaEntry({
    id: 'rmuc2027_7v7',
    labelKey: 'arena.rmuc2027_7v7.label',
    format: '7V7',
    minimapPath: './assets/arenas/rmuc2027_7v7/minimap.png',
    maxMembers: 14,
  }),
  arenaEntry({
    id: 'rmul2027_3v3',
    labelKey: 'arena.rmul2027_3v3.label',
    format: '3V3',
    minimapPath: './assets/arenas/rmul2027_3v3/minimap.png',
    maxMembers: 8,
  }),
  arenaEntry({
    id: 'rmul2027_1v1',
    labelKey: 'arena.rmul2027_1v1.label',
    format: '1V1',
    minimapPath: './assets/arenas/rmul2027_1v1/minimap.png',
    maxMembers: 4,
  }),
  arenaEntry({
    id: 'lab_flat',
    labelKey: 'arena.lab_flat.label',
    format: 'LAB',
    minimapPath: './assets/arenas/lab_flat/minimap.png',
    maxMembers: 8,
  }),
];

export const DEFAULT_VENUES: VenueCatalogEntry[] = [
  { id: 'default_studio', labelKey: 'venue.default_studio.label' },
  { id: 'none', labelKey: 'venue.none.label' },
];

export const DEFAULT_ROBOTS: RobotCatalogEntry[] = [
  {
    profileId: 'wheel_leg',
    displayNameKey: 'robotPackage.WheelLeggedInfantry',
    chassisSummaryKey: 'roomModels.WheelLeggedDualTypeC',
    roles: ['Infantry', 'Sentry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    canStrafe: false,
    canJump: true,
    hasFold: false,
    hasLegs: true,
    boardCount: 2,
  },
  {
    profileId: 'tunnel_sentry',
    displayNameKey: 'robotPackage.TunnelSentry',
    chassisSummaryKey: 'roomModels.TunnelMc02',
    roles: ['Sentry', 'Infantry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    canStrafe: true,
    canJump: false,
    hasFold: true,
    hasLegs: false,
    boardCount: 1,
  },
];

export const DEFAULT_RELAYS: RelayEndpointConfig[] = [
  {
    id: 'mqtt-emqx',
    kind: 'mqtt',
    url: 'wss://broker.emqx.io:8084/mqtt',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-damus',
    kind: 'nostr',
    url: 'wss://relay.damus.io',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-primal',
    kind: 'nostr',
    url: 'wss://relay.primal.net',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
];

export { DEFAULT_TURN_CONFIG } from '@/net/TurnCredentialResolver';

export const DEFAULT_SENSORS_STATUS: SensorsBridgeStatus = {
  enabled: false,
  usbipPort: 3240,
  usbipListening: false,
  cameraMode: 'hikvision-u3v',
  cameraWidth: 1280,
  cameraHeight: 1024,
  cameraFps: 60,
  cameraMeasuredFps: 0,
  cameraSource: 'threejs-stream',
  cameraBandwidthMbps: 0,
  cdcSerialEnabled: false,
  cdcSerialAttached: false,
  mid360UdpEnabled: false,
  mid360TargetHost: '127.0.0.1',
  mid360TargetPort: 56301,
  mid360PointsPerSec: 0,
  selectedWslDistro: 'Ubuntu',
  availableWslDistros: ['Ubuntu'],
  lastError: null,
};

export const DEFAULT_FPS_CAP = 60;

export const DEFAULT_AUDIO_CONFIG: AudioConfig = {
  enabled: true,
  bgmVolume: 0.35,
  sfxVolume: 0.75,
};

export const DEFAULT_VT13_STATE: Vt13ControlState = {
  leftX: 0,
  leftY: 0,
  rightX: 0,
  rightY: 0,
  wheel: 0,
  modeSwitch: 'N',
  trigger: false,
  fn1: false,
  fn2: false,
  pause: false,
  power: true,
  leds: [true, true, true, true],
  pressedKeys: {},
};

import type {
  RelayEndpointConfig,
  SensorsBridgeStatus,
  TurnConfig,
} from '@/contracts';
import type {
  ArenaCatalogEntry,
  AudioConfig,
  RobotCatalogEntry,
  VenueCatalogEntry,
  Vt13ControlState,
} from './types';

export const DEFAULT_ARENAS: ArenaCatalogEntry[] = [
  {
    id: 'rmuc2027_7v7',
    labelKey: 'arena.rmuc2027_7v7.label',
    format: '7V7',
    minimapPath: './assets/arenas/rmuc2027_7v7/minimap.png',
    maxMembers: 14,
    redSeatIds: [1, 3, 4, 6, 7],
    blueSeatIds: [101, 103, 104, 106, 107],
  },
  {
    id: 'rmul2027_3v3',
    labelKey: 'arena.rmul2027_3v3.label',
    format: '3V3',
    minimapPath: './assets/arenas/rmul2027_3v3/minimap.png',
    maxMembers: 8,
    redSeatIds: [1, 3, 7],
    blueSeatIds: [101, 103, 107],
  },
  {
    id: 'rmul2027_1v1',
    labelKey: 'arena.rmul2027_1v1.label',
    format: '1V1',
    minimapPath: './assets/arenas/rmul2027_1v1/minimap.png',
    maxMembers: 4,
    redSeatIds: [3],
    blueSeatIds: [103],
  },
  {
    id: 'lab_flat',
    labelKey: 'arena.lab_flat.label',
    format: 'LAB',
    minimapPath: './assets/arenas/lab_flat/minimap.png',
    maxMembers: 8,
    redSeatIds: [1, 3, 4, 7],
    blueSeatIds: [101, 103, 104, 107],
  },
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

export const DEFAULT_TURN_CONFIG: TurnConfig = {
  mode: 'cf-functions',
  cfEndpointUrl: '/api/turn-credentials',
  turnUrls: [],
  sharedSecret: '',
  ttlSeconds: 3600,
  stunUrls: [
    'stun:stun.l.google.com:19302',
    'stun:stun.cloudflare.com:3478',
  ],
};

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

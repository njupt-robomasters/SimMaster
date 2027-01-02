import {
  getRosterForArena,
  VENUE_IDS,
  type SensorsBridgeStatus,
} from '@/contracts';
import {
  getBuiltinControllerActionsForProfile,
  listBuiltinRobotCatalogSummaries,
} from '@/contracts/BuiltinRobotCatalog';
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
  }),
  arenaEntry({
    id: 'rmul2027_3v3',
    labelKey: 'arena.rmul2027_3v3.label',
    format: '3V3',
    minimapPath: './assets/arenas/rmul2027_3v3/minimap.png',
  }),
  arenaEntry({
    id: 'rmul2027_1v1',
    labelKey: 'arena.rmul2027_1v1.label',
    format: '1V1',
    minimapPath: './assets/arenas/rmul2027_1v1/minimap.png',
  }),
  arenaEntry({
    id: 'lab_flat',
    labelKey: 'arena.lab_flat.label',
    format: 'LAB',
    minimapPath: './assets/arenas/lab_flat/minimap.png',
  }),
];

export const DEFAULT_VENUES: VenueCatalogEntry[] = VENUE_IDS.map(id => ({ id, labelKey: `venue.${id}.label` }));

export interface RobotManifestCatalogInput {
  profileId: string;
  displayNameKey: string;
  chassisSummaryKey?: string;
  roles: readonly string[];
  capabilitySlots: readonly string[];
  kinematics: {
    canStrafe: boolean;
    canJump: boolean;
    fold?: unknown;
  };
  transmissions?: Record<string, unknown>;
}

export function robotCatalogEntry(manifest: RobotManifestCatalogInput): RobotCatalogEntry {
  return {
    profileId: manifest.profileId,
    displayNameKey: manifest.displayNameKey,
    chassisSummaryKey: manifest.chassisSummaryKey ?? manifest.displayNameKey,
    roles: [...manifest.roles],
    capabilitySlots: [...manifest.capabilitySlots],
    canStrafe: manifest.kinematics.canStrafe,
    canJump: manifest.kinematics.canJump,
    hasFold: !!manifest.kinematics.fold,
    hasLegs: Object.keys(manifest.transmissions ?? {}).length > 0,
    controllerActions: getBuiltinControllerActionsForProfile(manifest.profileId),
  };
}

export const DEFAULT_ROBOTS: RobotCatalogEntry[] = listBuiltinRobotCatalogSummaries().map((summary) => ({
  ...summary,
  roles: [...summary.roles],
  capabilitySlots: [...summary.capabilitySlots],
}));

export { DEFAULT_RELAY_ENDPOINTS as DEFAULT_RELAYS } from '@/contracts/NetworkTypes';

export const DEFAULT_SENSORS_STATUS: SensorsBridgeStatus = {
  enabled: false,
  usbipPort: 3240,
  usbipListening: false,
  cameraMode: 'hikvision-u3v',
  cameraWidth: 1280,
  cameraHeight: 1024,
  cameraFps: 60,
  cameraMeasuredFps: 0,
  cameraBandwidthMbps: 0,
  cdcSerialEnabled: false,
  cdcSerialAttached: false,
  mid360UdpEnabled: false,
  mid360SourceHost: '',
  mid360TargetHost: '127.0.0.1',
  mid360TargetPort: 56301,
  mid360PointsPerSec: 0,
  selectedWslDistro: 'Ubuntu',
  availableWslDistros: ['Ubuntu'],
  lastError: null,
  lidarError: null,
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

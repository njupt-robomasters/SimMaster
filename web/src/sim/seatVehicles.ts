import { isSentryId } from './referee/refereeInternalTypes';
import { getRosterForArena } from './referee/RuleSet2027';

const rosterKeys = new Set(getRosterForArena('rmuc2027_7v7').map(({ robotId }) => String(robotId)));

export function defaultSeatProfile(robotId: number): string {
  return isSentryId(robotId) ? 'tunnel_sentry' : 'wheel_leg';
}

export type SeatVehicles = Readonly<Record<string, string>>;

export function readSeatVehicles(value: unknown): Record<string, string> {
  const vehicles: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return vehicles;
  for (const [id, profile] of Object.entries(value)) {
    if (rosterKeys.has(id) && typeof profile === 'string' && profile.trim() && profile.length <= 64) {
      vehicles[id] = profile.trim();
    }
  }
  return vehicles;
}

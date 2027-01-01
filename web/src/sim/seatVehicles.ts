import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import { listBuiltinRobotManifests } from './RobotManifestRegistry';
import { getRosterForArena, isSentryId } from './referee/RuleSet2027';

const rosterKeys = new Set(getRosterForArena('rmuc2027_7v7').map(({ robotId }) => String(robotId)));

// An earlier role in a body manifest takes precedence. Catalog order breaks ties.
const roleDefaults = new Map<string, { profileId: string; priority: number }>();
for (const body of listBuiltinRobotManifests()) {
  body.roles.forEach((role, priority) => {
    const current = roleDefaults.get(role);
    if (!current || priority < current.priority) roleDefaults.set(role, { profileId: body.profileId, priority });
  });
}

export function defaultSeatProfile(robotId: number): string {
  const role = isSentryId(robotId) ? 'Sentry' : 'Infantry';
  const body = roleDefaults.get(role);
  if (!body) throw new Error(`No built-in body for '${role}'.`);
  return body.profileId;
}

export type SeatVehicles = Readonly<Record<string, string>>;

export function readSeatVehicles(value: unknown): Record<string, string> {
  const vehicles: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return vehicles;
  for (const [id, profile] of Object.entries(value)) {
    const name = typeof profile === 'string' ? profile.trim() : '';
    if (rosterKeys.has(id) && isRobotProfileId(name)) vehicles[id] = name;
  }
  return vehicles;
}

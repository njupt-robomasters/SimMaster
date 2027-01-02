import { isSentryId, readSeatVehicles, type SeatVehicles } from '@/contracts';
import { listBuiltinRobotManifests } from './RobotManifestRegistry';

export { readSeatVehicles, type SeatVehicles };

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

type Side = 'red' | 'blue';

/** RMUC table 5-22. Both transfers require exclusive opposing activation. */
export function territoryProgressRate(
  controller: Side,
  redActive: boolean,
  blueActive: boolean,
): -1 | 0 | 1 {
  if (redActive && blueActive) return 0;
  return (controller === 'red' ? blueActive : redActive) ? 1 : -1;
}

interface ZoneProgress {
  owner: Side | null;
  redActive: boolean;
  blueActive: boolean;
  redProgress: number;
  blueProgress: number;
}

/** RMUL §3.3.4.1. Advance an authoritative zone or a private display copy.
 * Return whether time alone can still change the counters. */
export function advanceZoneProgress(zone: ZoneProgress, dt: number): boolean {
  if (zone.redActive && zone.blueActive) return false;
  if (!zone.redActive && !zone.blueActive && zone.owner === null) return false;

  // An attacker first drains the opposing counter, then builds its own.
  // A HUD frame can straddle both intervals even if the simulation splits at zero.
  const red = zone.redProgress;
  const blue = zone.blueProgress;
  zone.redProgress = zone.redActive
    ? Math.min(5, red + Math.max(0, dt - blue))
    : Math.max(0, red - dt);
  zone.blueProgress = zone.blueActive
    ? Math.min(5, blue + Math.max(0, dt - red))
    : Math.max(0, blue - dt);
  if (zone.redProgress < 1e-8) zone.redProgress = 0;
  if (zone.blueProgress < 1e-8) zone.blueProgress = 0;
  if (zone.redProgress >= 5 - 1e-8) zone.owner = 'red';
  else if (zone.blueProgress >= 5 - 1e-8) zone.owner = 'blue';
  else if (zone.owner === 'red' && !zone.redProgress) zone.owner = null;
  else if (zone.owner === 'blue' && !zone.blueProgress) zone.owner = null;

  if (zone.redActive) return zone.redProgress < 5 - 1e-8;
  if (zone.blueActive) return zone.blueProgress < 5 - 1e-8;
  return zone.owner !== null;
}

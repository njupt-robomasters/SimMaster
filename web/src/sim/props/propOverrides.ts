import type { ArenaPropDeviceId, ArenaPropTeamSide } from './propTypes';

export const TEAMS = ['red', 'blue'] as const;

const DEVICE_BIT_INDEX: Readonly<Record<ArenaPropDeviceId, number>> = {
  base: 0,
  station: 1,
  energy: 2,
  outpost: 3,
  core: 4,
};

export function teamIdx(team: ArenaPropTeamSide): 0 | 1 {
  return team === 'blue' ? 1 : 0;
}

function deviceMaskBit(team: ArenaPropTeamSide, device: ArenaPropDeviceId): number {
  return 1 << (teamIdx(team) * 5 + DEVICE_BIT_INDEX[device]);
}

/** Manual control is per face, except for the shared rotor of the energy rune. */
export class PropOverrides {
  private bits = 0;

  get mask(): number {
    return this.bits;
  }

  has(team: ArenaPropTeamSide, device: ArenaPropDeviceId): boolean {
    return (this.bits & deviceMaskBit(team, device)) !== 0;
  }

  hasEnergy(): boolean {
    return this.has('red', 'energy') || this.has('blue', 'energy');
  }

  mark(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.bits |= deviceMaskBit(team, device);
  }

  clear(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.bits &= ~deviceMaskBit(team, device);
  }
}

import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { chassisEnergyDisplay } from '../robotStatus';

const snapshot = new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot();
const robot = {
  ...snapshot.robots[0],
  chassisPowerWatts: 50, chassisPowerLimitWatts: 55, superCapEnergyRatio: 0.25,
  chassisCutSeconds: 0, overpowerRemainingSeconds: 0,
};
const localChassisEnergy = {
  robotId: robot.robotId, powerW: 80, bufferJ: 30, capacitorJ: 1000, capacityJ: 2000,
  capacitorRatio: 0.5, cutSeconds: 0, capacitorEnabled: true, limitEnabled: true, limitW: 60,
};

describe('chassis energy sources', () => {
  it('treats 65535 W as a real numeric power ceiling (keeps buffer & supercap active) and ignores disabled stale telemetry', () => {
    const maxCap = { ...robot, chassisPowerLimitWatts: 65535 };
    const energy = chassisEnergyDisplay(maxCap, {
      ...snapshot,
      localChassisEnergy: { ...localChassisEnergy, limitW: 65535 },
    }, {});
    expect(energy.power).toEqual({ value: 80, limit: 65535, enabled: true, over: false });
    expect(energy.buffer.ratio).toBe(0.5);
    expect(energy.superCap).toEqual({ ratio: 0.5, joules: 1000 });
    expect(chassisEnergyDisplay(robot, { ...snapshot, localChassisEnergy: {
      ...localChassisEnergy, limitEnabled: false, limitW: 65535,
    } }, {}).power).toMatchObject({ limit: 55, enabled: true });
  });

  it('honors explicit HUD settings including disabled limits and capacitors', () => {
    const energy = chassisEnergyDisplay(robot, { ...snapshot, localChassisEnergy }, {
      bufferEnergyJ: 12, superCapEnabled: false, powerLimitEnabled: false,
    });
    expect(energy.power).toEqual({ value: 80, limit: 60, enabled: false, over: false });
    expect(energy.buffer).toEqual({ ratio: 0.2, color: '#FF5454' });
    expect(energy.superCap).toBeNull();
  });

  it('uses matching telemetry for an invalid buffer override and clamps to the selected capacity', () => {
    const energy = chassisEnergyDisplay(robot, { ...snapshot, localChassisEnergy }, {
      bufferEnergyJ: Number.NaN, superCapCapacityJ: 750,
    });
    expect(energy.power.over).toBe(true);
    expect(energy.buffer).toEqual({ ratio: 0.5, color: '#FFDA61' });
    expect(energy.superCap).toEqual({ ratio: 1, joules: 750 });
  });

  it('ignores another robot’s power, stored energy and cut timer', () => {
    const energy = chassisEnergyDisplay(robot, {
      ...snapshot,
      localChassisEnergy: { ...localChassisEnergy, robotId: robot.robotId + 1, cutSeconds: 4 },
    }, { superCapCapacityJ: 1000 });
    expect(energy.power).toEqual({ value: 50, limit: 55, enabled: true, over: false });
    expect(energy.buffer).toEqual({ ratio: 1, color: '#CAFCF8' });
    expect(energy.superCap).toEqual({ ratio: 0.25, joules: 250 });
    expect(energy.cut.remaining).toBe(0);
  });
});

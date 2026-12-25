import { clamp } from '../math3d';

export interface PowerControlPolicy {
  enabled: boolean;
  drivePowered: boolean;
  superCapEnabled: boolean;
  tripEnabled: boolean;
  maxPowerW: number;
}

export interface ChassisEnergySnapshot {
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  capacitorRatio: number;
  thrustScale: number;
  cutSeconds: number;
  trippedNow: boolean;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

/**
 * 1:1 TypeScript port of SimMaster `ChassisEnergy.cs`:
 * - 60 J official chassis referee energy buffer
 * - 2000 J ideal supercapacitor (23.85 V, 10 A limit)
 * - 10 Hz (100 ms window) overpower check -> triggers 5-second chassis power cut
 */
export class ChassisEnergy2027 {
  static readonly BUFFER_CAPACITY_J = 60.0;
  static readonly IDEAL_CAP_CAPACITY_J = 2000.0;
  private static readonly FULL_VOLTAGE_V = 23.85;
  private static readonly CURRENT_LIMIT_A = 10.0;
  private static readonly CAPACITANCE_F =
    (2 * ChassisEnergy2027.IDEAL_CAP_CAPACITY_J) /
    (ChassisEnergy2027.FULL_VOLTAGE_V * ChassisEnergy2027.FULL_VOLTAGE_V);

  private buffer = ChassisEnergy2027.BUFFER_CAPACITY_J;
  private capacitor = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
  private scale = 1.0;
  private cut = 0.0;
  private interval = 0.0;
  private excessJ = 0.0;
  private uncoveredJ = 0.0;

  private state: ChassisEnergySnapshot = {
    powerW: 0,
    bufferJ: ChassisEnergy2027.BUFFER_CAPACITY_J,
    capacitorJ: ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
    capacityJ: ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
    capacitorRatio: 1,
    thrustScale: 1,
    cutSeconds: 0,
    trippedNow: false,
    capacitorEnabled: true,
    limitEnabled: false,
    limitW: 60,
  };

  get snapshot(): ChassisEnergySnapshot {
    return this.state;
  }

  reset(): void {
    this.buffer = ChassisEnergy2027.BUFFER_CAPACITY_J;
    this.capacitor = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
    this.scale = 1.0;
    this.cut = 0;
    this.interval = 0;
    this.excessJ = 0;
    this.uncoveredJ = 0;
    this.state = {
      ...this.state,
      powerW: 0,
      bufferJ: this.buffer,
      capacitorJ: this.capacitor,
      capacitorRatio: 1,
      thrustScale: 1,
      cutSeconds: 0,
      trippedNow: false,
    };
  }

  /** Direct-drive step returning effective thrust scale (0..1) */
  stepDirect(
    requestedW: number,
    policy: PowerControlPolicy,
    dt: number,
    quadraticW = 0,
    idleW = 0,
  ): number {
    if (dt <= 0 || !Number.isFinite(dt)) return this.cut > 0 ? 0 : this.scale;
    if (!policy.drivePowered) {
      this.settle(0, policy, this.capacitor, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J, 0, dt);
      return 0;
    }
    if (!policy.enabled) {
      this.settle(
        requestedW + quadraticW + idleW,
        policy,
        ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        1,
        dt,
      );
      return 1;
    }

    const maxEffort = (availableW: number): number => {
      const budgetW = Math.max(0, availableW - idleW);
      if (requestedW + quadraticW <= budgetW) return 1;
      if (budgetW <= 0) return 0;
      const denom = requestedW + Math.sqrt(requestedW * requestedW + 4 * quadraticW * budgetW);
      return denom > 1e-9 ? (2 * budgetW) / denom : 0;
    };

    const limit = Math.max(1, policy.maxPowerW);
    const C = ChassisEnergy2027.CAPACITANCE_F;
    const voltage = Math.sqrt((2 * Math.max(0, this.capacitor)) / C);
    const voltageStep = policy.superCapEnabled
      ? (ChassisEnergy2027.CURRENT_LIMIT_A * dt) / C
      : 0;
    const minVoltage = Math.max(0, voltage - voltageStep);
    const maxVoltage = Math.min(ChassisEnergy2027.FULL_VOLTAGE_V, voltage + voltageStep);
    const supplyW = (0.5 * C * (voltage - minVoltage) * (voltage + minVoltage)) / dt;

    const target = maxEffort(limit + supplyW + this.buffer / 0.12);
    this.scale += (target - this.scale) * (1 - Math.exp(-dt / 0.035));

    const available = limit + supplyW + this.buffer / dt;
    const thrust = this.cut > 0 ? 0 : Math.min(this.scale, maxEffort(available));
    let load = this.cut > 0 ? 0 : Math.min(available, idleW + thrust * (requestedW + thrust * quadraticW));

    if (policy.superCapEnabled) {
      const chargeJ = 0.5 * C * (maxVoltage - voltage) * (maxVoltage + voltage);
      const deltaJ = clamp((limit - load) * dt, -supplyW * dt, chargeJ);
      this.capacitor = clamp(this.capacitor + deltaJ, 0, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J);
      load += deltaJ / dt;
    }

    this.settle(load, policy, this.capacitor, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J, thrust, dt);
    return thrust;
  }

  /**
   * Integrates real battery power draw against the 60 J referee buffer at 10 Hz.
   * When the buffer reaches 0 while drawing above `policy.maxPowerW`, triggers a 5-second cut.
   */
  settle(
    batteryW: number,
    policy: PowerControlPolicy,
    energyJ: number,
    capacityJ: number,
    thrust: number,
    dt: number,
  ): ChassisEnergySnapshot {
    const limit = Math.max(1, policy.maxPowerW);
    if (!policy.enabled) {
      this.buffer = ChassisEnergy2027.BUFFER_CAPACITY_J;
      this.capacitor = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
      this.scale = 1;
      this.cut = 0;
      this.interval = 0;
      this.excessJ = 0;
      this.uncoveredJ = 0;
      this.state = {
        powerW: batteryW,
        bufferJ: this.buffer,
        capacitorJ: this.capacitor,
        capacityJ: ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        capacitorRatio: 1,
        thrustScale: thrust,
        cutSeconds: 0,
        trippedNow: false,
        capacitorEnabled: policy.superCapEnabled,
        limitEnabled: false,
        limitW: limit,
      };
      return this.state;
    }

    this.cut = policy.tripEnabled ? Math.max(0, this.cut - dt) : 0;
    const delta = (batteryW - limit) * dt;
    this.excessJ += delta;
    this.uncoveredJ += Math.max(0, delta - this.buffer);
    this.interval += dt;
    this.buffer = clamp(this.buffer - delta, 0, ChassisEnergy2027.BUFFER_CAPACITY_J);

    let trippedNow = false;
    if (this.interval >= 0.1 - 1e-9) {
      if (
        policy.tripEnabled &&
        this.buffer < 1e-6 &&
        batteryW > limit + 0.01 &&
        this.excessJ > 1e-5 &&
        this.uncoveredJ > 1e-5 &&
        this.cut <= 0
      ) {
        this.cut = 5.0;
        trippedNow = true;
      }
      this.interval = Math.max(0, this.interval - 0.1);
      this.excessJ = 0;
      this.uncoveredJ = 0;
    }

    this.state = {
      powerW: batteryW,
      bufferJ: this.buffer,
      capacitorJ: energyJ,
      capacityJ,
      capacitorRatio: capacityJ > 0 ? clamp(energyJ / capacityJ, 0, 1) : 1,
      thrustScale: this.cut > 0 ? 0 : thrust,
      cutSeconds: this.cut,
      trippedNow,
      capacitorEnabled: policy.superCapEnabled,
      limitEnabled: policy.enabled,
      limitW: limit,
    };
    return this.state;
  }

  /** Force an immediate 5-second power cut (e.g. from external overpower measurement) */
  forceOverpowerCut(seconds = 5.0): void {
    this.cut = Math.max(this.cut, seconds);
    this.buffer = 0;
    this.state = {
      ...this.state,
      bufferJ: 0,
      thrustScale: 0,
      cutSeconds: this.cut,
      trippedNow: true,
    };
  }
}

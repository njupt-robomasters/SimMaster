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

function safeFinite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function safeClamp(value: number, min: number, max: number, fallback = min): number {
  return Number.isFinite(value) ? clamp(value, min, max) : clamp(fallback, min, max);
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
  static readonly MAX_POWER_LIMIT_W = 65535.0;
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
  private dead = false;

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

  /** RMUC §5.3.2 / RMUL §3.3.2.2. An actual death, independent of a rail
   * cut, restores the referee buffer without charging the physical capacitor. */
  setRobotDead(dead: boolean): void {
    if (dead === this.dead) return;
    this.dead = dead;
    if (!dead) return;
    this.resetBuffer();
    this.state = { ...this.state, bufferJ: this.buffer, cutSeconds: 0, trippedNow: false };
  }

  private resetBuffer(): void {
    this.buffer = ChassisEnergy2027.BUFFER_CAPACITY_J;
    this.cut = 0;
    this.interval = 0;
    this.excessJ = 0;
  }

  reset(): void {
    this.dead = false;
    this.resetBuffer();
    this.capacitor = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
    this.scale = 1.0;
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

  /** Self-heals internal energy integrators if any non-finite value ever occurred. */
  sanitize(): void {
    this.buffer = safeClamp(
      this.buffer,
      0,
      ChassisEnergy2027.BUFFER_CAPACITY_J,
      ChassisEnergy2027.BUFFER_CAPACITY_J,
    );
    this.capacitor = safeClamp(
      this.capacitor,
      0,
      ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
      ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
    );
    this.scale = safeClamp(this.scale, 0, 1, 1);
    this.cut = Math.max(0, safeFinite(this.cut, 0));
    this.interval = safeClamp(this.interval, 0, 0.1, 0);
    this.excessJ = safeFinite(this.excessJ, 0);
    const capacityJ = Math.max(
      0,
      safeFinite(this.state.capacityJ, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J),
    );
    const capacitorJ = safeClamp(this.state.capacitorJ, 0, capacityJ, this.capacitor);
    this.state = {
      ...this.state,
      powerW: Math.max(0, safeFinite(this.state.powerW, 0)),
      bufferJ: safeClamp(this.state.bufferJ, 0, ChassisEnergy2027.BUFFER_CAPACITY_J, this.buffer),
      capacitorJ,
      capacityJ,
      capacitorRatio: capacityJ > 0 ? safeClamp(capacitorJ / capacityJ, 0, 1, 1) : 1,
      thrustScale: safeClamp(this.state.thrustScale, 0, 1, this.cut > 0 ? 0 : this.scale),
      cutSeconds: Math.max(0, safeFinite(this.state.cutSeconds, this.cut)),
      limitW: safeClamp(this.state.limitW, 1, ChassisEnergy2027.MAX_POWER_LIMIT_W, 60),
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
    this.sanitize();
    if (dt <= 0 || !Number.isFinite(dt)) return this.cut > 0 ? 0 : this.scale;
    const safeRequestedW = Math.max(0, safeFinite(requestedW, 0));
    const safeQuadraticW = Math.max(0, safeFinite(quadraticW, 0));
    const safeIdleW = Math.max(0, safeFinite(idleW, 0));
    const safePolicy: PowerControlPolicy = {
      ...policy,
      maxPowerW: safeClamp(policy.maxPowerW, 1, ChassisEnergy2027.MAX_POWER_LIMIT_W, 80),
    };

    if (!safePolicy.drivePowered) {
      this.settle(0, safePolicy, this.capacitor, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J, 0, dt);
      return 0;
    }
    if (!safePolicy.enabled) {
      this.settle(
        safeRequestedW + safeQuadraticW + safeIdleW,
        safePolicy,
        ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        1,
        dt,
      );
      return 1;
    }

    const maxEffort = (availableW: number): number => {
      const safeAvail = Math.max(0, safeFinite(availableW, 0));
      const budgetW = Math.max(0, safeAvail - safeIdleW);
      if (safeRequestedW + safeQuadraticW <= budgetW) return 1;
      if (budgetW <= 0) return 0;
      const disc = Math.max(0, safeRequestedW * safeRequestedW + 4 * safeQuadraticW * budgetW);
      const denom = safeRequestedW + Math.sqrt(disc);
      return Number.isFinite(denom) && denom > 1e-9 ? safeClamp((2 * budgetW) / denom, 0, 1, 0) : 0;
    };

    const limit = safePolicy.maxPowerW;
    const C = ChassisEnergy2027.CAPACITANCE_F;
    const voltage = Math.sqrt((2 * Math.max(0, this.capacitor)) / C);
    const voltageStep = safePolicy.superCapEnabled
      ? (ChassisEnergy2027.CURRENT_LIMIT_A * dt) / C
      : 0;
    const minVoltage = Math.max(0, voltage - voltageStep);
    const maxVoltage = Math.min(ChassisEnergy2027.FULL_VOLTAGE_V, voltage + voltageStep);
    const supplyW = Math.max(0, safeFinite((0.5 * C * (voltage - minVoltage) * (voltage + minVoltage)) / dt, 0));

    // Reserve a small positive margin. Spending exactly the last joule is a trip.
    const usable = Math.max(0, this.buffer - Math.max(0, this.excessJ) - 0.001);
    const target = maxEffort(limit + supplyW + usable / 0.12);
    this.scale = safeClamp(
      this.scale + (target - this.scale) * (1 - Math.exp(-dt / 0.035)),
      0,
      1,
      this.scale,
    );

    const available = limit + supplyW + usable / dt;
    const thrust = this.cut > 0 ? 0 : safeClamp(Math.min(this.scale, maxEffort(available)), 0, 1, 0);
    const rawLoad =
      this.cut > 0
        ? 0
        : thrust <= 0
          ? safeIdleW
          : safeIdleW + thrust * (safeRequestedW + thrust * safeQuadraticW);
    let load = this.cut > 0 ? 0 : Math.min(available, Math.max(0, safeFinite(rawLoad, safeIdleW)));

    if (safePolicy.superCapEnabled) {
      const chargeJ = Math.max(0, safeFinite(0.5 * C * (maxVoltage - voltage) * (maxVoltage + voltage), 0));
      const deltaJ = safeClamp((limit - load) * dt, -supplyW * dt, chargeJ, 0);
      this.capacitor = safeClamp(
        this.capacitor + deltaJ,
        0,
        ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        this.capacitor,
      );
      load = Math.max(0, safeFinite(load + deltaJ / dt, load));
    }

    this.settle(load, safePolicy, this.capacitor, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J, thrust, dt);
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
    this.sanitize();
    const limit = safeClamp(policy.maxPowerW, 1, ChassisEnergy2027.MAX_POWER_LIMIT_W, 80);
    const safeBatteryW = Math.max(0, safeFinite(batteryW, 0));
    const safeCapacityJ = Math.max(0, safeFinite(capacityJ, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J));
    const safeEnergyJ = safeClamp(energyJ, 0, safeCapacityJ, this.capacitor);
    const safeThrust = safeClamp(thrust, 0, 1, 0);
    const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0;

    if (!policy.enabled) {
      this.resetBuffer();
      this.capacitor = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
      this.scale = 1;
      this.state = {
        powerW: safeBatteryW,
        bufferJ: this.buffer,
        capacitorJ: this.capacitor,
        capacityJ: ChassisEnergy2027.IDEAL_CAP_CAPACITY_J,
        capacitorRatio: 1,
        thrustScale: safeThrust,
        cutSeconds: 0,
        trippedNow: false,
        capacitorEnabled: policy.superCapEnabled,
        limitEnabled: false,
        limitW: limit,
      };
      return this.state;
    }

    // Integrate net work over a complete 100 ms period before applying either
    // clamp. Clipping individual physics substeps changes the result at 0/60 J.
    let remaining = safeDt;
    let trippedNow = false;
    if (!policy.tripEnabled) this.cut = 0;
    while (remaining > 0) {
      const step = Math.min(remaining, 0.1 - this.interval);
      this.cut = Math.max(0, this.cut - step);
      this.excessJ += (safeBatteryW - limit) * step;
      this.interval += step;
      remaining -= step;
      if (this.interval < 0.1 - 1e-9) break;
      this.buffer = clamp(this.buffer - this.excessJ, 0, ChassisEnergy2027.BUFFER_CAPACITY_J);
      if (policy.tripEnabled && this.buffer <= 1e-9 && this.excessJ > 0 && this.cut <= 1e-9) {
        this.buffer = 0;
        this.cut = 5;
        trippedNow = true;
      }
      this.interval = 0;
      this.excessJ = 0;
    }

    this.state = {
      powerW: safeBatteryW,
      bufferJ: this.buffer,
      capacitorJ: safeEnergyJ,
      capacityJ: safeCapacityJ,
      capacitorRatio: safeCapacityJ > 0 ? safeClamp(safeEnergyJ / safeCapacityJ, 0, 1, 1) : 1,
      thrustScale: this.cut > 0 ? 0 : safeThrust,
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
    const safeSec = Math.max(0, safeFinite(seconds, 5.0));
    this.cut = Math.max(this.cut, safeSec);
    this.buffer = 0;
    this.interval = 0;
    this.excessJ = 0;
    this.state = {
      ...this.state,
      bufferJ: 0,
      thrustScale: 0,
      cutSeconds: this.cut,
      trippedNow: true,
    };
  }
}

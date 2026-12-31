const BUFFER_SECONDS = 0.14;
const RUNE_RETRY_MARGIN_SECONDS = 0.15;

interface TriggerInput {
  primary: boolean;
  aiming: boolean;
  semiAuto: boolean;
  powered: boolean;
}

/** Trigger edges and cooldowns use the local drive clock. A projectile's flight uses the world clock. */
export class DirectTrigger {
  private held = false;
  private aiming = false;
  private armed = false;
  private bufferSec = 0;
  private cooldownSec = 0;
  private pendingMask = 0;
  private retryAtSec = 0;

  get ready() { return this.cooldownSec <= 1e-8; }

  clearInput(): void {
    this.held = false;
    this.armed = false;
    this.bufferSec = 0;
  }

  resetControl(): void {
    this.clearInput();
    this.aiming = false;
    this.clearRune();
  }

  resetField(): void {
    this.clearInput();
    this.clearRune();
    this.resetCooldown();
  }

  resetCooldown(): void { this.cooldownSec = 0; }

  private clearRune(): void {
    this.pendingMask = 0;
    this.retryAtSec = 0;
  }

  suppressRune(mask: number, worldSec: number): boolean {
    if (mask !== this.pendingMask) this.pendingMask = 0;
    return this.pendingMask !== 0 && worldSec < this.retryAtSec;
  }

  sample(dt: number, { primary, aiming, semiAuto, powered }: TriggerInput): boolean {
    const pressed = primary && !this.held;
    this.held = primary;
    // No stale buffered click when releasing aim without holding primary.
    if (!aiming && this.aiming && !primary) {
      this.bufferSec = 0;
      this.armed = false;
    }
    this.aiming = aiming;
    this.cooldownSec = Math.max(0, this.cooldownSec - dt);

    if (!semiAuto || !powered) {
      this.bufferSec = 0;
      this.armed = false;
    } else if (pressed) {
      this.bufferSec = BUFFER_SECONDS;
      this.armed = aiming;
    } else {
      this.bufferSec = Math.max(0, this.bufferSec - dt);
      if (!primary || !aiming) this.armed = false;
    }
    return semiAuto ? this.bufferSec > 0 || (aiming && this.armed) : primary;
  }

  consume(mask: number, worldSec: number, runeFlightSec?: number): void {
    this.bufferSec = 0;
    this.armed = false;
    if (runeFlightSec !== undefined) {
      this.pendingMask = mask;
      this.retryAtSec = worldSec + runeFlightSec + RUNE_RETRY_MARGIN_SECONDS;
    }
  }

  startCooldown(rateHz: number): void {
    this.cooldownSec = 1 / Math.max(0.5, rateHz);
  }
}

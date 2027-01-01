import { describe, expect, it } from 'vitest';
import { DirectTrigger } from '../DirectTrigger';

const held = { primary: true, aiming: false, semiAuto: true, powered: true };

describe('DirectTrigger', () => {
  it('buffers a short tap for 140 ms, then requires another edge', () => {
    const trigger = new DirectTrigger();
    const released = { ...held, primary: false };
    expect(trigger.sample(0.01, held)).toBe(true);
    expect(trigger.sample(0.139, released)).toBe(true);
    expect(trigger.sample(0.002, released)).toBe(false);
    expect(trigger.sample(0.01, held)).toBe(true);
    trigger.consume(0, 1);
    expect(trigger.sample(0.01, held)).toBe(false);
  });

  it('keeps the aimed press armed through a long solve and cancels it on release or power loss', () => {
    const trigger = new DirectTrigger();
    const aimed = { ...held, aiming: true };
    expect(trigger.sample(0.01, aimed)).toBe(true);
    expect(trigger.sample(0.25, aimed)).toBe(true);
    expect(trigger.sample(0.01, { ...aimed, powered: false })).toBe(false);
    expect(trigger.sample(0.01, aimed)).toBe(false);
    const released = { ...held, primary: false };
    trigger.sample(0.01, released);
    expect(trigger.sample(0.01, aimed)).toBe(true);
    expect(trigger.sample(0.01, released)).toBe(false);
  });

  it('times rune retry on world time and cooldown on local drive time', () => {
    const trigger = new DirectTrigger();
    trigger.startCooldown(5);
    trigger.consume(4, 10, 0.3);
    trigger.sample(0.1, held);
    expect(trigger.suppressRune(4, 10.449)).toBe(true);
    expect(trigger.suppressRune(4, 10.451)).toBe(false);
    expect(trigger.ready).toBe(false);
    trigger.sample(0.1, held);
    expect(trigger.ready).toBe(true);
    trigger.consume(4, 11, 0.3);
    expect(trigger.suppressRune(8, 11.1)).toBe(false);
    expect(trigger.suppressRune(4, 11.2)).toBe(false);
  });

  it('clears pending shots on handoff but keeps cooldown until a field reset', () => {
    const trigger = new DirectTrigger();
    trigger.startCooldown(1);
    trigger.consume(1, 2, 0.5);
    trigger.sample(0.01, held);
    trigger.resetControl();
    expect(trigger.sample(0.01, { ...held, primary: false })).toBe(false);
    expect(trigger.suppressRune(1, 2.1)).toBe(false);
    expect(trigger.ready).toBe(false);
    trigger.resetField();
    expect(trigger.ready).toBe(true);
  });
});

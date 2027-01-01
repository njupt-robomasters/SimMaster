import type { WebLocalSession } from '@/sim';

export interface DirectScopeSample {
  hit?: { sequence: number; armorId: number; xMm: number; yMm: number };
  shots: number;
  shotRateHz?: number;
}

/** Coalesce events between paints without turning HP loss or ammo purchases into hits or launches. */
export class DirectScopeEvents {
  private source = '';
  private unbind?: () => void;
  private latest: DirectScopeSample = { shots: 0 };
  private previousShotTime?: number;

  clear(): void {
    if (!this.unbind) return;
    this.unbind();
    this.unbind = undefined;
    this.source = '';
    this.latest = { shots: 0 };
    this.previousShotTime = undefined;
  }

  sample(
    session: Pick<WebLocalSession, 'subscribeArmorHit' | 'subscribeShotFired'>,
    arenaId: string, robotId: number, resetSequence: number,
  ): DirectScopeSample {
    const source = [arenaId, robotId, resetSequence].join('|');
    if (this.source !== source) {
      this.clear();
      this.source = source;
      const unsubscribeHit = session.subscribeArmorHit?.(hit => {
        if (hit.targetId !== robotId || hit.surfaceKind !== 'robot-armor') return;
        this.latest.hit = {
          sequence: ((this.latest.hit?.sequence ?? 0) + 1) & 0xffff,
          armorId: hit.armorId,
          xMm: Math.round(hit.hitPosXMm),
          yMm: Math.round(hit.hitPosYMm),
        };
      });
      const unsubscribeShot = session.subscribeShotFired?.(shot => {
        if (shot.shooterId !== robotId) return;
        const time = shot.spawnTimeSeconds;
        const dt = this.previousShotTime === undefined ? 0 : time - this.previousShotTime;
        this.latest.shots++;
        // No frequency can be measured before the second shot.
        this.latest.shotRateHz = dt > 0 ? 1 / dt : 0;
        this.previousShotTime = time;
      });
      this.unbind = () => {
        unsubscribeHit?.();
        unsubscribeShot?.();
      };
    }
    const result = this.latest;
    this.latest = { hit: result.hit, shots: 0 };
    return result;
  }
}

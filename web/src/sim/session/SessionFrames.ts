import type { RenderFrameState } from '@/contracts';
import type { WebMatchSnapshot } from '../sessionFrameAssembler';

type Cameras = Pick<RenderFrameState, 'mainCamera' | 'industrialCamera'>;

/** Match telemetry and rendered projectiles can change independently between display frames. */
export class SessionFrames {
  private match?: WebMatchSnapshot;
  private frame?: RenderFrameState;

  constructor(
    private readonly projectMatch: () => WebMatchSnapshot,
    private readonly projectRender: (timeMs: number, match: WebMatchSnapshot, cameras?: Cameras) => RenderFrameState,
    private readonly worldMs: () => number,
  ) {}

  invalidateMatch(): void { this.match = undefined; }
  invalidateRender(): void { this.frame = undefined; }

  get latestMatch(): WebMatchSnapshot {
    return this.match ??= this.projectMatch();
  }

  get latestRender(): RenderFrameState {
    return this.frame ??= this.projectRender(this.worldMs(), this.latestMatch);
  }

  refreshMatch(): void {
    this.match = this.projectMatch();
  }

  refreshRender(cameras?: Cameras, timeMs = this.worldMs()): void {
    this.frame = this.projectRender(timeMs, this.latestMatch, cameras);
  }

  /** A completed step supersedes deferred telemetry, with exactly one match projection before rendering. */
  publish(timeMs = this.worldMs(), cameras?: Cameras): void {
    this.refreshMatch();
    this.refreshRender(cameras, timeMs);
  }
}

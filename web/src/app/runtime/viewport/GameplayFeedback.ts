import { GameplaySfxController } from '@/audio';
import type { MatchSnapshot, Vec3Tuple } from '@/contracts';
import { useAppStore } from '@/store';
import type { SimMasterRuntime } from '../../SimMasterRuntime';

export interface ViewportHitMarker {
  timestampMs: number;
  isKill?: boolean;
  /** True when locally possessed robot received an incoming hit; false for outgoing shooter hits */
  incoming?: boolean;
  /** Incoming hit source kind */
  hitKind?: '17mm' | '42mm' | 'collision';
  relativeAngleRad?: number;
}

/**
 * Computes incoming hit azimuth relative to the local robot's gimbal heading in
 * `OfficialHitFeedbackOverlay` convention (`0 = front/top`, `+pi/2 = right`, `pi = back`, `-pi/2 = left`),
 * using MuJoCo right-handed Z-up world coordinates (`yaw = 0` faces `+X`, CCW toward `+Y`).
 */
export function computeIncomingHitRelativeAngleRad(params: {
  selfPosition: Vec3Tuple;
  selfGimbalWorldYawRad: number;
  attackerPosition?: Vec3Tuple | null;
  hitWorldPosition?: Vec3Tuple | null;
}): number {
  const { selfPosition, selfGimbalWorldYawRad, attackerPosition, hitWorldPosition } = params;
  const sourcePos = attackerPosition ?? hitWorldPosition;
  if (!sourcePos) return 0;
  let dx = sourcePos.x - selfPosition.x;
  let dy = sourcePos.y - selfPosition.y;
  if (Math.hypot(dx, dy) <= 1e-4 && attackerPosition && hitWorldPosition) {
    dx = hitWorldPosition.x - selfPosition.x;
    dy = hitWorldPosition.y - selfPosition.y;
  }
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) <= 1e-4) {
    return 0;
  }
  const yaw = Number.isFinite(selfGimbalWorldYawRad) ? selfGimbalWorldYawRad : 0;
  const forwardDot = dx * Math.cos(yaw) + dy * Math.sin(yaw);
  const rightDot = dx * Math.sin(yaw) - dy * Math.cos(yaw);
  return Math.atan2(rightDot, forwardDot);
}

/** One set of sound subscriptions per viewport, plus the currently selected armor target. */
export class GameplayFeedback {
  private unsubShotFiredSfx: (() => void) | null = null;
  private unsubMatchSnapshotSfx: (() => void) | null = null;
  private unsubArmorHit: (() => void) | null = null;
  private lastSfxSnapshotRef: MatchSnapshot | null = null;
  private readonly gameplaySfx = new GameplaySfxController();

  constructor(
    private readonly runtime: Pick<SimMasterRuntime, 'session' | 'engineBridge'>,
    private readonly nowFn: () => number,
    private readonly onArmorHit?: (hit: ViewportHitMarker) => void,
  ) {}

  dispose(): void {
    this.unbindSounds();
    this.unsubArmorHit?.();
    this.unsubArmorHit = null;
  }

  bindArmorHitFeedback(selectedRobotId: number): () => void {
    this.unsubArmorHit?.();
    this.unsubArmorHit = null;
    const handler: NonNullable<SimMasterRuntime['session']['onArmorHit']> = (hit) => {
      const isIncomingRobotArmorHit =
        hit.targetId === selectedRobotId &&
        (hit.surfaceKind === undefined || hit.surfaceKind === 'robot-armor');

      if (isIncomingRobotArmorHit) {
        const physics = this.runtime.session.getPhysicsBridge?.();
        const frame = this.runtime.session.getLatestRenderFrame?.();
        const selfPhys = physics?.getRobotState(selectedRobotId);
        const selfFrame = frame?.robots.find((r) => r.robotId === selectedRobotId);
        const selfPosition = selfPhys?.position ?? selfFrame?.position;
        const selfGimbalWorldYawRad =
          selfPhys?.gimbalWorldYawRad ?? selfFrame?.gimbalYawRad ?? 0;

        const attackerPhys =
          hit.shooterId > 0 ? physics?.getRobotState(hit.shooterId) : null;
        const attackerFrame =
          hit.shooterId > 0
            ? frame?.robots.find((r) => r.robotId === hit.shooterId)
            : undefined;
        const attackerPosition = attackerPhys?.position ?? attackerFrame?.position ?? null;

        const relativeAngleRad = selfPosition
          ? computeIncomingHitRelativeAngleRad({
              selfPosition,
              selfGimbalWorldYawRad,
              attackerPosition,
              hitWorldPosition: hit.worldPosition,
            })
          : undefined;

        this.onArmorHit?.({
          timestampMs: this.nowFn(),
          isKill: false,
          incoming: true,
          hitKind: hit.ammoType === '42mm' ? '42mm' : '17mm',
          relativeAngleRad,
        });
        this.gameplaySfx.handleArmorHit(hit, selectedRobotId);

        // Forward real armor impacts on our MCU-controlled robot into 0x0206 hurt_data + immediate refereeSync!
        const st = useAppStore.getState();
        if (
          st.controlSource === 'mcu' &&
          hit.surfaceKind === 'robot-armor' &&
          this.runtime.engineBridge.isMcuHilActive()
        ) {
          this.runtime.engineBridge.sendMcuTriggerHit({
            armorId: hit.armorId,
            reason: 0,
            hitPosXMm: Math.round(hit.hitPosXMm),
            hitPosYMm: Math.round(hit.hitPosYMm),
          });
          this.runtime.engineBridge.syncRefereeSnapshot(
            this.runtime.session.getLatestMatchSnapshot(),
            true,
          );
        }
      } else if (hit.shooterId === selectedRobotId) {
        // Outgoing shooter hit: explicitly flagged incoming=false so OfficialHitFeedbackOverlay NEVER triggers self-hit flash.
        this.onArmorHit?.({
          timestampMs: this.nowFn(),
          isKill: false,
          incoming: false,
        });
      }
    };
    let unbind: () => void;
    if (typeof this.runtime.session?.subscribeArmorHit === 'function') {
      unbind = this.runtime.session.subscribeArmorHit(handler);
    } else {
      // Minimal test double fallback when a unit test supplies a mock session without `subscribeArmorHit`.
      this.runtime.session.onArmorHit = handler;
      unbind = () => {
        if (this.runtime.session.onArmorHit === handler) {
          this.runtime.session.onArmorHit = undefined;
        }
      };
    }
    const cleanup = () => {
      unbind();
      if (this.unsubArmorHit === cleanup) {
        this.unsubArmorHit = null;
      }
    };
    this.unsubArmorHit = cleanup;
    return cleanup;
  }

  private unbindSounds(): void {
    this.unsubShotFiredSfx?.();
    this.unsubShotFiredSfx = null;
    this.unsubMatchSnapshotSfx?.();
    this.unsubMatchSnapshotSfx = null;
    this.gameplaySfx.dispose();
    this.lastSfxSnapshotRef = null;
  }

  bindSounds(): void {
    this.unbindSounds();

    const getSfxContext = () => {
      const st = useAppStore.getState();
      const localRobotId = st.selectedTeam === 'spectator' ? 0 : st.selectedRobotId;
      const openBaseBitmask = this.runtime.session?.getRefereeEngine?.()?.openBaseBitmask;
      return { localRobotId, viewerTeam: st.selectedTeam, openBaseBitmask };
    };

    const initialSnap =
      useAppStore.getState().matchSnapshot ?? this.runtime.session?.getLatestMatchSnapshot?.() ?? null;
    if (initialSnap) {
      this.lastSfxSnapshotRef = initialSnap;
      this.gameplaySfx.handleMatchSnapshot(initialSnap, getSfxContext());
    }

    this.unsubShotFiredSfx =
      this.runtime.session?.subscribeShotFired?.((shot) => {
        const st = useAppStore.getState();
        if (st.screen !== 'arena') return;
        const localRobotId = st.selectedTeam === 'spectator' ? 0 : st.selectedRobotId;
        this.gameplaySfx.handleShotFired(shot, localRobotId);
      }) ?? null;

    this.unsubMatchSnapshotSfx = useAppStore.subscribe((st) => {
      if (st.screen !== 'arena' || !st.matchSnapshot) return;
      if (st.matchSnapshot === this.lastSfxSnapshotRef) return;
      this.lastSfxSnapshotRef = st.matchSnapshot;
      this.gameplaySfx.handleMatchSnapshot(st.matchSnapshot, getSfxContext());
    });
  }
}

import { getArenaCoordinateFrame, type ArenaId, type ExtendedDirectControlInput, type RenderCameraPose } from '@/contracts';
import {
  clamp, crossVec3, DEG_TO_RAD, directionFromYawPitch, normalizeVec3, scaleVec3,
  subVec3, vec3, wrapAngleRad,
} from '../math3d';
import { horizontalMotion, smoothZoom } from './motion';

const BROADCAST = {
  pitch: -36, minPitch: -62, maxPitch: -14, yawGain: 0.7, pitchGain: 0.5,
  zoomStep: 1.4, zoomRate: 8, minZoom: 6, maxZoom: 36,
  panSpeed: 9, panLimit: 0.45, fovDeg: 62, nearM: 0.1, farM: 220,
};
const TOP_DOWN = {
  pitch: -85, minPitch: -89, maxPitch: -40, yawGain: 0.6, pitchGain: 0.4,
  zoomStep: 2.2, zoomRate: 9, minZoom: 5, maxZoom: 48,
  panSpeed: 11, panLimit: 0.65, fovDeg: 54, nearM: 0.2, farM: 240,
};

/** Broadcast controls eye distance. Top-down controls height above the court. */
export class OverviewCamera {
  private readonly settings: typeof BROADCAST;
  private readonly target = vec3();
  private centerX = 0;
  private centerY = 0;
  private yaw = Math.PI * 0.5;
  private pitch: number;
  private zoom: number;
  private defaultZoom: number;
  private smoothedZoom: number | null = null;

  constructor(private readonly mode: 3 | 4) {
    this.settings = mode === 3 ? BROADCAST : TOP_DOWN;
    this.pitch = this.settings.pitch * DEG_TO_RAD;
    this.target.z = mode === 3 ? 0.35 : 0;
    this.zoom = this.defaultZoom = mode === 3 ? 20.5 : 23;
  }

  get zoomM(): number { return this.zoom; }

  configureArena(arenaIdOrSpan: ArenaId | number): void {
    let span: number;
    if (typeof arenaIdOrSpan === 'string') {
      const frame = getArenaCoordinateFrame(arenaIdOrSpan);
      span = Math.max(frame.widthX, frame.depthY);
      this.centerX = frame.centerZUp.x;
      this.centerY = frame.centerZUp.y;
    } else {
      span = arenaIdOrSpan;
      this.centerX = 0;
      this.centerY = 0;
    }
    this.defaultZoom = this.mode === 3 ? clamp(span * 0.74, 6, 34) : clamp(span * 0.84, 5, 42);
    this.reset();
  }

  reset(): void {
    this.target.x = this.centerX;
    this.target.y = this.centerY;
    this.yaw = Math.PI * 0.5;
    this.pitch = this.settings.pitch * DEG_TO_RAD;
    this.zoom = this.defaultZoom;
    this.smoothedZoom = this.zoom;
  }

  applyWheelZoom(notches: number): void {
    const { zoomStep, minZoom, maxZoom } = this.settings;
    this.zoom = clamp(this.zoom - notches * zoomStep, minZoom, maxZoom);
  }

  update(dt: number, input: ExtendedDirectControlInput, arenaId: ArenaId, fovDeg?: number): RenderCameraPose {
    const s = this.settings;
    if (Math.abs(input.gimbalYawDeltaRad) > 1e-6 || Math.abs(input.gimbalPitchDeltaRad) > 1e-6) {
      this.yaw = wrapAngleRad(this.yaw - input.gimbalYawDeltaRad * s.yawGain);
      this.pitch = clamp(this.pitch + input.gimbalPitchDeltaRad * s.pitchGain,
        s.minPitch * DEG_TO_RAD, s.maxPitch * DEG_TO_RAD);
    }
    const forward = this.horizontalForward();
    const right = normalizeVec3(crossVec3(forward, vec3(0, 0, 1)), vec3(1, 0, 0));
    const move = horizontalMotion(forward, right, input);
    this.target.x += move.x * s.panSpeed * dt;
    this.target.y += move.y * s.panSpeed * dt;
    this.zoom = clamp(this.zoom + input.freeFlyUp * s.zoomRate * dt, s.minZoom, s.maxZoom);
    this.smoothedZoom = smoothZoom(this.smoothedZoom, this.zoom, dt);

    const drag = input.topDownPanDeltaPx;
    if (this.mode === 4 && drag) {
      const scale = this.smoothedZoom * 0.0018;
      this.target.x += (-right.x * drag.x + forward.x * drag.y) * scale;
      this.target.y += (-right.y * drag.x + forward.y * drag.y) * scale;
    }
    const { widthX, depthY, centerZUp } = getArenaCoordinateFrame(arenaId);
    this.target.x = clamp(this.target.x, centerZUp.x - widthX * s.panLimit, centerZUp.x + widthX * s.panLimit);
    this.target.y = clamp(this.target.y, centerZUp.y - depthY * s.panLimit, centerZUp.y + depthY * s.panLimit);
    return this.pose(fovDeg);
  }

  private horizontalForward() {
    return normalizeVec3(vec3(Math.cos(this.yaw), Math.sin(this.yaw), 0), vec3(0, 1, 0));
  }

  pose(fovDeg?: number): RenderCameraPose {
    const forward = directionFromYawPitch(this.yaw, this.pitch);
    const zoom = this.smoothedZoom ?? this.zoom;
    const distance = this.mode === 3 ? zoom : zoom / Math.max(0.25, -forward.z);
    const eye = subVec3(this.target, scaleVec3(forward, distance));
    if (this.mode === 3 && eye.z < 2.2) eye.z = 2.2;
    return {
      position: eye,
      target: { ...this.target },
      // Top-down keeps the screen vertical axis aligned with horizontal yaw, even near -90°.
      up: this.mode === 3 ? vec3(0, 0, 1) : this.horizontalForward(),
      fovDeg: fovDeg ?? this.settings.fovDeg,
      nearM: this.settings.nearM,
      farM: this.settings.farM,
    };
  }
}

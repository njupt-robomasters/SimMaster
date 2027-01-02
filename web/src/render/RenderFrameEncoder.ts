import type { RenderCameraPose, RenderFrameState, RenderProjectileState, RenderPropState, Vec3Tuple } from '@/contracts';

const MAX_CONTINUOUS_STEP_MS = 60_000;
const EPOCH_MS_THRESHOLD = 1e11;

/**
 * Isolates render animation and shader clocks from non-monotonic or epoch-domain jumps
 * (e.g., an accidental Unix `Date.now()` value mixed into a zero-based simulation clock).
 */
export class MonotonicFrameClock {
  private lastRawMs: number | null = null;
  private outputMs = 0;

  reset(): void {
    this.lastRawMs = null;
    this.outputMs = 0;
  }

  normalize(rawMs: number): number {
    if (!Number.isFinite(rawMs)) return this.outputMs;
    if (this.lastRawMs === null) {
      if (rawMs > EPOCH_MS_THRESHOLD) {
        this.outputMs = 0;
        return 0;
      }
      this.lastRawMs = rawMs;
      this.outputMs = Math.max(0, rawMs);
      return this.outputMs;
    }

    const delta = rawMs - this.lastRawMs;
    if (delta >= 0 && delta <= MAX_CONTINUOUS_STEP_MS) {
      this.lastRawMs = rawMs;
      this.outputMs += delta;
      return this.outputMs;
    }

    // Ignore rogue Unix-epoch spikes and backward jumps without corrupting our simulation baseline;
    // only re-anchor on large non-epoch forward resets without regressing outputMs.
    if (delta > MAX_CONTINUOUS_STEP_MS && rawMs <= EPOCH_MS_THRESHOLD) {
      this.lastRawMs = rawMs;
    }
    return this.outputMs;
  }
}

export const RENDER_FRAME_MAGIC = 0x32465253; // SRF2 little-endian
export const MAX_RENDER_FRAME_BYTES = 1024 * 1024;

/** Keep the idle menu's energy mechanism dark without touching live props.
 * Shared by both Three.js (WebGPU/WebGL2) and native RenderShmBackend (SRF2). */
export function normalizeRenderPropState(frame: RenderFrameState): RenderPropState {
  const isMenuOrbitIdle =
    frame.robots.length === 0 &&
    frame.projectiles.length === 0 &&
    !frame.industrialCamera &&
    frame.cameraMode === 3 &&
    frame.menuOrbit === true;
  if (!isMenuOrbitIdle) {
    return frame.props;
  }
  return {
    ...frame.props,
    powerRuneTeam: 'none',
    powerRuneLitMask: 0,
    powerRuneLockedMask: 0,
    redCoreStage: 0,
    blueCoreStage: 0,
  };
}

function arrayEqual(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface CachedTeamProps {
  baseHp: number;
  baseOpening: number;
  baseOffsetMm: number | undefined;
  stationDoor: number;
  outpostHp: number;
  outpostAngle: number;
  outpostOwner: string;
  outpostSpinning: boolean | undefined;
  outpostSpeed: number | undefined;
  runeStage: number | undefined;
  runeLit: number | undefined;
  runeLocked: number | undefined;
  runeProgress: number | undefined;
  runeLarge: boolean | undefined;
  coreStage: number | undefined;
  coreLevel: number | undefined;
  coreTarget: number | undefined;
  coreTurn: number | undefined;
  jShoulder: number | undefined;
  jElbow: number | undefined;
  jWrist: number | undefined;
  jYaw: number | undefined;
  jSpin: number | undefined;
  jLift: number | undefined;
  jPitch: number | undefined;
  jRoll: number | undefined;
  corePose: number[] | undefined;
  coreColor: number[] | undefined;
}

interface CachedPropSnapshot {
  runeAngle: number;
  runeDirection: number | undefined;
  runeLarge: boolean | undefined;
  runeTeam: string;
  runeLit: number;
  runeLocked: number;
  runeProgress: number | undefined;
  red: CachedTeamProps;
  blue: CachedTeamProps;
}

function captureTeamProps(p: RenderPropState, t: 'red' | 'blue'): CachedTeamProps {
  const joints = p[`${t}CoreJoints`];
  const pose = p[`${t}CorePose`];
  const color = p[`${t}CoreColor`];
  return {
    baseHp: p[`${t}BaseHp`],
    baseOpening: p[`${t}BaseOpening`],
    baseOffsetMm: p[`${t}BaseCrownOffsetMm`],
    stationDoor: t === 'red' ? p.stationDoorOpenRed : p.stationDoorOpenBlue,
    outpostHp: p[`${t}OutpostHp`],
    outpostAngle: p[`${t}OutpostAngleRad`],
    outpostOwner: p[`${t}OutpostOwner`],
    outpostSpinning: p[`${t}OutpostSpinning`],
    outpostSpeed: p[`${t}OutpostAngularSpeedRadS`],
    runeStage: p[`${t}PowerRuneStage`],
    runeLit: p[`${t}PowerRuneLitMask`],
    runeLocked: p[`${t}PowerRuneLockedMask`],
    runeProgress: p[`${t}PowerRuneProgress`],
    runeLarge: p[`${t}PowerRuneLargeMode`],
    coreStage: p[`${t}CoreStage`],
    coreLevel: p[`${t}CoreLevel`],
    coreTarget: p[`${t}CoreTargetDeg`],
    coreTurn: p[`${t}CoreTurnDeg`],
    jShoulder: joints?.shoulder,
    jElbow: joints?.elbow,
    jWrist: joints?.wrist,
    jYaw: joints?.yaw,
    jSpin: joints?.spin,
    jLift: joints?.lift,
    jPitch: joints?.pitch,
    jRoll: joints?.roll,
    corePose: pose ? Array.from(pose) : undefined,
    coreColor: color ? Array.from(color) : undefined,
  };
}

function teamPropsEqual(c: CachedTeamProps, p: RenderPropState, t: 'red' | 'blue'): boolean {
  const joints = p[`${t}CoreJoints`];
  return (
    c.baseHp === p[`${t}BaseHp`] &&
    c.baseOpening === p[`${t}BaseOpening`] &&
    c.baseOffsetMm === p[`${t}BaseCrownOffsetMm`] &&
    c.stationDoor === (t === 'red' ? p.stationDoorOpenRed : p.stationDoorOpenBlue) &&
    c.outpostHp === p[`${t}OutpostHp`] &&
    c.outpostAngle === p[`${t}OutpostAngleRad`] &&
    c.outpostOwner === p[`${t}OutpostOwner`] &&
    c.outpostSpinning === p[`${t}OutpostSpinning`] &&
    c.outpostSpeed === p[`${t}OutpostAngularSpeedRadS`] &&
    c.runeStage === p[`${t}PowerRuneStage`] &&
    c.runeLit === p[`${t}PowerRuneLitMask`] &&
    c.runeLocked === p[`${t}PowerRuneLockedMask`] &&
    c.runeProgress === p[`${t}PowerRuneProgress`] &&
    c.runeLarge === p[`${t}PowerRuneLargeMode`] &&
    c.coreStage === p[`${t}CoreStage`] &&
    c.coreLevel === p[`${t}CoreLevel`] &&
    c.coreTarget === p[`${t}CoreTargetDeg`] &&
    c.coreTurn === p[`${t}CoreTurnDeg`] &&
    c.jShoulder === joints?.shoulder &&
    c.jElbow === joints?.elbow &&
    c.jWrist === joints?.wrist &&
    c.jYaw === joints?.yaw &&
    c.jSpin === joints?.spin &&
    c.jLift === joints?.lift &&
    c.jPitch === joints?.pitch &&
    c.jRoll === joints?.roll &&
    arrayEqual(c.corePose, p[`${t}CorePose`]) &&
    arrayEqual(c.coreColor, p[`${t}CoreColor`])
  );
}

function captureProps(p: RenderPropState): CachedPropSnapshot {
  return {
    runeAngle: p.powerRuneAngleRad,
    runeDirection: p.powerRuneDirection,
    runeLarge: p.powerRuneLargeMode,
    runeTeam: p.powerRuneTeam,
    runeLit: p.powerRuneLitMask,
    runeLocked: p.powerRuneLockedMask,
    runeProgress: p.powerRuneProgress,
    red: captureTeamProps(p, 'red'),
    blue: captureTeamProps(p, 'blue'),
  };
}

function propsMatchCached(c: CachedPropSnapshot, p: RenderPropState): boolean {
  return (
    c.runeAngle === p.powerRuneAngleRad &&
    c.runeDirection === p.powerRuneDirection &&
    c.runeLarge === p.powerRuneLargeMode &&
    c.runeTeam === p.powerRuneTeam &&
    c.runeLit === p.powerRuneLitMask &&
    c.runeLocked === p.powerRuneLockedMask &&
    c.runeProgress === p.powerRuneProgress &&
    teamPropsEqual(c.red, p, 'red') &&
    teamPropsEqual(c.blue, p, 'blue')
  );
}

type PropStateWithRevision = RenderPropState & { revision?: number };

function propSnapshot(p: RenderPropState) {
  const result: Record<string, unknown> = {
    authoritative: true, runeAngle: p.powerRuneAngleRad,
    runeDirection: p.powerRuneDirection ?? 0, runeLarge: p.powerRuneLargeMode ?? false,
  };
  for (const t of ['red', 'blue'] as const) {
    const joints = p[`${t}CoreJoints`] ?? {};
    const speed = p[`${t}OutpostAngularSpeedRadS`] ?? 0;
    const spin = p[`${t}OutpostSpinning`] ?? (speed !== 0);
    const perTeam = p[`${t}PowerRuneStage`] != null || p[`${t}PowerRuneLitMask`] != null ||
      p[`${t}PowerRuneLockedMask`] != null;
    const enabled = perTeam || t === p.powerRuneTeam;
    const lit = perTeam ? p[`${t}PowerRuneLitMask`] ?? 0 : enabled ? p.powerRuneLitMask : 0;
    const locked = perTeam ? p[`${t}PowerRuneLockedMask`] ?? 0 : enabled ? p.powerRuneLockedMask : 0;
    Object.assign(result, {
      [`${t}BaseHp`]: p[`${t}BaseHp`],
      [`${t}BaseOpening`]: p[`${t}BaseOpening`],
      [`${t}BaseOffsetMm`]: p[`${t}BaseCrownOffsetMm`] ?? 0,
      [`${t}StationDoor`]: t === 'red' ? p.stationDoorOpenRed : p.stationDoorOpenBlue,
      [`${t}OutpostHp`]: p[`${t}OutpostHp`],
      [`${t}OutpostAngle`]: p[`${t}OutpostAngleRad`],
      [`${t}OutpostColor`]: Number(p[`${t}OutpostOwner`] === 'blue'),
      [`${t}OutpostSpin`]: !spin ? 0 : speed < 0 ? 1 : 2,
      [`${t}OutpostAngularSpeed`]: speed,
      [`${t}RuneStage`]: locked === 31 ? 2 : (p[`${t}PowerRuneStage`] || Number(Boolean(lit | locked))),
      [`${t}RuneMask`]: lit, [`${t}RuneCompleted`]: locked,
      [`${t}RuneGroups`]: enabled ? p[`${t}PowerRuneProgress`] ?? p.powerRuneProgress ?? 0 : 0,
      [`${t}RuneLarge`]: enabled && (p[`${t}PowerRuneLargeMode`] ?? p.powerRuneLargeMode ?? false),
      [`${t}CoreStage`]: p[`${t}CoreStage`] ?? 0,
      [`${t}CoreLevel`]: p[`${t}CoreLevel`] ?? 0,
      [`${t}CoreTarget`]: p[`${t}CoreTargetDeg`] ?? 45,
      [`${t}CoreJointDegrees`]: [p[`${t}CoreTurnDeg`] ?? 0, joints.shoulder ?? 0, joints.elbow ?? 0,
        joints.wrist ?? 0, joints.yaw ?? 0, joints.spin ?? 0],
      [`${t}CoreTracks`]: [joints.lift ?? 0, joints.pitch ?? 0, joints.roll ?? 0],
      [`${t}CorePose`]: p[`${t}CorePose`], [`${t}CoreColor`]: p[`${t}CoreColor`],
    });
  }
  return JSON.stringify(result);
}

/** WebSocket.send copies the supplied view synchronously. One scratch buffer per session. */
export class RenderFrameEncoder {
  private readonly bytes = new Uint8Array(MAX_RENDER_FRAME_BYTES);
  private readonly view = new DataView(this.bytes.buffer);
  private readonly utf8 = new TextEncoder();
  private readonly resting: Array<Pick<RenderProjectileState, 'position' | 'luminous' | 'caliberMm'>> = [];
  private readonly frameClock = new MonotonicFrameClock();
  private previousProps = '';
  private cachedProps: CachedPropSnapshot | null = null;
  private lastPropsRef: PropStateWithRevision | null = null;
  private lastPropsRevision: number | undefined = undefined;
  private cursor = 0;

  reset(): void {
    this.resting.length = 0;
    this.frameClock.reset();
    this.previousProps = '';
    this.cachedProps = null;
    this.lastPropsRef = null;
    this.lastPropsRevision = undefined;
  }

  private u8(n: number) { this.view.setUint8(this.cursor++, n); }
  private u16(n: number) { this.view.setUint16(this.cursor, n, true); this.cursor += 2; }
  private u32(n: number) { this.view.setUint32(this.cursor, n, true); this.cursor += 4; }
  private f(n: number) { this.view.setFloat32(this.cursor, n, true); this.cursor += 4; }
  private xyz(v: Vec3Tuple) { this.f(v.x); this.f(v.y); this.f(v.z); }

  private string(s: string) {
    const encoded = this.utf8.encodeInto(s, this.bytes.subarray(this.cursor + 2));
    if (encoded.read !== s.length || encoded.written > 65535) throw new RangeError('Render string too long');
    this.u16(encoded.written);
    this.cursor += encoded.written;
  }

  private camera(c: RenderCameraPose) {
    this.xyz(c.position); this.xyz(c.target); this.xyz(c.up);
    this.f(c.fovDeg); this.f(c.nearM); this.f(c.farM);
  }

  /** Only encode immediately before a successful send. Deltas depend on ordered delivery. */
  encode(frame: RenderFrameState, epoch: number, cameraSeq: number): Uint8Array {
    try {
      return this.encodeFrame(frame, epoch, cameraSeq);
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  private encodeFrame(frame: RenderFrameState, epoch: number, cameraSeq: number): Uint8Array {
    if (frame.robots.length > 64) throw new RangeError('Render robot capacity exceeded');
    this.cursor = 0;
    this.u32(RENDER_FRAME_MAGIC);
    this.u32(epoch);
    this.u32(cameraSeq);
    this.u8(frame.cameraMode);
    this.u8(Number(Boolean(frame.industrialCamera)));
    this.u16(frame.robots.length);
    this.view.setFloat64(this.cursor, this.frameClock.normalize(frame.timestampMs), true);
    this.cursor += 8;
    this.camera(frame.mainCamera);
    if (frame.industrialCamera) this.camera(frame.industrialCamera);
    for (const r of frame.robots) {
      this.u16(r.robotId);
      const viewed = frame.viewedRobotId === undefined ? r.isLocalPlayer : frame.viewedRobotId === r.robotId;
      this.u8((r.team === 'blue' ? 1 : 0) | (r.isLocalPlayer ? 2 : 0) | (r.isAlive ? 4 : 0) |
        (viewed ? 8 : 0) | (r.isHeatLocked ? 16 : 0));
      this.u8(r.armorNumber); this.u8(r.ledState);
      this.string(r.profileId);
      this.xyz(r.position); this.xyz(r.orientation); this.f(r.orientation.w);
      this.f(r.hp); this.f(r.maxHp); this.f(r.hpRatio); this.f(r.respawnProgress);
      this.f(r.heatRatio);
      this.f(r.gimbalYawRad); this.f(r.gimbalPitchRad);
      const jointCountOffset = this.cursor++;
      let jointCount = 0;
      const joints = r.joints;
      for (const name in joints) {
        if (!Object.prototype.hasOwnProperty.call(joints, name)) continue;
        if (++jointCount > 128) throw new RangeError('Render joint capacity exceeded');
        this.string(name);
        this.f(joints[name]);
      }
      this.view.setUint8(jointCountOffset, jointCount);
    }
    const counts = this.cursor;
    this.cursor += 4;
    let restingCount = 0;
    let changes = 0;
    for (const shot of frame.projectiles) {
      const slot = shot.isResting ? restingCount++ : 0xffff;
      const { position, luminous, caliberMm: caliber } = shot;
      if (shot.isResting) {
        const prior = this.resting[slot];
        if (prior && prior.caliberMm === caliber && prior.luminous === luminous &&
            prior.position.x === position.x && prior.position.y === position.y && prior.position.z === position.z) continue;
        this.resting[slot] = { position: { ...position }, caliberMm: caliber, luminous };
      }
      // SRF2 preserves velocity. Each native camera clips its own shutter to simulated flight.
      const flightMs = shot.isResting ? 0 : Math.min(50, Math.round(shot.ageSeconds * 1000));
      this.u16(slot); this.u8(caliber); this.u8((flightMs << 1) | Number(luminous));
      this.xyz(position);
      if (!shot.isResting) this.xyz(shot.velocity);
      ++changes;
    }
    if (restingCount > 1500 || changes > 8192) throw new RangeError('Render projectile capacity exceeded');
    this.resting.length = restingCount;
    this.view.setUint16(counts, restingCount, true);
    this.view.setUint16(counts + 2, changes, true);
    const effectiveProps = normalizeRenderPropState(frame) as PropStateWithRevision;
    const rev = effectiveProps.revision;
    if (
      this.cachedProps !== null &&
      ((rev !== undefined && rev === this.lastPropsRevision && effectiveProps === this.lastPropsRef) ||
        propsMatchCached(this.cachedProps, effectiveProps))
    ) {
      this.u16(0);
    } else {
      const props = propSnapshot(effectiveProps);
      this.string(props === this.previousProps ? '' : props);
      this.previousProps = props;
      this.cachedProps = captureProps(effectiveProps);
      this.lastPropsRef = effectiveProps;
      this.lastPropsRevision = rev;
    }
    return this.bytes.subarray(0, this.cursor);
  }
}

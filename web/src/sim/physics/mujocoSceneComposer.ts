import type { MainModule, MjModel } from 'mujoco-js';
import type { RenderPropState, Vec3Tuple } from '@/contracts';
import type { RobotManifest } from '../types';
import { clamp, DEG_TO_RAD } from '../math3d';
import {
  MJ_OBJ_ACTUATOR,
  MJ_OBJ_BODY,
  MJ_OBJ_JOINT,
  MJ_OBJ_TENDON,
  type FoldBinding,
  type JointMapping,
  type LegBinding,
  type PropJointBinding,
  type RobotJointSlice,
  type RobotModelBindings,
  type WheelBinding,
  type WorkerLoadSceneRequest,
} from './mujocoWorkerTypes';

export function composeCombinedSceneXml(req: WorkerLoadSceneRequest, sceneDir: string): string {
  const arenaAssets = extractInnerTag(req.arenaXml, 'asset');
  const arenaWorld = extractInnerTag(req.arenaXml, 'worldbody');
  const propsAssets = req.propsXml ? extractInnerTag(req.propsXml, 'asset') : '';
  const propsWorld = req.propsXml ? extractInnerTag(req.propsXml, 'worldbody') : '';
  const robotAssets = prefixRobotMeshPaths(extractInnerTag(req.robotXml, 'asset'), sceneDir);
  const robotWorld = applySpawnToBaseBody(
    extractInnerTag(req.robotXml, 'worldbody'),
    req.spawnPosition,
    req.spawnYawRad,
  );
  const rawTendon = extractInnerTag(req.robotXml, 'tendon');
  const robotTendon = rawTendon ? zeroDirectDriveLegTendonsXml(rawTendon, req.robotManifest) : '';
  const robotEquality = extractInnerTag(req.robotXml, 'equality');
  const robotActuator = extractInnerTag(req.robotXml, 'actuator');
  const robotContact = extractInnerTag(req.robotXml, 'contact');

  return `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="simmaster_web_scene">
  <compiler angle="radian" autolimits="true" />
  <option timestep="0.0025" gravity="0 0 -9.81" integrator="implicitfast" solver="Newton" iterations="36">
    <flag multiccd="disable" />
  </option>
  <size nconmax="512" njmax="2048" />
  <asset>
    ${arenaAssets}
    ${propsAssets}
    ${robotAssets}
  </asset>
  <worldbody>
    ${arenaWorld}
    ${propsWorld}
    ${robotWorld}
  </worldbody>
  ${robotContact ? `<contact>${robotContact}</contact>` : ''}
  ${robotTendon ? `<tendon>${robotTendon}</tendon>` : ''}
  ${robotEquality ? `<equality>${robotEquality}</equality>` : ''}
  ${robotActuator ? `<actuator>${robotActuator}</actuator>` : ''}
</mujoco>`;
}

/** Stages arena, props, robot XMLs, collision meshes, and composed scene XML in isolated MEMFS dir. */
export function writeSceneToMemfs(
  fs: MainModule['FS'],
  req: WorkerLoadSceneRequest,
  sceneDir: string,
): string {
  ensureDir(fs, `${sceneDir}/arena`);
  ensureDir(fs, `${sceneDir}/robot/collision`);

  fs.writeFile(`${sceneDir}/arena/arena.xml`, req.arenaXml);
  if (req.propsXml) {
    fs.writeFile(`${sceneDir}/arena/props.xml`, req.propsXml);
  }
  fs.writeFile(`${sceneDir}/robot/robot.xml`, req.robotXml);

  for (const mesh of req.collisionMeshes) {
    const cleanRel = mesh.relativePath.replace(/^\/+/, '');
    const fullPath = `${sceneDir}/robot/${cleanRel}`;
    const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
    ensureDir(fs, parentDir);
    fs.writeFile(fullPath, new Uint8Array(mesh.bytes));
  }

  const sceneXml = composeCombinedSceneXml(req, sceneDir);
  const sceneXmlPath = `${sceneDir}/scene.xml`;
  fs.writeFile(sceneXmlPath, sceneXml);
  return sceneXmlPath;
}

export function ensureDir(fs: MainModule['FS'], dirPath: string): void {
  const parts = dirPath.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    if (!fs.analyzePath(cur, false).exists) {
      fs.mkdir(cur);
    }
  }
}

export function removeDirRecursive(fs: MainModule['FS'], dirPath: string): void {
  try {
    if (!fs.analyzePath(dirPath, false).exists) return;
    const entries: string[] = fs.readdir(dirPath);
    for (const entry of entries) {
      if (entry === '.' || entry === '..') continue;
      const child = `${dirPath}/${entry}`;
      try {
        const stat = fs.stat(child, false);
        if (fs.isDir(stat.mode)) {
          removeDirRecursive(fs, child);
        } else {
          fs.unlink(child);
        }
      } catch {
        // ignore single-entry cleanup errors
      }
    }
    fs.rmdir(dirPath);
  } catch {
    // ignore cleanup errors
  }
}

export function bindRobotModelMetadata(
  mj: MainModule,
  model: MjModel,
  manifest: RobotManifest,
): RobotModelBindings {
  const baseBodyId = mj.mj_name2id(model, MJ_OBJ_BODY, 'base_link');
  const rootJointId = mj.mj_name2id(model, MJ_OBJ_JOINT, 'root_free');
  const rootQposAdr = rootJointId >= 0 ? model.jnt_qposadr[rootJointId] : 0;
  const rootDofAdr = rootJointId >= 0 ? model.jnt_dofadr[rootJointId] : 0;

  const ownedBodyIds = new Set<number>();
  const bodyRoot = model.body_rootid;
  const bodyMass = model.body_mass;
  let massSum = 0;
  for (let bid = 1; bid < model.nbody; bid++) {
    if (bid === baseBodyId || (bodyRoot && bodyRoot[bid] === baseBodyId)) {
      ownedBodyIds.add(bid);
      if (bodyMass) massSum += bodyMass[bid] ?? 0;
    }
  }

  const freeJointRootBodies = new Set<number>();
  for (let j = 0; j < model.njnt; j++) {
    if (model.jnt_type && model.jnt_type[j] === 0) {
      const jb = model.jnt_bodyid[j];
      freeJointRootBodies.add(bodyRoot ? (bodyRoot[jb] ?? jb) : jb);
    }
  }
  const propBodyIds = new Set<number>();
  for (let bid = 1; bid < model.nbody; bid++) {
    if (ownedBodyIds.has(bid)) continue;
    const rootBid = bodyRoot ? (bodyRoot[bid] ?? bid) : bid;
    if (freeJointRootBodies.has(rootBid)) continue;
    propBodyIds.add(bid);
  }
  const totalMassKg = Math.max(10.0, massSum);
  const yawInertiaKgM2 = Math.max(0.15, model.dof_M0?.[rootDofAdr + 5] || 0.65);

  const actByJoint = new Map<number, number>();
  const allRobotActIds: number[] = [];
  for (let a = 0; a < model.nu; a++) {
    const jId = model.actuator_trnid[a * 2];
    if (jId >= 0) {
      if (!actByJoint.has(jId)) actByJoint.set(jId, a);
      if (ownedBodyIds.has(model.jnt_bodyid[jId])) {
        allRobotActIds.push(a);
      }
    }
  }

  const robotJointSlices: RobotJointSlice[] = [];
  const robotQposIndices: number[] = [];
  const robotDofIndices: number[] = [];
  const propJoints: PropJointBinding[] = [];

  for (let j = 0; j < model.njnt; j++) {
    const jBody = model.jnt_bodyid[j];
    const qAdr = model.jnt_qposadr[j];
    const dAdr = model.jnt_dofadr[j];
    const nextQAdr = j + 1 < model.njnt ? model.jnt_qposadr[j + 1] : model.nq;
    const nextDAdr = j + 1 < model.njnt ? model.jnt_dofadr[j + 1] : model.nv;
    const qLen = Math.max(1, nextQAdr - qAdr);
    const dLen = Math.max(1, nextDAdr - dAdr);

    if (ownedBodyIds.has(jBody)) {
      robotJointSlices.push({ qposAdr: qAdr, qposLen: qLen, dofAdr: dAdr, dofLen: dLen });
      for (let k = 0; k < qLen; k++) robotQposIndices.push(qAdr + k);
      for (let k = 0; k < dLen; k++) robotDofIndices.push(dAdr + k);
    } else {
      const name = readJointName(model, j);
      propJoints.push(classifyPropJoint(model, j, name, qAdr, dAdr));
    }
  }

  const jointMappings: JointMapping[] = [];
  for (const jName of manifest.syncJoints) {
    const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
    if (jId < 0) continue;
    const directAct = mj.mj_name2id(model, MJ_OBJ_ACTUATOR, jName);
    jointMappings.push({
      name: jName,
      jntId: jId,
      qposAdr: model.jnt_qposadr[jId],
      dofAdr: model.jnt_dofadr[jId],
      actuatorId: directAct >= 0 ? directAct : (actByJoint.get(jId) ?? -1),
    });
  }

  const yawJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalYaw.joint);
  const pitchJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalPitch.joint);
  const gimbalYawQposAdr = yawJId >= 0 ? model.jnt_qposadr[yawJId] : -1;
  const gimbalYawDofAdr = yawJId >= 0 ? model.jnt_dofadr[yawJId] : -1;
  const gimbalYawActId = yawJId >= 0 ? (actByJoint.get(yawJId) ?? -1) : -1;
  const gimbalPitchQposAdr = pitchJId >= 0 ? model.jnt_qposadr[pitchJId] : -1;
  const gimbalPitchDofAdr = pitchJId >= 0 ? model.jnt_dofadr[pitchJId] : -1;
  const gimbalPitchActId = pitchJId >= 0 ? (actByJoint.get(pitchJId) ?? -1) : -1;
  const pitchBodyId = pitchJId >= 0 ? model.jnt_bodyid[pitchJId] : -1;

  // Bind symmetric five-bar leg transmissions and zero passive tendons in direct-drive mode
  const legs: LegBinding[] = [];
  for (const trans of Object.values(manifest.transmissions ?? {})) {
    if (trans.type !== 'symmetric_five_bar') continue;
    const [hipName, kneeName] = trans.joints;
    const hipJId = mj.mj_name2id(model, MJ_OBJ_JOINT, hipName);
    const kneeJId = mj.mj_name2id(model, MJ_OBJ_JOINT, kneeName);
    let tendonId = -1;
    if (trans.tendon) {
      tendonId = mj.mj_name2id(model, MJ_OBJ_TENDON, trans.tendon);
      if (tendonId >= 0) {
        if (model.tendon_stiffness) model.tendon_stiffness[tendonId] = 0;
        if (model.tendon_damping) model.tendon_damping[tendonId] = 0;
      }
    }
    if (hipJId >= 0 && kneeJId >= 0) {
      legs.push({
        hipQposAdr: model.jnt_qposadr[hipJId],
        hipDofAdr: model.jnt_dofadr[hipJId],
        hipActId: actByJoint.get(hipJId) ?? -1,
        kneeQposAdr: model.jnt_qposadr[kneeJId],
        kneeDofAdr: model.jnt_dofadr[kneeJId],
        kneeActId: actByJoint.get(kneeJId) ?? -1,
        tendonId,
      });
    }
  }

  let foldBinding: FoldBinding | null = null;
  if (manifest.kinematics.fold) {
    const f = manifest.kinematics.fold;
    const smallYawId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.smallYawJoint);
    const foldPitchId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.pitchJoint);
    const followerId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.followerJoint);
    if (smallYawId >= 0 && foldPitchId >= 0) {
      const foldDofs: number[] = [model.jnt_dofadr[smallYawId], model.jnt_dofadr[foldPitchId]];
      if (followerId >= 0) foldDofs.push(model.jnt_dofadr[followerId]);
      if (gimbalPitchDofAdr >= 0) foldDofs.push(gimbalPitchDofAdr);
      if (gimbalYawDofAdr >= 0) foldDofs.push(gimbalYawDofAdr);
      foldBinding = {
        geometry: f,
        smallYawQpos: model.jnt_qposadr[smallYawId],
        foldPitchQpos: model.jnt_qposadr[foldPitchId],
        followerQpos: followerId >= 0 ? model.jnt_qposadr[followerId] : -1,
        foldDofs,
      };
    }
  }

  const wheels: WheelBinding[] = [];
  const wheelBodySet = new Set<number>();
  const bodyParent = model.body_parentid;
  const bodyPos = model.body_pos;
  const jntAxis = model.jnt_axis;

  for (const wName of manifest.kinematics.wheelJoints) {
    const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, wName);
    if (jId < 0) continue;
    const body = model.jnt_bodyid[jId];
    wheelBodySet.add(body);
    let x = 0;
    let y = 0;
    for (let anc = body; anc > baseBodyId && anc > 0; anc = bodyParent[anc]) {
      x += bodyPos[3 * anc] ?? 0;
      y += bodyPos[3 * anc + 1] ?? 0;
    }
    const axisX = jntAxis[3 * jId] ?? 0;
    const axisY = jntAxis[3 * jId + 1] ?? 1;
    wheels.push({
      actId: actByJoint.get(jId) ?? -1,
      dofAdr: model.jnt_dofadr[jId],
      bodyId: body,
      x: axisY,
      y: -axisX,
      rotation: -y * axisY - x * axisX,
    });
  }

  let hasRollerContacts = false;
  for (const bid of ownedBodyIds) {
    if (wheelBodySet.has(bodyParent[bid])) {
      hasRollerContacts = true;
      break;
    }
  }

  return {
    baseBodyId,
    pitchBodyId,
    rootQposAdr,
    rootDofAdr,
    totalMassKg,
    yawInertiaKgM2,
    ownedBodyIds,
    propBodyIds,
    robotJointSlices,
    robotQposIndices,
    robotDofIndices,
    jointMappings,
    allRobotActIds,
    legs,
    wheels,
    hasRollerContacts,
    propJoints,
    gimbalYawQposAdr,
    gimbalYawDofAdr,
    gimbalYawActId,
    gimbalPitchQposAdr,
    gimbalPitchDofAdr,
    gimbalPitchActId,
    foldBinding,
  };
}

export function updatePropTargets(propJoints: PropJointBinding[], props: RenderPropState): void {
  for (const pj of propJoints) {
    let val = 0;
    const coreJoints = pj.side === 0 ? props.redCoreJoints : props.blueCoreJoints;
    switch (pj.channel) {
      case 'energy':
        val = props.powerRuneAngleRad;
        break;
      case 'outpost':
        val = pj.side === 0 ? props.redOutpostAngleRad : props.blueOutpostAngleRad;
        break;
      case 'base':
        val = clamp(pj.side === 0 ? props.redBaseOpening : props.blueBaseOpening, 0, 1);
        break;
      case 'door':
        val = clamp(pj.side === 0 ? props.stationDoorOpenRed : props.stationDoorOpenBlue, 0, 1);
        break;
      case 'crown':
        val =
          ((pj.side === 0 ? props.redBaseCrownOffsetMm : props.blueBaseCrownOffsetMm) ?? 0) * 0.001;
        break;
      case 'core_turn':
        val = ((pj.side === 0 ? props.redCoreTurnDeg : props.blueCoreTurnDeg) ?? 0) * DEG_TO_RAD;
        break;
      case 'core_shoulder':
        val = (coreJoints?.shoulder ?? 0) * DEG_TO_RAD;
        break;
      case 'core_elbow':
        val = (coreJoints?.elbow ?? 0) * DEG_TO_RAD;
        break;
      case 'core_wrist':
        val = (coreJoints?.wrist ?? 0) * DEG_TO_RAD;
        break;
      case 'core_yaw':
        val = (coreJoints?.yaw ?? 0) * DEG_TO_RAD;
        break;
      case 'core_spin':
        val = (coreJoints?.spin ?? 0) * DEG_TO_RAD;
        break;
      case 'core_roll':
        val = (coreJoints?.roll ?? 0) * DEG_TO_RAD;
        break;
      case 'core_lift':
        val = (coreJoints?.lift ?? 0) * 0.001;
        break;
      case 'core_pitch':
        val = -(coreJoints?.pitch ?? 0) * DEG_TO_RAD;
        break;
      default:
        continue;
    }
    if (Number.isFinite(val)) {
      let target = pj.offset + pj.scale * val;
      if (pj.minTarget !== undefined && pj.maxTarget !== undefined) {
        target = clamp(target, pj.minTarget, pj.maxTarget);
      }
      pj.target = target;
    }
  }
}

export function restorePropJoints(
  propJoints: readonly PropJointBinding[],
  qpos: Float64Array,
  qvel: Float64Array,
): void {
  for (const pj of propJoints) {
    qpos[pj.qposAdr] = pj.target;
    qvel[pj.dofAdr] = 0;
  }
}

function extractInnerTag(xml: string, tag: string): string {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const chunks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    chunks.push(match[1]);
  }
  return chunks.join('\n');
}

function prefixRobotMeshPaths(robotAssetInner: string, sceneDir: string): string {
  return robotAssetInner.replace(/file="([^"]+)"/g, (_m, relPath: string) => {
    const clean = relPath.replace(/^\/+/, '');
    return `file="${sceneDir}/robot/${clean}"`;
  });
}

function zeroDirectDriveLegTendonsXml(robotTendonInner: string, manifest: RobotManifest): string {
  const legTendons = new Set<string>();
  for (const t of Object.values(manifest.transmissions ?? {})) {
    if (t.tendon) legTendons.add(t.tendon);
  }
  if (legTendons.size === 0) return robotTendonInner;
  return robotTendonInner.replace(/<spatial\b([^>]*)>/gi, (full, attrs: string) => {
    const nameMatch = /name="([^"]+)"/.exec(attrs);
    if (!nameMatch || !legTendons.has(nameMatch[1])) return full;
    const zeroed = attrs
      .replace(/\bstiffness="[^"]*"/gi, 'stiffness="0"')
      .replace(/\bdamping="[^"]*"/gi, 'damping="0"');
    return `<spatial${zeroed}>`;
  });
}

function applySpawnToBaseBody(robotWorldInner: string, spawn: Vec3Tuple, yawRad: number): string {
  const halfYaw = yawRad * 0.5;
  const qw = Math.cos(halfYaw).toFixed(6);
  const qz = Math.sin(halfYaw).toFixed(6);
  const posStr = `${spawn.x.toFixed(5)} ${spawn.y.toFixed(5)} ${spawn.z.toFixed(5)}`;
  const quatStr = `${qw} 0 0 ${qz}`;

  return robotWorldInner.replace(/<body\s+name="base_link"([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\spos="[^"]*"/g, '').replace(/\squat="[^"]*"/g, '');
    return `<body name="base_link" pos="${posStr}" quat="${quatStr}"${cleaned}>`;
  });
}

function readJointName(model: MjModel, jntId: number): string {
  try {
    const adr = model.name_jntadr?.[jntId];
    const names = model.names;
    if (adr === undefined || !names) return `jnt_${jntId}`;
    let out = '';
    for (let i = adr; i < names.length; i++) {
      const ch = names[i];
      if (ch === 0) break;
      out += String.fromCharCode(ch);
    }
    return out || `jnt_${jntId}`;
  } catch {
    return `jnt_${jntId}`;
  }
}

function classifyPropJoint(
  model: MjModel,
  jntId: number,
  name: string,
  qposAdr: number,
  dofAdr: number,
): PropJointBinding {
  const side: 0 | 1 = name.includes('_blue_') ? 1 : 0;
  const rangeLow = model.jnt_range ? (model.jnt_range[2 * jntId] ?? 0) : 0;
  const rangeHigh = model.jnt_range ? (model.jnt_range[2 * jntId + 1] ?? 0) : 0;

  if (name === 'energy_rotor') {
    return { name, qposAdr, dofAdr, channel: 'energy', side: 0, offset: 0, scale: 1, target: 0 };
  }
  if (name === 'outpost_red_rotor' || name === 'outpost_blue_rotor') {
    return { name, qposAdr, dofAdr, channel: 'outpost', side, offset: 0, scale: 1, target: 0 };
  }
  if (name === 'station_red_door' || name === 'station_blue_door') {
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'door',
      side,
      offset: rangeLow,
      scale: rangeHigh - rangeLow,
      target: rangeLow,
    };
  }
  if (/^base_(red|blue)_(petal|link)_/.test(name)) {
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'base',
      side,
      offset: rangeLow,
      scale: rangeHigh - rangeLow,
      target: rangeLow,
    };
  }
  if (name === 'base_red_crown' || name === 'base_blue_crown') {
    const hasRange = rangeHigh > rangeLow;
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'crown',
      side,
      offset: 0,
      scale: 1,
      target: 0,
      minTarget: hasRange ? rangeLow : -0.28,
      maxTarget: hasRange ? rangeHigh : 0.28,
    };
  }
  const coreMatch = /^core_(red|blue)_(turn|shoulder|elbow|wrist|yaw|spin|roll|lift|pitch)$/.exec(
    name,
  );
  if (coreMatch) {
    const suffix = coreMatch[2] as
      | 'turn'
      | 'shoulder'
      | 'elbow'
      | 'wrist'
      | 'yaw'
      | 'spin'
      | 'roll'
      | 'lift'
      | 'pitch';
    const hasRange = rangeHigh > rangeLow;
    return {
      name,
      qposAdr,
      dofAdr,
      channel: `core_${suffix}`,
      side: coreMatch[1] === 'blue' ? 1 : 0,
      offset: 0,
      scale: 1,
      target: 0,
      minTarget: hasRange ? rangeLow : suffix === 'lift' ? -0.25 : undefined,
      maxTarget: hasRange ? rangeHigh : suffix === 'lift' ? 0.25 : undefined,
    };
  }
  const q0 = model.qpos0?.[qposAdr] ?? 0;
  return { name, qposAdr, dofAdr, channel: 'static', side, offset: q0, scale: 0, target: q0 };
}
